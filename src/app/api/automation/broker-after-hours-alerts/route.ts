import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  channelAccess,
  findChannelById,
  type WhatsAppChannelRecord,
} from '@/lib/whatsapp/channelService';
import { queueUnansweredBackups } from '@/lib/whatsapp/plantaoAlertBackup';
import { normalizeManualPhone } from '@/lib/whatsapp/utils';

export const runtime = 'nodejs';
export const maxDuration = 60;

type AdminClient = ReturnType<typeof createAdminClient>;

type AlertJob = {
  id: string;
  organization_id: string;
  lead_id: string;
  source_message_id: string | null;
  reason: string;
  summary: string;
  broker_name: string;
  broker_phone: string;
  status: string;
  attempts: number;
  alert_key: string;
  updated_at: string;
};

type AlertSettings = {
  organization_id: string;
  primary_owner_name: string;
  primary_owner_alert_phone: string | null;
  secondary_owner_name: string | null;
  secondary_owner_alert_phone: string | null;
  alert_sender_channel_id: string | null;
  enabled: boolean;
};

const TEMPLATE = {
  name: 'alerta_plantao_oportunidade_tais',
  language: 'pt_BR',
  category: 'UTILITY' as const,
  body: 'Alerta do Plantão fora do horário.\n\nCorretor: {{1}}\nTelefone: {{2}}\nAssunto: {{3}}\n\nResumo: {{4}}\n\nAbra o Bossa CRM para acompanhar.',
  examples: [
    'João Silva',
    '+55 47 99999-9999',
    'Corretor com cliente',
    'O corretor está com um cliente interessado no Flow e quer montar uma proposta.',
  ],
};

const OFFER_TEMPLATE = {
  ...TEMPLATE,
  name: 'alerta_proposta_bossa_tais',
  body: 'Proposta para análise no Bossa CRM.\n\nContato: {{1}}\nTelefone: {{2}}\nCanal e assunto: {{3}}\n\nDetalhes: {{4}}\n\nConfira a conversa antes de responder.',
  examples: ['Corretor de exemplo', '+55 47 99999-9999', 'Plantão · possível proposta', 'Contato enviou condição para análise da equipe.'],
};

function authorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  return bearer === secret || request.headers.get('x-cron-secret') === secret;
}

function clean(value: unknown, fallback = 'Não informado') {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  return text || fallback;
}

function renderTemplate(values: string[], body: string) {
  return body.replace(/\{\{([1-4])\}\}/g, (_, n) => values[Number(n)-1] ?? '');



}

async function syncTemplate(
  admin: AdminClient,
  channel: WhatsAppChannelRecord,
  definition = TEMPLATE,
) {
  const { data: existing } = await admin
    .from('whatsapp_templates')
    .select('*')
    .eq('organization_id', channel.organization_id)
    .eq('channel_id', channel.id)
    .eq('name', definition.name)
    .eq('language', definition.language)
    .maybeSingle();

  const { provider, accessToken, wabaId } = channelAccess(channel);
  const listed = await provider.listTemplates({ wabaId, accessToken });
  const remote = (listed.data ?? []).find(
    (item) => item.name === definition.name && item.language === definition.language,
  );

  if (remote) {
    const now = new Date().toISOString();
    const row = {
      organization_id: channel.organization_id,
      whatsapp_connection_id: channel.legacy_connection_id ?? channel.id,
      channel_id: channel.id,
      waba_id: channel.waba_id,
      meta_template_id: remote.id ?? existing?.meta_template_id ?? null,
      name: definition.name,
      language: definition.language,
      category: remote.category || definition.category,
      status: remote.status || 'PENDING',
      quality_score: typeof remote.quality_score === 'string'
        ? remote.quality_score
        : remote.quality_score?.score ?? null,
      rejected_reason: remote.rejected_reason ?? null,
      header_format: 'NONE',
      body_text: definition.body,
      footer_text: null,
      components: remote.components ?? existing?.components ?? [],
      buttons: [],
      variable_count: 4,
      source: 'CRM',
      submitted_at: existing?.submitted_at ?? now,
      last_synced_at: now,
      updated_at: now,
    };
    const { data, error } = await admin
      .from('whatsapp_templates')
      .upsert(row, { onConflict: 'whatsapp_connection_id,name,language' })
      .select('*')
      .single();
    if (error) throw error;
    return data as Record<string, unknown>;
  }

  if (existing) return existing as Record<string, unknown>;

  const components = [{
    type: 'BODY',
    text: definition.body,
    example: { body_text: [definition.examples] },
  }];
  const created = await provider.createTemplate({
    wabaId,
    accessToken,
    name: definition.name,
    language: definition.language,
    category: definition.category,
    components,
  });
  const now = new Date().toISOString();
  const { data, error } = await admin
    .from('whatsapp_templates')
    .upsert({
      organization_id: channel.organization_id,
      whatsapp_connection_id: channel.legacy_connection_id ?? channel.id,
      channel_id: channel.id,
      waba_id: channel.waba_id,
      meta_template_id: created.id ?? null,
      name: definition.name,
      language: definition.language,
      category: created.category ?? definition.category,
      status: created.status ?? 'PENDING',
      quality_score: null,
      rejected_reason: null,
      header_format: 'NONE',
      body_text: definition.body,
      footer_text: null,
      components,
      buttons: [],
      variable_count: 4,
      source: 'CRM',
      submitted_at: now,
      last_synced_at: now,
    }, { onConflict: 'whatsapp_connection_id,name,language' })
    .select('*')
    .single();
  if (error) throw error;
  return data as Record<string, unknown>;
}

