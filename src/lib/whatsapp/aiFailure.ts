import { createAdminClient } from '@/lib/supabase/admin';
import type { Lead } from '@/lib/types';
import type {
  WhatsAppChannelRecord,
  WhatsAppConversationRecord,
} from '@/lib/whatsapp/channelService';
import { isCustomerServiceWindowOpen, OUTSIDE_WINDOW_MESSAGE } from '@/lib/whatsapp/window';

type AdminClient = ReturnType<typeof createAdminClient>;

type FailureArgs = {
  admin: AdminClient;
  channel: WhatsAppChannelRecord;
  conversation: WhatsAppConversationRecord;
  lead: Lead;
  error: unknown;
};

/** Espera antes de a equipe receber o WhatsApp: a retomada automática tem tempo de resolver sozinha. */
const TEAM_ALERT_DELAY_MS = 10 * 60_000;

function failureAlertKey(leadId: string, at: string) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(at));
  return `ai-failure:${leadId}:${day}`;
}

/** Quem responde pelo contato quando a IA falha. Nunca impede o registro da falha. */
async function failureOwnerId(admin: AdminClient, lead: Lead): Promise<string | null> {
  if (lead.owner_id) return lead.owner_id;
  const { data, error } = await admin.from('client_handoff_settings')
    .select('primary_owner_user_id').eq('organization_id', lead.organization_id).eq('enabled', true).maybeSingle();
  if (error) console.error('[ai failure owner]', error.message);
  return data?.primary_owner_user_id ?? null;
}

type PendingTask = {
  id: string;
};

async function findPendingTask(args: {
  admin: AdminClient;
  organizationId: string;
  dedupeKey: string;
  leadId?: string;
}) {
  let query = args.admin
    .from('lead_tasks')
    .select('id')
    .eq('organization_id', args.organizationId)
    .eq('dedupe_key', args.dedupeKey)
    .eq('status', 'pending')
    .limit(1);
  if (args.leadId) query = query.eq('lead_id', args.leadId);
  const { data, error } = await query.maybeSingle();
  if (error) {
    console.error('[ai failure task lookup]', error.message);
    return null;
  }
  return data as PendingTask | null;
}

async function upsertPendingTask(args: {
  admin: AdminClient;
  organizationId: string;
  leadId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
  searchAcrossOrganization?: boolean;
}) {
  const existing = await findPendingTask({
    admin: args.admin,
    organizationId: args.organizationId,
    dedupeKey: args.dedupeKey,
    leadId: args.searchAcrossOrganization ? undefined : args.leadId,
  });
  const query = existing?.id
    ? args.admin.from('lead_tasks').update(args.payload).eq('id', existing.id)
    : args.admin.from('lead_tasks').insert({
        organization_id: args.organizationId,
        lead_id: args.leadId,
        dedupe_key: args.dedupeKey,
        ...args.payload,
      });
  const { error } = await query;
  if (error) console.error('[ai failure task]', error.message);
  return !existing;
}

async function lastSuccessfulAiResponseAt(
  admin: AdminClient,
  organizationId: string,
  channelId: string,
) {
  const { data, error } = await admin
    .from('messages')
    .select('created_at,raw_payload')
    .eq('organization_id', organizationId)
    .eq('whatsapp_channel_id', channelId)
    .eq('direction', 'out')
    .eq('sender_kind', 'ia')
    .eq('status', 'sent')
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) {
    console.error('[ai success lookup]', error.message);
    return null;
  }
  return (data ?? []).find((row) => {
    const payload = row.raw_payload && typeof row.raw_payload === 'object'
      ? row.raw_payload as Record<string, unknown>
      : null;
    return payload?.ai_fallback_message !== true;
  })?.created_at ?? null;
}

async function consecutiveFailureCount(args: {
  admin: AdminClient;
  organizationId: string;
  channelId: string;
}) {
  const lastSuccessAt = await lastSuccessfulAiResponseAt(
    args.admin,
    args.organizationId,
    args.channelId,
  );
  let query = args.admin
    .from('activities')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', args.organizationId)
    .eq('type', 'falha_ia')
    .contains('metadata', { channel_id: args.channelId });
  if (lastSuccessAt) query = query.gt('created_at', lastSuccessAt);
  const { count, error } = await query;
  if (error) {
    console.error('[ai consecutive failures]', error.message);
    return 1;
  }
  return Math.max(1, count ?? 1);
}

