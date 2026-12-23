import type { SupabaseClient } from '@supabase/supabase-js';

export const BACKUP_WAIT_MS = 10 * 60_000;
const BACKUP_MAX_AGE_MS = 60 * 60_000;

function hourInBrasilia(now: number) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)));
}

/** Fora deste horário só a Taís é avisada. */
export function backupHours(now = Date.now()) {
  const hour = hourInBrasilia(now);
  return hour >= 8 && hour < 20;
}

/** A Taís foi avisada e ninguém respondeu em 10 minutos: avisa a segunda responsável, uma vez, das 8h às 20h. */
export async function queueUnansweredBackups(admin: SupabaseClient, now = Date.now()) {
  if (!backupHours(now)) return 0;
  // Pedidos do Plantão sem conclusão e propostas de corretores.
  const [requests, offers] = await Promise.all(['human:%', 'offer:%'].map((prefix) => admin.from('broker_after_hours_alert_jobs')
    .select('id,organization_id,lead_id,source_message_id,alert_key,reason,summary,broker_name,broker_phone,created_at')
    .eq('status', 'sent').like('alert_key', prefix)
    .lte('created_at', new Date(now - BACKUP_WAIT_MS).toISOString())
    .gte('created_at', new Date(now - BACKUP_MAX_AGE_MS).toISOString())
    .order('created_at', { ascending: true }).limit(40)));
  if (requests.error || offers.error) throw requests.error || offers.error;
  const jobs = [...(requests.data ?? []), ...(offers.data ?? []).filter((job) => String(job.reason).startsWith('Plantão'))];

  let queued = 0;
  for (const job of jobs) {
    const { data: settings, error: settingsError } = await admin.from('client_handoff_settings')
      .select('secondary_owner_alert_phone').eq('organization_id', job.organization_id).maybeSingle();
    if (settingsError) throw settingsError;
    if (!settings?.secondary_owner_alert_phone) continue;

    const [{ data: answered, error: answeredError }, { data: lead, error: leadError }] = await Promise.all([
      admin.from('messages').select('id').eq('lead_id', job.lead_id).eq('direction', 'out').eq('sender_kind', 'humano')
        .gte('created_at', job.created_at).limit(1).maybeSingle(),
      admin.from('leads').select('owner_mode,opt_out,archived_at').eq('id', job.lead_id).maybeSingle(),
    ]);
    if (answeredError || leadError) throw answeredError || leadError;
    if (answered || !lead || lead.owner_mode === 'human' || lead.opt_out || lead.archived_at) continue;

    // Mesma chave da insistência do corretor: a segunda responsável recebe um aviso só por pedido.
    const { data: created, error: insertError } = await admin.from('broker_after_hours_alert_jobs').upsert({
      organization_id: job.organization_id,
      lead_id: job.lead_id,
      source_message_id: job.source_message_id,
      alert_key: String(job.alert_key).replace(/^(?:human:)?/, 'backup:'),
      reason: `Sem resposta há 10 min · ${job.reason}`.slice(0, 200),
      summary: job.summary,
      broker_name: job.broker_name,
      broker_phone: job.broker_phone,
      status: 'queued',
      updated_at: new Date(now).toISOString(),
    }, { onConflict: 'organization_id,alert_key', ignoreDuplicates: true }).select('id').maybeSingle();
    if (insertError) throw insertError;
    if (created) queued++;
  }
  return queued;
}