async function processJobs() {
  const admin = createAdminClient();
  const summary = { queued: 0, sent: 0, failed: 0, skipped: 0, template_pending: 0 };
  try {
    await queueUnansweredBackups(admin);
  } catch (error) {
    console.error('[plantao alert backup]', error);
  }

  const { data: jobs, error: jobsError } = await admin
    .from('broker_after_hours_alert_jobs')
    .select('*')
    .eq('status', 'queued')
    .lte('updated_at', new Date().toISOString())
    .order('created_at', { ascending: true })
    .limit(40);
  if (jobsError) throw jobsError;
  summary.queued = jobs?.length ?? 0;

  if (!jobs?.length) {
    // A fila roda a cada minuto; a conferência do modelo na Meta continua a cada cinco.
    if (new Date().getUTCMinutes() % 5 !== 0) return summary;
    const { data: settingsRows, error: settingsError } = await admin
      .from('client_handoff_settings')
      .select('organization_id,primary_owner_name,primary_owner_alert_phone,secondary_owner_name,secondary_owner_alert_phone,alert_sender_channel_id,enabled')
      .eq('enabled', true);
    if (settingsError) throw settingsError;

    for (const rawSettings of settingsRows ?? []) {
      const settings = rawSettings as AlertSettings;
      if (!settings.alert_sender_channel_id) continue;
      try {
        const channel = await findChannelById(admin, settings.organization_id, settings.alert_sender_channel_id);
        if (!channel || channel.status !== 'connected') continue;
        const template = await syncTemplate(admin, channel);
        if (String(template?.status ?? '').toUpperCase() !== 'APPROVED') {
          summary.template_pending += 1;
        }
      } catch (error) {
        console.error('[plantao alert template bootstrap]', error);
      }
    }
    return summary;
  }

  const settingsCache = new Map<string, AlertSettings | null>();
  const channelCache = new Map<string, WhatsAppChannelRecord | null>();
  const templateCache = new Map<string, Record<string, unknown> | null>();

  for (const rawJob of jobs) {
    const job = rawJob as AlertJob;
    const offer = job.alert_key.startsWith('offer:');
    let accepted = false;
    try {
      let settings = settingsCache.get(job.organization_id);
      if (settings === undefined) {
        const { data, error } = await admin
          .from('client_handoff_settings')
          .select('organization_id,primary_owner_name,primary_owner_alert_phone,secondary_owner_name,secondary_owner_alert_phone,alert_sender_channel_id,enabled')
          .eq('organization_id', job.organization_id)
          .maybeSingle();
        if (error) throw error;
        settings = data as AlertSettings | null;
        settingsCache.set(job.organization_id, settings);
      }

      if (!settings?.enabled || !settings.alert_sender_channel_id) {
        summary.skipped += 1;
        continue;
      }
      if ((offer || job.alert_key.startsWith('review:')) && !/^ta[ií]s\b/i.test(settings.primary_owner_name?.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim() || '')) {
        throw new Error('Confirmar cadastro da Taís antes de enviar propostas ou pedidos de análise.');
      }
      let channel = channelCache.get(job.organization_id);
      if (channel === undefined) {
        channel = await findChannelById(admin, job.organization_id, settings.alert_sender_channel_id);
        channelCache.set(job.organization_id, channel);
      }
      if (!channel || channel.status !== 'connected') {
        throw new Error('Canal interno de alertas não está conectado.');
      }

      const cacheKey = job.organization_id + (offer ? ':offer' : ':regular');
      let template = templateCache.get(cacheKey);
      if (template === undefined) {
        if (offer) {
          try {
            template = await syncTemplate(admin, channel, OFFER_TEMPLATE);
          } catch (e) { console.error('[proposal template]', e); }
          if (template?.status !== 'APPROVED' && job.reason.startsWith('Nara')) {
            const { data } = await admin.from('whatsapp_templates').select('*')
              .eq('organization_id', job.organization_id).eq('waba_id', channel.waba_id)
              .eq('name','alerta_passagem_nara').eq('status','APPROVED').eq('language','pt_BR').limit(1).maybeSingle();
            if (data) template = data;
          }
        }
        if (!template || template.status !== 'APPROVED') template = await syncTemplate(admin, channel);
        if (!offer || template?.name === OFFER_TEMPLATE.name) templateCache.set(cacheKey, template ?? null);
      }

      if (!template || String(template.status ?? '').toUpperCase() !== 'APPROVED') {
        summary.template_pending += 1;
        continue;
      }

      const approvedTemplate = template;
      const backup = job.alert_key.startsWith('backup:');
      const recipientName = backup ? settings.secondary_owner_name || 'segunda responsável' : 'Taís';
      const destination = normalizeManualPhone((backup ? settings.secondary_owner_alert_phone : settings.primary_owner_alert_phone) ?? '');
      if (!destination) throw new Error(`Telefone de ${recipientName} não configurado para alertas.`);

      const values = approvedTemplate.name === 'alerta_passagem_nara' ? [
        clean(job.broker_name).slice(0,140), clean(job.broker_phone).slice(0,60) + ' · ' + job.reason,
        clean(job.summary).slice(0,760), 'Conferir proposta com a equipe. A distribuição do atendimento continua no CRM.',
      ] : [
        clean(job.broker_name, 'Contato sem nome').slice(0, 140),
        clean(job.broker_phone, 'Sem telefone').slice(0, 100),
        clean(job.reason, 'Oportunidade comercial').slice(0, 200),
        clean(job.summary, 'Verificar conversa no CRM.').slice(0, 760),
      ];
      // Claim only the version we read. A crashed worker releases its lease after two minutes.
      const { data: claimed, error: claimError } = await admin.from('broker_after_hours_alert_jobs')
        .update({ updated_at: new Date(Date.now() + 120_000).toISOString() })
        .eq('id', job.id).eq('status', 'queued').eq('updated_at', job.updated_at).select('id').maybeSingle();
      if (claimError) throw claimError;
      if (!claimed) { summary.skipped++; continue; }
      const { provider, accessToken, phoneNumberId } = channelAccess(channel);
      const result = await provider.sendTemplate({
        phoneNumberId,
        accessToken,
        to: destination,
        name: String(approvedTemplate.name),
        language: String(approvedTemplate.language),
        bodyParameters: values,
        headerType: 'NONE',
      });
      accepted = true;
      const sentAt = new Date().toISOString();
      const rendered = renderTemplate(values, String(approvedTemplate.body_text || TEMPLATE.body));

      const transport = {
        organization_id: job.organization_id,
        channel_id: channel.id,
        conversation_id: null,
        lead_id: job.lead_id,
        wamid: result.messageId,
        direction: 'out',
        sender_kind: 'system',
        type: 'template',
        body: rendered,
        payload: {
          provider: result.raw,
          internal_notification: true,
          notification_kind: offer ? 'proposal_tais' : 'plantao_after_hours_opportunity',
          recipient: backup ? 'segunda_responsavel' : 'tais',
          source_message_id: job.source_message_id,
          alert_job_id: job.id,
          template_name: String(approvedTemplate.name),
        },
        status: 'sent',
        category: 'utility',
        sent_at: sentAt,
      };

      if (result.messageId) {
        await admin.from('whatsapp_messages')
          .upsert(transport, { onConflict: 'wamid', ignoreDuplicates: true });
      } else {
        await admin.from('whatsapp_messages').insert(transport);
      }

      await Promise.all([
        admin.from('broker_after_hours_alert_jobs').update({
          status: 'sent',
          attempts: Number(job.attempts || 0) + 1,
          whatsapp_message_id: result.messageId,
          error_message: null,
          sent_at: sentAt,
          updated_at: sentAt,
        }).eq('id', job.id),
        admin.from('activities').insert({
          organization_id: job.organization_id,
          lead_id: job.lead_id,
          type: 'alerta_plantao_whatsapp_tais',
          title: offer ? 'Aviso de proposta enviado para a Taís' : `Alerta do Plantão enviado para ${recipientName}`,
          description: `${job.reason}: ${job.summary}`,
          metadata: {
            alert_job_id: job.id,
            source_message_id: job.source_message_id,
            recipient_phone: destination,
            whatsapp_message_id: result.messageId,
          },
        }),
      ]);
      summary.sent += 1;
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const message = error instanceof Error ? error.message : 'Falha ao enviar alerta do Plantão.';
      await admin.from('broker_after_hours_alert_jobs').update({
        attempts,
        status: accepted || attempts >= 10 ? 'failed' : 'queued',
        error_message: message.slice(0, 1000),
        updated_at: new Date().toISOString(),
      }).eq('id', job.id).eq('status', 'queued');
      summary.failed += 1;
      console.error('[plantao after-hours alert worker]', message);
    }
  }

  return summary;
}

async function run(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: 'Não autorizado.' }, { status: 401 });
  try {
    return NextResponse.json(await processJobs());
  } catch (error) {
    console.error('[plantao after-hours alert worker]', error);
    return NextResponse.json({
      error: error instanceof Error ? error.message : 'Falha ao processar alertas do Plantão.',
    }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return run(request);
}

export async function POST(request: Request) {
  return run(request);
}