export async function handleAiFailure(args: FailureArgs) {
  const technicalMessage = args.error instanceof Error
    ? args.error.message
    : 'Falha desconhecida na IA.';
  const windowOpen = isCustomerServiceWindowOpen(args.conversation.window_expires_at);
  const now = new Date().toISOString();

  const { error: activityError } = await args.admin.from('activities').insert({
    organization_id: args.channel.organization_id,
    lead_id: args.lead.id,
    type: 'falha_ia',
    title: 'IA precisa de atendimento humano',
    description: `Erro técnico interno: ${technicalMessage}`,
    metadata: {
      channel_id: args.channel.id,
      channel_label: args.channel.label,
      conversation_id: args.conversation.id,
      customer_notified: false,
      requires_human: true,
      window_open: windowOpen,
    },
  });
  if (activityError) console.error('[ai failure activity]', activityError.message);

  const failureCount = await consecutiveFailureCount({
    admin: args.admin,
    organizationId: args.channel.organization_id,
    channelId: args.channel.id,
  });

  const { error: leadError } = await args.admin.from('leads').update({
    ai_enabled: false,
    automation_paused: true,
    plantao_human_pause_until: null,
    owner_mode: 'human',
    stage: 'passagem_pendente',
    next_action: windowOpen
      ? 'O time comercial deve assumir; a IA está indisponível.'
      : `${OUTSIDE_WINDOW_MESSAGE} O time comercial deve assumir.`,
    next_action_type: 'falha_ia',
    next_action_due_at: now,
    metadata: {
      ...(args.lead.metadata || {}),
      ai_attention_required: true,
      ai_last_error_at: now,
      ai_failure_consecutive_count: failureCount,
      ai_failure_channel_id: args.channel.id,
      ai_failure_previous_stage: args.lead.stage,
      ai_failure_previous_pause_until: args.lead.plantao_human_pause_until ?? null,
    },
  }).eq('id', args.lead.id).eq('organization_id', args.channel.organization_id);
  if (leadError) console.error('[ai failure lead]', leadError.message);

  const responsibleId = await failureOwnerId(args.admin, args.lead);
  const isClient = args.lead.kind === 'cliente';
  const alertDueAt = new Date(Date.parse(now) + TEAM_ALERT_DELAY_MS).toISOString();
  const { error: alertError } = await args.admin.from('broker_after_hours_alert_jobs').upsert({
    organization_id: args.channel.organization_id,
    lead_id: args.lead.id,
    alert_key: failureAlertKey(args.lead.id, now),
    reason: isClient ? 'Cliente da Nara sem resposta da IA' : 'Corretor sem resposta da IA',
    summary: 'A IA não conseguiu responder a última mensagem. Abra a conversa no CRM e assuma o atendimento.',
    broker_name: `${isClient ? 'Cliente ' : ''}${args.lead.name?.trim() || 'Contato sem nome'}`,
    broker_phone: args.lead.phone || 'Sem telefone',
    status: 'queued',
    // O worker só envia depois deste horário; a retomada bem-sucedida cancela o aviso.
    updated_at: alertDueAt,
  }, { onConflict: 'organization_id,alert_key', ignoreDuplicates: true });
  if (alertError) console.error('[ai failure alert]', alertError.message);
  // Nova falha no mesmo dia, depois de uma recuperação: reabre o aviso cancelado.
  const { error: reopenError } = await args.admin.from('broker_after_hours_alert_jobs')
    .update({ status: 'queued', updated_at: alertDueAt })
    .eq('organization_id', args.channel.organization_id).eq('alert_key', failureAlertKey(args.lead.id, now)).eq('status', 'cancelled');
  if (reopenError) console.error('[ai failure alert]', reopenError.message);

  await upsertPendingTask({
    admin: args.admin,
    organizationId: args.channel.organization_id,
    leadId: args.lead.id,
    dedupeKey: 'system:ai-failure',
    payload: {
      assigned_to: responsibleId,
      assigned_mode: responsibleId ? 'human' : 'manager',
      type: 'falha_ia',
      title: 'Assumir atendimento após falha da IA',
      description: technicalMessage,
      priority: 'urgent',
      status: 'pending',
      due_at: now,
      created_by_kind: 'system',
      metadata: {
        channel_id: args.channel.id,
        channel_label: args.channel.label,
        customer_notified: false,
        consecutive_failures: failureCount,
        window_open: windowOpen,
      },
    },
  });

  if (failureCount >= 2) {
    const channelDedupeKey = `system:ai-channel-failure:${args.channel.id}`;
    const created = await upsertPendingTask({
      admin: args.admin,
      organizationId: args.channel.organization_id,
      leadId: args.lead.id,
      dedupeKey: channelDedupeKey,
      searchAcrossOrganization: true,
      payload: {
        assigned_mode: 'manager',
        type: 'falha_ia_canal',
        title: `Falhas consecutivas da IA no canal ${args.channel.label}`,
        description: `${failureCount} falhas consecutivas desde a última resposta bem-sucedida. Último erro: ${technicalMessage}`,
        priority: 'urgent',
        status: 'pending',
        due_at: now,
        created_by_kind: 'system',
        metadata: {
          channel_id: args.channel.id,
          channel_label: args.channel.label,
          consecutive_failures: failureCount,
          last_error: technicalMessage,
        },
      },
    });

    if (created) {
      const { error } = await args.admin.from('activities').insert({
        organization_id: args.channel.organization_id,
        lead_id: args.lead.id,
        type: 'falhas_consecutivas_ia',
        title: `Falhas consecutivas da IA no canal ${args.channel.label}`,
        description: `${failureCount} falhas consecutivas foram detectadas. O gestor deve verificar a configuração da IA.`,
        metadata: {
          channel_id: args.channel.id,
          channel_label: args.channel.label,
          consecutive_failures: failureCount,
          requires_manager: true,
        },
      });
      if (error) console.error('[ai channel failure activity]', error.message);
    }
  }
}

