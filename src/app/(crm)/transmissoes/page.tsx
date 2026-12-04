import type { SupabaseClient } from '@supabase/supabase-js';
import { PageTopbar } from '@/components/PageTopbar';
import type {
  AudienceDiagnostics,
  Broadcast,
  BroadcastConnection,
  StageAudienceCount,
} from '@/components/BroadcastsManager';
import type { MetaTemplateRow } from '@/components/MetaTemplatesManager';
import { BroadcastsWorkspace } from '@/components/BroadcastsWorkspace';
import { getCurrentContext } from '@/lib/auth';
import { createClient } from '@/lib/supabase/server';
import { normalizeWaId } from '@/lib/whatsapp';
import { brokerBroadcastEligibility, groupLeadsByPhone, type IdentityLead } from '@/lib/contact-identity';

type StageCountRow = IdentityLead & {
  kind: 'cliente' | 'corretor' | 'geral';
  stage: string;
  opt_out: boolean | null;
  automation_paused: boolean | null;
};

type BroadcastMessageRow = {
  status: string | null;
  raw_payload: Record<string, unknown> | null;
};

const PAGE_SIZE = 100;

function emptyDiagnostics(): AudienceDiagnostics {
  return { total: 0, withoutPhone: 0, optOut: 0, paused: 0, duplicates: 0, notBroker: 0, eligible: 0 };
}

async function fetchAllLeadRows(supabase: SupabaseClient, organizationId: string) {
  const rows: StageCountRow[] = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('leads')
      .select('id,kind,stage,phone,creci,metadata,updated_at,archived_at,opt_out,automation_paused')
      .eq('organization_id', organizationId)
      .in('kind', ['cliente', 'corretor', 'geral'])
      .is('archived_at', null)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) return { data: rows, error };

    const batch = (data ?? []) as StageCountRow[];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return { data: rows, error: null };
  }
}

export default async function BroadcastsPage({
  searchParams,
}: {
  searchParams: Promise<{ aba?: string; origem?: string }>;
}) {
  const { aba, origem } = await searchParams;
  const context = await getCurrentContext();
  const supabase = await createClient();
  const organizationId = context!.organization.id;

  const [broadcastsResult, templatesResult, connectionsResult, leadsResult, messagesResult] = await Promise.all([
    supabase.from('broadcasts').select('*').eq('organization_id', organizationId).order('created_at', { ascending: false }).limit(500),
    supabase.from('whatsapp_templates').select('*').eq('organization_id', organizationId).order('status').order('name'),
    supabase.from('whatsapp_connections').select('id,channel,display_phone_number,verified_name,quality_rating,status').eq('organization_id', organizationId).order('channel'),
    fetchAllLeadRows(supabase, organizationId),
    supabase.from('messages').select('status,raw_payload').eq('organization_id', organizationId).eq('direction', 'out').limit(20000),
  ]);

  const schemaError = [broadcastsResult.error, templatesResult.error, leadsResult.error].find(Boolean);
  const stageCounts: Record<string, StageAudienceCount> = {};
  const audienceDiagnostics: Record<'cliente' | 'corretor', AudienceDiagnostics> = {
    cliente: emptyDiagnostics(),
    corretor: emptyDiagnostics(),
  };
  const seenGlobal: Record<'cliente' | 'corretor', Set<string>> = {
    cliente: new Set<string>(),
    corretor: new Set<string>(),
  };
  const seenByStage = new Map<string, Set<string>>();
  const identityByPhone = groupLeadsByPhone(leadsResult.data as StageCountRow[]);

  for (const lead of leadsResult.data) {
    // Transmissões segmenta somente clientes e corretores. Contatos ainda
    // não classificados (Pipeline Geral) não são uma audiência de disparo.
    if (lead.kind !== 'cliente' && lead.kind !== 'corretor') continue;

    const key = `${lead.kind}:${lead.stage}`;
    const current = stageCounts[key] ?? { ...emptyDiagnostics() };
    const overall = audienceDiagnostics[lead.kind];
    const normalizedPhone = normalizeWaId(String(lead.phone ?? ''));

    current.total++;
    overall.total++;

    if (!normalizedPhone) {
      current.withoutPhone++;
      overall.withoutPhone++;
      stageCounts[key] = current;
      continue;
    }
    if (lead.kind === 'corretor') {
      const eligibility = brokerBroadcastEligibility(identityByPhone.get(normalizedPhone) ?? []);
      if (!eligibility.eligible) {
        current.notBroker++;
        overall.notBroker++;
        stageCounts[key] = current;
        continue;
      }
    }
    if (lead.opt_out) {
      current.optOut++;
      overall.optOut++;
      stageCounts[key] = current;
      continue;
    }
    // A pausa do Plantão não bloqueia campanhas manuais para corretores.
    if (lead.automation_paused && lead.kind !== 'corretor') {
      current.paused++;
      overall.paused++;
      stageCounts[key] = current;
      continue;
    }

    const stageSeen = seenByStage.get(key) ?? new Set<string>();
    if (stageSeen.has(normalizedPhone)) current.duplicates++;
    else {
      stageSeen.add(normalizedPhone);
      current.eligible++;
      seenByStage.set(key, stageSeen);
    }

    if (seenGlobal[lead.kind].has(normalizedPhone)) overall.duplicates++;
    else {
      seenGlobal[lead.kind].add(normalizedPhone);
      overall.eligible++;
    }
    stageCounts[key] = current;
  }

  const deliveryCounts: Record<string, { sent: number; delivered: number; read: number }> = {};
  for (const message of (messagesResult.data ?? []) as BroadcastMessageRow[]) {
    const broadcastId = String(message.raw_payload?.broadcast_id ?? '');
    if (!broadcastId) continue;
    const current = deliveryCounts[broadcastId] ?? { sent: 0, delivered: 0, read: 0 };
    if (message.status === 'read') current.read++;
    else if (message.status === 'delivered') current.delivered++;
    else if (message.status === 'sent') current.sent++;
    deliveryCounts[broadcastId] = current;
  }

  const broadcasts = ((broadcastsResult.data ?? []) as Broadcast[]).map((broadcast) => {
    const delivery = deliveryCounts[broadcast.id];
    return delivery ? {
      ...broadcast,
      sent_count: delivery.sent,
      delivered_count: delivery.delivered,
      read_count: delivery.read,
    } : broadcast;
  });

  const initialTab = aba === 'modelos' ? 'modelos' : 'campanhas';

  return <>
    <PageTopbar title="Transmissões" subtitle="Modelos aprovados pela Meta, campanhas segmentadas e acompanhamento de entrega" />
    {schemaError
      ? <div className="page-content"><div className="error-box">A estrutura de transmissões ainda não está disponível no Supabase. Execute a migração 009_transmissoes_whatsapp.sql e atualize esta página.</div></div>
      : <BroadcastsWorkspace
          organizationId={organizationId}
          canEdit={context!.role !== 'viewer'}
          initialTab={initialTab}
          initialBroadcasts={broadcasts}
          initialTemplates={(templatesResult.data ?? []) as MetaTemplateRow[]}
          connections={(connectionsResult.data ?? []) as BroadcastConnection[]}
          stageCounts={stageCounts}
          audienceDiagnostics={audienceDiagnostics}
          sourceBrowserCampaignId={/^[0-9a-f-]{36}$/i.test(origem ?? '') ? origem : undefined}
        />}
  </>;
}
