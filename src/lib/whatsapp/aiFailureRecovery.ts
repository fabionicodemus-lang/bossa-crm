import type { SupabaseClient } from '@supabase/supabase-js';
import { naraContactZone, naraSendHours } from '@/lib/nara-timezone';
import type { Lead } from '@/lib/types';
import { findChannelById } from '@/lib/whatsapp/channelService';
import { plantaoCanReplyNow } from '@/lib/whatsapp/plantaoSchedule';
import { processConversation } from '@/lib/whatsapp/webhookProcessor';
import { isCustomerServiceWindowOpen } from '@/lib/whatsapp/window';

const MINUTE = 60_000;
/** Espera antes de cada nova tentativa. Com a original somam três, o teto do banco para o Plantão. */
const RETRY_WAIT_MS = [5 * MINUTE, 240 * MINUTE];
const MAX_PER_RUN = 2;
const RESUMABLE_STAGES = ['novo_triagem', 'qualificacao_ia', 'nutricao_ativa', 'passagem_pendente', 'futuro'];
const HUMAN_STAGES = ['humano_ativo', 'agendado', 'pos_reuniao', 'proposta_negociacao'];

type Recovery = { source_message_id: string; attempts: number };

/**
 * Uma falha da IA pausava o contato para sempre. Este worker tenta de novo a última
 * mensagem sem resposta, sem nunca passar por cima de uma pessoa ou de uma pausa manual
 * (ambas trocam next_action_type ou deixam uma mensagem humana posterior à falha).
 */
export async function recoverAiFailures(admin: SupabaseClient, now = Date.now()) {
  const summary = { released_to_human: 0, attempted: 0, failed: 0 };
  const { data, error } = await admin.from('leads').select('*')
    .eq('next_action_type', 'falha_ia').eq('automation_paused', true).eq('opt_out', false)
    .is('archived_at', null).in('kind', ['cliente', 'corretor'])
    .gte('last_inbound_at', new Date(now - 24 * 60 * MINUTE).toISOString())
    .order('last_inbound_at', { ascending: false }).limit(50);
  if (error) throw error;

  for (const lead of (data ?? []) as Lead[]) {
    if (summary.attempted + summary.failed >= MAX_PER_RUN) break;
    try {
      const outcome = await recoverLead(admin, lead, now);
      if (outcome) summary[outcome]++;
    } catch (recoveryError) {
      summary.failed++;
      console.error('[ai failure recovery]', lead.id, recoveryError);
    }
  }
  return summary;
}

async function recoverLead(admin: SupabaseClient, lead: Lead, now: number): Promise<'attempted' | 'released_to_human' | null> {
  const metadata = (lead.metadata ?? {}) as Record<string, unknown>;
  const failedAt = Date.parse(String(metadata.ai_last_error_at ?? ''));
  if (!Number.isFinite(failedAt)) return null;

  const { data: human, error: humanError } = await admin.from('messages').select('id')
    .eq('lead_id', lead.id).eq('direction', 'out').eq('sender_kind', 'humano')
    .gt('created_at', new Date(failedAt).toISOString()).limit(1).maybeSingle();
  if (humanError) throw humanError;
  if (human) {
    // A equipe assumiu. Sem a marca de falha, a pausa de 30 minutos do Plantão volta a valer.
    const { error } = await admin.from('leads').update({ next_action_type: 'followup_humano' })
      .eq('id', lead.id).eq('next_action_type', 'falha_ia');
    if (error) throw error;
    return 'released_to_human';
  }

  const { data: source, error: sourceError } = await admin.from('messages')
    .select('id,created_at,body,whatsapp_conversation_id,whatsapp_channel_id,raw_payload')
    .eq('lead_id', lead.id).eq('direction', 'in').eq('sender_kind', 'lead')
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle();
  if (sourceError) throw sourceError;
  if (!source?.whatsapp_conversation_id || !source.whatsapp_channel_id
    || source.raw_payload?.source === 'whatsapp_business_app_history') return null;

  const previous = metadata.ai_recovery as Recovery | undefined;
  const attempts = previous?.source_message_id === source.id ? previous!.attempts : 0;
  if (attempts >= RETRY_WAIT_MS.length || now - failedAt < RETRY_WAIT_MS[attempts]) return null;

  if (lead.kind === 'corretor') {
    if (!await plantaoCanReplyNow(admin, lead.organization_id)) return null;
  } else if (!naraSendHours(new Date(now), naraContactZone(`${source.body || ''} ${metadata.city || ''}`))) return null;

  const { data: answered, error: answeredError } = await admin.from('messages').select('id')
    .eq('whatsapp_conversation_id', source.whatsapp_conversation_id).eq('direction', 'out')
    .gte('created_at', source.created_at).limit(1).maybeSingle();
  if (answeredError) throw answeredError;
  if (answered) return null;

  const channel = await findChannelById(admin as Parameters<typeof findChannelById>[0], lead.organization_id, source.whatsapp_channel_id);
  const { data: conversation, error: conversationError } = await admin.from('whatsapp_conversations').select('*')
    .eq('id', source.whatsapp_conversation_id).eq('lead_id', lead.id).maybeSingle();
  if (conversationError) throw conversationError;
  if (!channel || channel.status !== 'connected' || !conversation
    || !isCustomerServiceWindowOpen(conversation.window_expires_at)) return null;

  // Uma negociação retomada pela pausa de 30 minutos conserva a etapa; as demais voltam à qualificação.
  const stage = String(metadata.ai_failure_previous_stage ?? '');
  const pauseUntil = metadata.ai_failure_previous_pause_until ?? null;
  const keepStage = RESUMABLE_STAGES.includes(stage)
    || (lead.kind === 'corretor' && Boolean(pauseUntil) && HUMAN_STAGES.includes(stage));
  const { data: resumed, error: resumeError } = await admin.from('leads').update({
    owner_mode: 'ai',
    ai_enabled: true,
    automation_paused: false,
    stage: keepStage ? stage : 'nutricao_ativa',
    plantao_human_pause_until: keepStage ? pauseUntil : null,
    next_action: 'A IA está tentando responder novamente após uma falha.',
    next_action_type: 'retomada_ia',
    metadata: { ...metadata, ai_recovery: { source_message_id: source.id, attempts: attempts + 1 } },
  }).eq('id', lead.id).eq('next_action_type', 'falha_ia').eq('automation_paused', true).select('id').maybeSingle();
  if (resumeError) throw resumeError;
  if (!resumed) return null;

  await processConversation({
    admin: admin as Parameters<typeof processConversation>[0]['admin'],
    channel, conversation, leadId: lead.id, sourceMessageId: source.id,
  });
  return 'attempted';
}