/** A IA voltou a responder este contato: encerra a pendência e o aviso que ainda não saiu. */
async function resolveLeadAiFailure(admin: AdminClient, lead: Lead, succeededAt: string) {
  const { data: current } = await admin.from('leads').select('metadata').eq('id', lead.id).maybeSingle();
  const metadata = { ...((current?.metadata ?? lead.metadata ?? {}) as Record<string, unknown>) };
  metadata.ai_attention_required = false;
  delete metadata.ai_recovery;
  const results = await Promise.all([
    admin.from('leads').update({ metadata }).eq('id', lead.id),
    admin.from('lead_tasks').update({ status: 'completed', completed_at: succeededAt })
      .eq('lead_id', lead.id).eq('dedupe_key', 'system:ai-failure').in('status', ['pending', 'overdue']),
    admin.from('broker_after_hours_alert_jobs').update({ status: 'cancelled' })
      .eq('lead_id', lead.id).eq('status', 'queued').like('alert_key', 'ai-failure:%'),
  ]);
  for (const { error } of results) if (error) console.error('[ai failure resolve]', error.message);
}

export async function resolveAiChannelFailure(args: {
  admin: AdminClient;
  channel: WhatsAppChannelRecord;
  lead: Lead;
  succeededAt: string;
}) {
  if (args.lead.metadata?.ai_attention_required === true) await resolveLeadAiFailure(args.admin, args.lead, args.succeededAt);
  const dedupeKey = `system:ai-channel-failure:${args.channel.id}`;
  const existing = await findPendingTask({
    admin: args.admin,
    organizationId: args.channel.organization_id,
    dedupeKey,
  });
  if (!existing) return;

  const { error: taskError } = await args.admin.from('lead_tasks').update({
    status: 'completed',
    completed_at: args.succeededAt,
    metadata: {
      channel_id: args.channel.id,
      channel_label: args.channel.label,
      recovered_at: args.succeededAt,
    },
  }).eq('id', existing.id);
  if (taskError) {
    console.error('[ai channel recovery task]', taskError.message);
    return;
  }

  const { error: activityError } = await args.admin.from('activities').insert({
    organization_id: args.channel.organization_id,
    lead_id: args.lead.id,
    type: 'ia_canal_recuperada',
    title: `IA voltou a responder no canal ${args.channel.label}`,
    description: 'A tarefa de falhas consecutivas foi concluída automaticamente após uma resposta bem-sucedida.',
    metadata: {
      channel_id: args.channel.id,
      channel_label: args.channel.label,
      recovered_at: args.succeededAt,
    },
  });
  if (activityError) console.error('[ai channel recovery activity]', activityError.message);
}
