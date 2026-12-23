import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiTurn } from '@/lib/ai-v120';
import type { HybridDecision } from '@/lib/hybrid';
import type { Lead } from '@/lib/types';
import { brokerInquiry, offerJob } from '../sales-conversation';
import { plantaoCanReplyNow } from '@/lib/whatsapp/plantaoSchedule';
import { backupHours } from '@/lib/whatsapp/plantaoAlertBackup';
import type { PlantaoHumanAlert } from '@/lib/whatsapp/plantaoReplyGuard';

type QueueArgs = {
  admin: SupabaseClient;
  organizationId: string;
  lead: Lead;
  turn: AiTurn;
  decision: HybridDecision;
  lastUserMessage: string;
  brokerRequest?: string;
  sourceMessageId: string;
  humanAlert?: PlantaoHumanAlert | null;
};

function normalize(value: string) {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/\s+/g, ' ')
    .trim();
}

function concreteClientSignal(value: string) {
  return /\b(tenho|to com|estou com|meu|minha|um|uma) cliente\b/.test(value)
    || /\bcliente (?:interessad|quer|gostou|pediu|procura|busca|vai|esta|est[aá])\b/.test(value)
    || /\b(?:cliente ativo|cliente quente|cliente na mao|cliente na m[aã]o)\b/.test(value);
}

// O Plantão responde sozinho dúvidas de tabela, entrada, parcelas e desconto (Fábio, 20/10/2026).
// Só vira alerta para a Taís proposta/reserva/negociação de verdade, ou condição pedida para um cliente.
function proposalSignal(value: string) {
  return /\b(proposta|reservar|reserva|fechar negocio|fechar com|negociar|negociacao|contraproposta)\b/.test(value);
}

function conditionSignal(value: string) {
  return /\b(simulacao|simular|desconto|condicao|entrada|reforco|parcelamento|fluxo de pagamento)\b/.test(value);
}

/** Comissão diferente dos 5% padrão. */
function customCommissionSignal(value: string) {
  return /\bcomiss(?:ao|oes)\b/.test(value)
    && /\b(diferenciad|diferente|maior|melhor|mais|aument|negoci|especial|[6-9] ?%|[6-9] por cento|1[0-9] ?%)/.test(value);
}

function appointmentSignal(value: string) {
  return /\b(agendar|agendamento|marcar|visita|visitar|reuniao|videochamada|ligacao|horario|receber o cliente|levar o cliente|ir na obra|conhecer a obra|cafe na obra)\b/.test(value);
}

function humanSignal(value: string) {
  return /\b(falar com a tais|falar com alguem|atendimento humano|me liga|pode me ligar|chama a tais|passa pra tais)\b/.test(value);
}

function materialSignal(value: string) {
  return /\b(folder|material|tabela|planta|plantas|foto|fotos|video|videos|book|catalogo|apresentacao|arquivo|pdf|midia|mídia)\b/.test(value);
}

function simpleNoise(value: string) {
  if (!value) return true;
  return /^(bom dia|boa tarde|boa noite|oi|ola|ol[aá]|obrigad[oa]|valeu|show|top|perfeito|blz|beleza|ok|👍|🙏)[.! ]*$/.test(value);
}

function alertReason(args: {
  text: string;
  turn: AiTurn;
  decision: HybridDecision;
}) {
  const value = normalize(args.text);
  if (simpleNoise(value)) return null;

  const hasClient = concreteClientSignal(value);
  const hasProposal = proposalSignal(value);
  const hasAppointment = appointmentSignal(value);
  const wantsHuman = humanSignal(value);
  const onlyMaterial = materialSignal(value)
    && !hasClient
    && !hasProposal
    && !hasAppointment
    && !wantsHuman
    && !args.decision.handoffRequired;

  if (onlyMaterial) return null;
  if (customCommissionSignal(value)) return 'Comissão diferenciada';
  if (hasProposal || (hasClient && conditionSignal(value))) return 'Proposta / negociação';
  if (hasAppointment) return 'Agendamento / visita';
  if (hasClient) return 'Corretor com cliente';
  if (wantsHuman) return 'Solicitou atendimento humano';

  if (
    args.decision.handoffRequired
    && !materialSignal(value)
    && !simpleNoise(value)
  ) {
    return 'Oportunidade que exige ação humana';
  }

  return null;
}

function compactSummary(turn: AiTurn, lastUserMessage: string) {
  const summary = String(turn.summary || '').trim();
  if (summary && summary.length >= 12) return summary.slice(0, 900);
  return String(lastUserMessage || '').trim().slice(0, 900);
}

export async function queueInboundProposal(admin: SupabaseClient, lead: Pick<Lead, 'id' | 'organization_id' | 'name' | 'phone' | 'enterprise'>, role: string, sourceId: string, text: string) {
  const row = offerJob(lead, role, sourceId, text);
  if (!row) return false;
  // A retry, an enriched audio and a second AI pass share a single source ID.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error } = await admin.from('broker_after_hours_alert_jobs')
        .upsert(row, { onConflict: 'organization_id,alert_key', ignoreDuplicates: true });
      if (!error) return true;
      console.error('[proposal queue]', sourceId, error.message);
    } catch (error) {
      console.error('[proposal queue]', sourceId, error);
    }
  }
  return false;
}

/**
 * O corretor foi avisado de que a Taís vai responder, então o alerta sempre entra na fila,
 * em qualquer horário. Insistência aciona também a segunda responsável (chave "backup:").
 */
export async function queuePlantaoHumanAlert(args: {
  admin: SupabaseClient; organizationId: string; lead: Lead; turn: AiTurn;
  alert: PlantaoHumanAlert; sourceMessageId: string;
}) {
  const bucket = Math.floor(Date.now() / (30 * 60_000));
  const request = args.alert.request.replace(/\s+/g, ' ').trim().slice(-420);
  const context = String(args.turn.summary || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const row = {
    organization_id: args.organizationId,
    lead_id: args.lead.id,
    source_message_id: args.sourceMessageId,
    reason: args.alert.reason,
    summary: [request ? `Pedido: “${request}”` : '', context].filter(Boolean).join(' ') || 'Verificar conversa no CRM.',
    broker_name: String(args.lead.name || '').trim() || 'Corretor sem nome',
    broker_phone: String(args.lead.phone || '').trim() || 'Sem telefone',
    status: 'queued',
    updated_at: new Date().toISOString(),
  };
  const keys = args.alert.repeat
    ? [`human2:${args.lead.id}:${bucket}`, ...(backupHours() ? [`backup:${args.lead.id}:${bucket}`] : [])]
    : [`human:${args.lead.id}:${bucket}`];
  let queued = true;
  for (const alert_key of keys) {
    const { error } = await args.admin.from('broker_after_hours_alert_jobs')
      .upsert({ ...row, alert_key }, { onConflict: 'organization_id,alert_key', ignoreDuplicates: true });
    if (error) {
      queued = false;
      console.error('[plantao human alert queue]', error.message);
    }
  }
  return queued;
}

export async function queueBrokerAfterHoursAlert(args: QueueArgs) {
  if (args.lead.kind !== 'corretor') return { queued: false, reason: 'not_broker' };

  if (await queueInboundProposal(args.admin, args.lead, 'corretor', args.sourceMessageId, args.lastUserMessage)) {
    return { queued: true, reason: 'proposal' };
  }
  if (args.humanAlert) {
    const queued = await queuePlantaoHumanAlert({ ...args, alert: args.humanAlert });
    return { queued, reason: args.humanAlert.reason };
  }
  const request = args.brokerRequest || args.lastUserMessage;
  const inquiry = brokerInquiry(request);
  const normalized = normalize(request);
  const review = inquiry === 'review' && /\d|cliente/.test(normalized);
  if (inquiry && !review && (inquiry === 'supplier' || (!humanSignal(normalized) && !appointmentSignal(normalized)))) {
    return { queued: false, reason: inquiry };
  }
  if (!await plantaoCanReplyNow(args.admin, args.organizationId)) {
    return { queued: false, reason: 'inside_human_hours' };
  }

  const reason = review ? 'Análise de condição especial solicitada pelo corretor'
    : inquiry ? (appointmentSignal(normalized) ? 'Agendamento / visita' : 'Solicitou atendimento humano')
    : alertReason({
      text: args.lastUserMessage,
      turn: args.turn,
      decision: args.decision,
    });
  if (!reason) return { queued: false, reason: 'not_actionable' };

  const brokerName = String(args.lead.name || '').trim() || 'Corretor sem nome';
  const brokerPhone = String(args.lead.phone || '').trim() || 'Sem telefone';
  const bucket = Math.floor(Date.now() / (10 * 60_000));
  const alertKey = review ? 'review:' + args.sourceMessageId : `${args.lead.id}:${bucket}`;
  const summary = review ? request.replace(/\s+/g, ' ').trim().slice(-900) : compactSummary(args.turn, args.lastUserMessage);

  const { data, error } = await args.admin
    .from('broker_after_hours_alert_jobs')
    .upsert({
      organization_id: args.organizationId,
      lead_id: args.lead.id,
      source_message_id: args.sourceMessageId,
      alert_key: alertKey,
      reason,
      summary,
      broker_name: brokerName,
      broker_phone: brokerPhone,
      status: 'queued',
      updated_at: new Date().toISOString(),
    }, {
      onConflict: 'organization_id,alert_key',
      ignoreDuplicates: true,
    })
    .select('id,status')
    .maybeSingle();

  if (error) {
    console.error('[plantao after-hours alert queue]', error.message);
    return { queued: false, reason: 'queue_error' };
  }

  if (data?.id) {
    await args.admin.from('activities').insert({
      organization_id: args.organizationId,
      lead_id: args.lead.id,
      type: 'alerta_plantao_fora_horario',
      title: review ? 'Plantão solicitou análise comercial' : 'Plantão identificou oportunidade fora do horário',
      description: `${reason}: ${summary}`,
      metadata: {
        alert_job_id: data.id,
        source_message_id: args.sourceMessageId,
        reason,
        broker_phone: brokerPhone,
      },
    });
  }

  return { queued: Boolean(data?.id), reason };
}
