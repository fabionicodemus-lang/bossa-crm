import type { SupabaseClient } from '@supabase/supabase-js';
import type { AiTurn } from './ai';
import { deriveHybridDecision, type HybridDecision } from './hybrid';
import type { Lead } from './types';
import { isAssistedSaleSignal, isBrokerRoutingSignal, isPostSaleRoutingSignal } from './nara-contact-routing';
import { explicitHumanRequest, refusesHandoff } from './nara-conversation-signals';
import { buildNaraHandoffBriefing, deliveredNaraMaterials, readNaraJourney, updateNaraJourney } from './nara-journey';
import { tryRecordNaraFunnelEvent } from './nara-funnel-events';

export type AdminClient = SupabaseClient;

type ClientHandoffSettings = {
  organization_id: string;
  primary_owner_user_id: string | null;
  primary_owner_name: string;
  primary_owner_alert_phone: string | null;
  secondary_owner_user_id: string | null;
  secondary_owner_name: string | null;
  secondary_owner_alert_phone: string | null;
  last_assigned_owner_user_id: string | null;
  manager_user_id: string | null;
  manager_name: string;
  manager_alert_phone: string | null;
  alert_sender_channel_id: string | null;
  alert_template_name: string;
  enabled: boolean;
};

async function loadClientHandoffSettings(
  admin: AdminClient,
  organizationId: string,
): Promise<ClientHandoffSettings | null> {
  const { data, error } = await admin
    .from('client_handoff_settings')
    .select('*')
    .eq('organization_id', organizationId)
    .maybeSingle();

  if (error) {
    // Durante deploy/migration o código continua funcionando com o roteamento antigo.
    if (error.code === '42P01' || error.code === 'PGRST205') return null;
    throw error;
  }
  return data as ClientHandoffSettings | null;
}

type ClientHandoffAssignee = {
  user_id: string | null;
  owner_name: string | null;
  alert_phone: string | null;
  reused: boolean;
};

async function nextClientHandoffOwner(
  admin: AdminClient,
  organizationId: string,
  leadId: string,
): Promise<ClientHandoffAssignee | null> {
  const { data, error } = await admin.rpc('next_client_handoff_owner', {
    target_organization_id: organizationId,
    target_lead_id: leadId,
  });
  if (error) throw error;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  return {
    user_id: typeof row.user_id === 'string' ? row.user_id : null,
    owner_name: typeof row.owner_name === 'string' ? row.owner_name : null,
    alert_phone: typeof row.alert_phone === 'string' ? row.alert_phone : null,
    reused: row.reused === true,
  };
}

function changed(value: unknown, previous: unknown): boolean {
  return JSON.stringify(value ?? null) !== JSON.stringify(previous ?? null);
}

function brokerRoutingDecision(base: HybridDecision, turn: AiTurn): HybridDecision {
  return {
    ...base,
    stage: 'qualificacao_ia',
    priorityClass: 'B',
    ownerMode: 'ai',
    aiEnabled: true,
    handoffRequired: false,
    handoffReason: '',
    nextAction: 'Continuar a qualificação pelo Plantão no pipeline de corretores.',
    nextActionType: 'qualificar_corretor',
    nextActionDueAt: null,
    reactivationAt: null,
    noteTitle: 'Contato geral direcionado ao pipeline de corretores',
    noteDescription: turn.summary
      ? `${turn.summary} O contato se identificou como corretor e foi transferido automaticamente para o Plantão.`
      : 'O contato se identificou como corretor e foi transferido automaticamente para o Plantão.',
    taskTitle: 'Continuar qualificação do corretor no Plantão',
    taskDescription: 'O contato geral se identificou como corretor. O Plantão deve continuar a qualificação.',
    taskPriority: 'normal',
    taskDueAt: null,
    taskDedupeKey: 'ai:corretor:qualificacao',
  };
}

function assistedSaleDecision(base: HybridDecision, turn: AiTurn): HybridDecision {
  const dueAt = new Date(Date.now() + 5 * 60_000).toISOString();
  return {
    ...base,
    stage: 'passagem_pendente',
    priorityClass: 'A1',
    ownerMode: 'ai',
    aiEnabled: true,
    handoffRequired: true,
    handoffReason: 'O contato informou que veio indicado por corretor ou imobiliária; a parceria precisa ser preservada.',
    nextAction: 'Registrar o corretor e a imobiliária de origem e assumir o atendimento comercial sem condução direta pela Nara.',
    nextActionType: 'venda_assistida',
    nextActionDueAt: dueAt,
    reactivationAt: null,
    noteTitle: 'Nara identificou venda assistida por corretor',
    noteDescription: turn.summary
      ? `${turn.summary} A indicação do corretor deve ser registrada antes da continuidade comercial.`
      : 'O contato veio indicado por corretor ou imobiliária e foi encaminhado para continuidade humana.',
    taskTitle: 'Assumir venda assistida',
    taskDescription: 'Registrar corretor e imobiliária de origem e continuar o atendimento preservando a parceria.',
    taskPriority: 'urgent',
    taskDueAt: dueAt,
    taskDedupeKey: 'handoff:venda-assistida',
  };
}

function postSaleDecision(base: HybridDecision): HybridDecision {
  const dueAt = new Date(Date.now() + 5 * 60_000).toISOString();
  return {
    ...base,
    stage: 'passagem_pendente', ownerMode: 'ai', aiEnabled: true, handoffRequired: true,
    handoffReason: 'Cliente solicitou pós-venda ou acompanhamento da obra.',
    nextAction: 'Cíntia, no Canal 2 do Plantão, deve assumir o pedido de pós-venda ou obra.',
    nextActionType: 'pos_venda', nextActionDueAt: dueAt, reactivationAt: null,
    noteTitle: 'Pedido de pós-venda ou obra para Cíntia',
    noteDescription: 'Encaminhar para Cíntia no Canal 2 do Plantão.',
    taskTitle: 'Cíntia: assumir pós-venda ou obra (Canal 2)',
    taskDescription: 'Continuar o atendimento no Canal 2 do Plantão.',
    taskPriority: 'urgent', taskDueAt: dueAt, taskDedupeKey: 'handoff:pos-venda-cintia',
  };
}

export async function applyHybridDecision(args: {
  admin: AdminClient;
  organizationId: string;
  lead: Lead;
  turn: AiTurn;
  lastUserMessage: string;
  sourceMessageId?: string | null;
}): Promise<HybridDecision> {
  const declinedContact = args.lead.kind === 'cliente'
    && refusesHandoff(args.lastUserMessage) && !explicitHumanRequest(args.lastUserMessage);
  let revokePendingHandoff = false;
  if (declinedContact && args.lead.owner_mode === 'ai'
    && (args.lead.stage === 'passagem_pendente' || args.lead.metadata?.nara_handoff_revocation_pending === true)) {
    // The caller's lead can be stale after a salesperson accepts the handoff.
    // Re-read only this lead, then use a compare-and-set before any cleanup.
    const { data: current, error } = await args.admin.from('leads')
      .select('id,stage,owner_mode,owner_id,ai_enabled,handoff_requested_at,handoff_accepted_at,metadata')
      .eq('organization_id', args.organizationId).eq('id', args.lead.id).maybeSingle();
    if (error) throw error;
    if (!current) throw new Error('Contato indisponível para revogar a passagem pendente.');
    args = { ...args, lead: { ...args.lead, ...current } };
    const safeTurn = { ...args.turn, handoff: false, agenda_confirmed: false };
    if (args.lead.owner_mode !== 'ai' || args.lead.handoff_accepted_at
      || (args.lead.stage !== 'passagem_pendente' && args.lead.metadata?.nara_handoff_revocation_pending !== true)) {
      // Do not overwrite a takeover or clear any of its tasks/alerts.
      return deriveHybridDecision({ lead: args.lead, turn: safeTurn, lastUserMessage: args.lastUserMessage });
    }
    args = { ...args, turn: safeTurn };
    revokePendingHandoff = true;
  }
  const baseDecision = deriveHybridDecision({
    lead: args.lead,
    turn: args.turn,
    lastUserMessage: args.lastUserMessage,
  });

  // Regra de proteção: CLIENTE é uma classificação humana/persistente.
  // A IA nunca converte cliente em corretor. Somente um contato GERAL ainda
  // não classificado pode ser promovido automaticamente para CORRETOR.
  const routedToAssistedSale = !revokePendingHandoff && args.lead.kind === 'cliente'
    && isAssistedSaleSignal(args.lastUserMessage);
  const routedToBroker = args.lead.kind === 'geral'
    && isBrokerRoutingSignal(args.lastUserMessage);
  const postSaleHandoff = !revokePendingHandoff && args.lead.kind === 'cliente'
    && isPostSaleRoutingSignal(args.lastUserMessage);

  const decision = postSaleHandoff
    ? postSaleDecision(baseDecision)
    : routedToAssistedSale
    ? assistedSaleDecision(baseDecision, args.turn)
    : routedToBroker
      ? brokerRoutingDecision(baseDecision, args.turn)
      : baseDecision;
  const classification = routedToBroker ? 'cadastrado' : args.turn.classification;
  const now = new Date().toISOString();
  const previousJourney = args.lead.kind === 'cliente' ? readNaraJourney(args.lead.metadata) : null;
  const journey = args.lead.kind === 'cliente' ? updateNaraJourney({
    metadata: args.lead.metadata, lastUserMessage: args.lastUserMessage,
    sourceMessageId: args.sourceMessageId, handoffRequired: decision.handoffRequired,
    agendaConfirmed: args.turn.agenda_confirmed, now: new Date(now),
  }) : null;
  const agreedReturnWithdrawn = Boolean(previousJourney
    && (previousJourney.agreed_return || previousJourney.return_needs_clarification)
    && journey && !journey.agreed_return && !journey.return_needs_clarification);
  if (agreedReturnWithdrawn && args.lead.stage === 'futuro'
    && decision.ownerMode === 'ai' && !decision.handoffRequired && !args.turn.agenda_confirmed) {
    // The client explicitly resumed the conversation. A previous callback must
    // not keep the lead in `futuro` through deriveHybridDecision's legacy rule.
    Object.assign(decision, deriveHybridDecision({
      lead: { ...args.lead, stage: 'nutricao_ativa', reactivation_at: null },
      turn: args.turn, lastUserMessage: args.lastUserMessage, now: new Date(now),
    }));
  }
  if (journey?.agreed_return && Date.parse(journey.agreed_return.not_before) > Date.parse(now)
    && decision.ownerMode === 'ai' && !decision.handoffRequired && !args.turn.agenda_confirmed) {
    // Customer agreement wins over a generic nurture clock. This schedules a
    // task, not an unsolicited message or an appointment.
    decision.stage = 'futuro';
    decision.reactivationAt = journey.agreed_return.not_before;
    decision.nextAction = 'Respeitar o retorno solicitado pelo cliente; retomar o contexto no prazo registrado.';
    decision.nextActionType = 'retorno_combinado';
    decision.nextActionDueAt = journey.agreed_return.not_before;
    decision.taskTitle = 'Retomar no prazo solicitado pelo cliente';
    decision.taskDescription = journey.agreed_return.client_text;
    decision.taskDueAt = journey.agreed_return.not_before;
    decision.taskDedupeKey = 'reactivation:agreed';
  }
  const clientHandoffSettings = decision.handoffRequired
    && args.lead.kind === 'cliente'
    && args.lead.owner_mode !== 'human'
    ? await loadClientHandoffSettings(args.admin, args.organizationId)
    : null;
  const roundRobinAssignee = clientHandoffSettings?.enabled && !postSaleHandoff
    ? await nextClientHandoffOwner(args.admin, args.organizationId, args.lead.id)
    : null;
  // Corretor com oportunidade concreta também precisa de um responsável no CRM (Taís).
  const brokerHandoffSettings = decision.handoffRequired
    && args.lead.kind === 'corretor'
    && args.lead.owner_mode !== 'human'
    && !args.lead.owner_id
    ? await loadClientHandoffSettings(args.admin, args.organizationId)
    : null;
  const brokerOwner = brokerHandoffSettings?.enabled ? brokerHandoffSettings : null;
  const designatedOwnerId = postSaleHandoff
    ? clientHandoffSettings?.secondary_owner_user_id ?? null
    : roundRobinAssignee?.user_id ?? args.lead.owner_id ?? brokerOwner?.primary_owner_user_id ?? null;
  const designatedOwnerName = postSaleHandoff
    ? clientHandoffSettings?.secondary_owner_name ?? 'Cíntia'
    : roundRobinAssignee?.owner_name
      ?? (clientHandoffSettings?.enabled ? clientHandoffSettings.primary_owner_name : null)
      ?? (brokerOwner?.primary_owner_user_id ? brokerOwner.primary_owner_name : null);
  const resolvedNextAction = designatedOwnerName && decision.handoffRequired && args.lead.kind !== 'geral'
    ? decision.nextAction.replace(/^Um consultor deve/i, `${designatedOwnerName} deve`)
    : decision.nextAction;
  const metadata = {
    ...(args.lead.metadata || {}),
    ...(revokePendingHandoff ? {
      nara_handoff_revocation_pending: true,
      nara_handoff_revoked_at: now,
      nara_handoff_revocation_source_message_id: args.sourceMessageId ?? null,
    } : {}),
    ...(routedToBroker ? {
      contact_kind_routed_from: 'geral',
      contact_kind_routed_to: 'corretor',
      contact_kind_routed_at: now,
      contact_kind_routed_reason: args.lastUserMessage,
    } : {}),
    ...(routedToAssistedSale ? {
      sale_assisted: true,
      sale_assisted_detected_at: now,
      sale_assisted_source_message: args.lastUserMessage,
    } : {}),
    ...(postSaleHandoff ? { post_sale_route: 'cintia_canal_2', post_sale_routed_at: now } : {}),
    ...(journey ? { nara_journey: journey } : {}),
    ai_extracted: {
      ...((args.lead.metadata?.ai_extracted && typeof args.lead.metadata.ai_extracted === 'object')
        ? args.lead.metadata.ai_extracted as Record<string, unknown>
        : {}),
      ...Object.fromEntries(Object.entries(args.turn.extracted).filter(([, value]) => value.trim() !== '')),
    },
    hybrid_last_decision: {
      priority_class: decision.priorityClass,
      stage: decision.stage,
      handoff_required: decision.handoffRequired,
      handoff_reason: decision.handoffReason,
      handoff_owner_id: designatedOwnerId,
      handoff_owner_name: designatedOwnerName,
      handoff_round_robin: Boolean(roundRobinAssignee),
      handoff_reused_assignment: roundRobinAssignee?.reused ?? false,
      routed_to_kind: routedToBroker ? 'corretor' : null,
      decided_at: now,
    },
  };

  const updatePayload: Record<string, unknown> = {
    ...(routedToBroker ? { kind: 'corretor' } : {}),
    stage: decision.stage,
    owner_mode: decision.ownerMode,
    ai_enabled: decision.aiEnabled,
    priority_class: decision.priorityClass,
    temperature: routedToBroker
      ? Math.max(20, Math.min(100, Math.round(args.turn.score)))
      : Math.max(0, Math.min(100, Math.round(args.turn.score))),
    ai_classification: classification,
    ai_summary: args.turn.summary,
    ai_next_action: resolvedNextAction,
    ai_last_classified_at: now,
    next_action: resolvedNextAction,
    next_action_type: decision.nextActionType,
    next_action_due_at: decision.nextActionDueAt,
    reactivation_at: decision.reactivationAt,
    last_ai_activity_at: now,
    metadata,
  };

  if (routedToBroker) {
    if (args.turn.extracted.company.trim()) updatePayload.company = args.turn.extracted.company.trim();
    if (args.turn.extracted.creci.trim()) updatePayload.creci = args.turn.extracted.creci.trim();
  }
  if (decision.handoffRequired && args.lead.owner_mode !== 'human') {
    // O prazo pertence a esta passagem. Só reaproveita a data se a mesma ainda está aberta;
    // a data de uma passagem anterior faria o worker expirar a nova em minutos.
    updatePayload.handoff_requested_at = args.lead.stage === 'passagem_pendente' && args.lead.handoff_requested_at
      ? args.lead.handoff_requested_at : now;
    if (args.lead.kind === 'cliente' && designatedOwnerId) {
      updatePayload.owner_id = designatedOwnerId;
    }
  }
  if (decision.stage === 'encerrado' && /opt-out/i.test(decision.nextAction)) {
    updatePayload.opt_out = true;
  }
  if (revokePendingHandoff) updatePayload.handoff_requested_at = null;

  if (agreedReturnWithdrawn) {
    // Clean up before persisting the cleared agreement. If this write fails,
    // the old agreement remains available so a retry can finish the cleanup.
    // Never touch human/general tasks, completed work or another organization.
    const { error: returnTaskError } = await args.admin.from('lead_tasks')
      .update({ status: 'cancelled', completed_at: now })
      .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
      .eq('status', 'pending').eq('created_by_kind', 'ai').eq('assigned_mode', 'ai')
      .in('dedupe_key', ['reactivation:agreed', 'reactivation:future']);
    if (returnTaskError) throw returnTaskError;
  }

  const updateLead = args.admin
    .from('leads')
    .update(updatePayload)
    .eq('id', args.lead.id)
    .eq('organization_id', args.organizationId);
  if (revokePendingHandoff) {
    const { data: claimed, error: updateError } = await updateLead
      .eq('stage', args.lead.stage).eq('owner_mode', 'ai').is('handoff_accepted_at', null)
      .select('id').maybeSingle();
    if (updateError) throw updateError;
    if (!claimed) throw new Error('O atendimento mudou durante a revogação; nenhuma pendência foi cancelada.');

    const { error: handoffError } = await args.admin.from('lead_handoffs')
      .update({ status: 'cancelled' })
      .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id).eq('status', 'pending');
    if (handoffError) throw handoffError;
    // Include already-cancelled IDs so a retry can finish partial cleanup.
    // Accepted handoffs are never targets of the queued-alert cancellation.
    const { data: cancelled, error: cancelledError } = await args.admin.from('lead_handoffs')
      .select('id').eq('organization_id', args.organizationId)
      .eq('lead_id', args.lead.id).eq('status', 'cancelled');
    if (cancelledError) throw cancelledError;
    const cancelledIds = (cancelled ?? []).map((row: { id: string }) => row.id);
    const { error: taskError } = await args.admin.from('lead_tasks')
      .update({ status: 'cancelled', completed_at: now })
      .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
      .eq('status', 'pending').like('dedupe_key', 'handoff:%');
    if (taskError) throw taskError;
    if (cancelledIds.length) {
      // Each recipient has its own status: never rewrite sent/processing/skipped.
      const { error: ownerAlertError } = await args.admin.from('client_handoff_alert_jobs')
        .update({ owner_status: 'cancelled', updated_at: now })
        .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
        .in('handoff_id', cancelledIds).eq('owner_status', 'queued');
      if (ownerAlertError) throw ownerAlertError;
      const { error: managerAlertError } = await args.admin.from('client_handoff_alert_jobs')
        .update({ manager_status: 'cancelled', updated_at: now })
        .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
        .in('handoff_id', cancelledIds).eq('manager_status', 'queued');
      if (managerAlertError) throw managerAlertError;
    }
    // No schema change: the marker only makes retrying checked updates safe.
    const { data: completed, error: completeError } = await args.admin.from('leads')
      .update({ metadata: { ...metadata, nara_handoff_revocation_pending: false } })
      .eq('organization_id', args.organizationId).eq('id', args.lead.id)
      .eq('stage', decision.stage).eq('owner_mode', 'ai').is('handoff_accepted_at', null)
      .select('id').maybeSingle();
    if (completeError) throw completeError;
    if (!completed) throw new Error('O atendimento mudou durante a conclusão da revogação.');
  } else if (agreedReturnWithdrawn) {
    // Preserve a concurrent human takeover rather than resuming AI from the
    // stale `futuro` snapshot. The cleanup above only targets obsolete AI tasks.
    const { data: resumed, error: updateError } = await updateLead
      .eq('stage', args.lead.stage).eq('owner_mode', args.lead.owner_mode || 'ai')
      .select('id').maybeSingle();
    if (updateError) throw updateError;
    if (!resumed) throw new Error('O atendimento mudou durante a antecipação do retorno; reavalie o estado atual.');
  } else {
    const { error: updateError } = await updateLead;
    if (updateError) throw updateError;
  }

  if (routedToBroker) {
    await Promise.all([
      args.admin.from('lead_handoffs')
        .update({ status: 'cancelled' })
        .eq('lead_id', args.lead.id)
        .eq('status', 'pending'),
      args.admin.from('lead_tasks')
        .update({ status: 'cancelled', completed_at: now })
        .eq('lead_id', args.lead.id)
        .eq('status', 'pending')
        .eq('dedupe_key', 'handoff:pending'),
    ]);
  }

  const shouldLog = routedToBroker
    || routedToAssistedSale
    || changed(decision.stage, args.lead.stage)
    || changed(decision.priorityClass, args.lead.priority_class)
    || changed(classification, args.lead.ai_classification)
    || changed(decision.nextAction, args.lead.next_action);

  if (shouldLog) {
    await args.admin.from('activities').insert({
      organization_id: args.organizationId,
      lead_id: args.lead.id,
      type: routedToBroker
        ? 'lead_direcionado_corretor'
        : routedToAssistedSale
          ? 'venda_assistida_identificada'
          : 'analise_hibrida_ia',
      title: decision.noteTitle,
      description: decision.noteDescription,
      metadata: {
        source_message_id: args.sourceMessageId ?? null,
        kind_before: args.lead.kind,
        kind_after: routedToBroker ? 'corretor' : args.lead.kind,
        sale_assisted: routedToAssistedSale,
        stage_before: args.lead.stage,
        stage_after: decision.stage,
        owner_mode: decision.ownerMode,
        priority_class: decision.priorityClass,
        classification,
        score: args.turn.score,
        handoff_required: decision.handoffRequired,
        handoff_owner_id: designatedOwnerId,
        handoff_owner_name: designatedOwnerName,
        next_action: resolvedNextAction,
        next_action_due_at: decision.nextActionDueAt,
      },
    });
  }

  if (decision.taskTitle && decision.taskDedupeKey) {
    const designatedHandoffTask = decision.handoffRequired
      && args.lead.kind !== 'geral'
      && Boolean(designatedOwnerId);
    const task = {
      organization_id: args.organizationId,
      lead_id: args.lead.id,
      assigned_to: designatedHandoffTask
        ? designatedOwnerId
        : decision.ownerMode === 'human'
          ? args.lead.owner_id
          : null,
      assigned_mode: designatedHandoffTask
        ? 'human'
        : postSaleHandoff
          ? 'human'
        : decision.ownerMode === 'human'
          ? 'human'
          : 'ai',
      type: decision.nextActionType,
      title: decision.taskTitle,
      description: postSaleHandoff
        ? `${decision.taskDescription} Responsável: Cíntia (Canal 2 do Plantão, +55 47 9238-1206).`
        : designatedOwnerName && designatedHandoffTask
        ? `${decision.taskDescription} Responsável: ${designatedOwnerName}.`
        : decision.taskDescription,
      priority: decision.taskPriority,
      status: 'pending',
      due_at: decision.taskDueAt,
      created_by_kind: 'ai',
      dedupe_key: decision.taskDedupeKey,
      metadata: {
        source_message_id: args.sourceMessageId ?? null,
        priority_class: decision.priorityClass,
        stage: decision.stage,
        routed_to_kind: routedToBroker ? 'corretor' : null,
        sale_assisted: routedToAssistedSale,
      },
    };
    const { data: existingTask } = await args.admin
      .from('lead_tasks')
      .select('id')
      .eq('lead_id', args.lead.id)
      .eq('dedupe_key', decision.taskDedupeKey)
      // Vencida continua sendo a mesma pendência: sem isto cada mensagem criava outra tarefa.
      .in('status', ['pending', 'overdue'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    const taskQuery = existingTask?.id
      ? args.admin.from('lead_tasks').update(task).eq('id', existingTask.id)
      : args.admin.from('lead_tasks').insert(task);
    const { error: taskError } = await taskQuery;
    if (taskError) console.error('[hybrid task]', taskError.message);
  }

  if (decision.handoffRequired && args.lead.owner_mode !== 'human') {
    const expiresAt = decision.nextActionDueAt;
    let materialQuery = args.admin.from('messages')
      .select('id,direction,body,status,created_at,raw_payload')
      .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
      .eq('direction', 'out').in('status', ['sent', 'delivered', 'read']);
    const resetAt = args.lead.metadata?.nara_reset_at;
    if (typeof resetAt === 'string') materialQuery = materialQuery.gte('created_at', resetAt);
    const { data: sentMaterials, error: materialsError } = await materialQuery.order('created_at', { ascending: false }).limit(100);
    if (materialsError) console.error('[nara briefing materials]', materialsError.code || 'unavailable');
    const handoffBriefing = buildNaraHandoffBriefing({
      lead: args.lead, turn: args.turn, metadata, lastUserMessage: args.lastUserMessage,
      sourceMessageId: args.sourceMessageId, responsibleId: designatedOwnerId || null,
      responsibleName: designatedOwnerName, nextAction: resolvedNextAction,
      priority: decision.priorityClass, dueAt: expiresAt,
      materials: deliveredNaraMaterials(sentMaterials || []),
    });
    const handoff = {
      organization_id: args.organizationId,
      lead_id: args.lead.id,
      requested_by: 'ai',
      offered_to: designatedOwnerId,
      backup_to: args.lead.backup_owner_id,
      priority_class: decision.priorityClass,
      reason: decision.handoffReason,
      briefing: handoffBriefing,
      status: 'pending',
      expires_at: expiresAt,
    };
    const { data: existing } = await args.admin
      .from('lead_handoffs')
      .select('id')
      .eq('organization_id', args.organizationId)
      .eq('lead_id', args.lead.id)
      .eq('status', 'pending')
      .maybeSingle();

    let handoffId: string | null = existing?.id ?? null;
    if (existing?.id) {
      const { data: updatedHandoff, error } = await args.admin
        .from('lead_handoffs')
        .update(handoff)
        .eq('id', existing.id)
        .select('id')
        .single();
      if (error) throw error;
      handoffId = updatedHandoff.id;
    } else {
      const { data: createdHandoff, error } = await args.admin
        .from('lead_handoffs')
        .insert(handoff)
        .select('id')
        .single();
      if (error) throw error;
      handoffId = createdHandoff.id;
    }

    if (handoffId && args.lead.kind === 'cliente') {
      const common = { organizationId: args.organizationId, leadId: args.lead.id,
        source: 'hybrid_handoff', evidence: { handoff_id: handoffId },
        dimensions: { contact_kind: args.lead.kind, responsible_id: designatedOwnerId || undefined } };
      await tryRecordNaraFunnelEvent(args.admin, { ...common, event: 'atendimento_humano_solicitado' });
      if (designatedOwnerId) await tryRecordNaraFunnelEvent(args.admin, { ...common, event: 'encaminhado' });
    }

    if (
      handoffId
      && args.lead.kind === 'cliente'
      && (postSaleHandoff || (clientHandoffSettings?.enabled && designatedOwnerId))
    ) {
      const { error: queueError } = await args.admin
        .from('client_handoff_alert_jobs')
        .upsert({
          organization_id: args.organizationId,
          lead_id: args.lead.id,
          handoff_id: handoffId,
          briefing: handoffBriefing,
          recipient_kind: postSaleHandoff ? 'post_sale' : 'commercial',
          owner_status: 'queued',
          manager_status: postSaleHandoff ? 'skipped' : 'queued',
          updated_at: now,
        }, { onConflict: 'handoff_id', ignoreDuplicates: true });
      if (queueError && queueError.code !== '42P01' && queueError.code !== 'PGRST205') {
        console.error('[handoff alert queue]', queueError.message);
      }
      if (!queueError && existing?.id) {
        // A later customer reply updates the pending handoff. Refresh a queued
        // recipient's briefing without resetting sent/processing/skipped state
        // or producing a second job. The status filter is checked at write time.
        for (const recipientStatus of ['owner_status', 'manager_status']) {
          const { error: refreshError } = await args.admin.from('client_handoff_alert_jobs')
            .update({ briefing: handoffBriefing, updated_at: now })
            .eq('organization_id', args.organizationId).eq('lead_id', args.lead.id)
            .eq('handoff_id', handoffId).eq(recipientStatus, 'queued');
          if (refreshError && refreshError.code !== '42P01' && refreshError.code !== 'PGRST205') {
            console.error('[handoff alert briefing]', refreshError.message);
          }
        }
      }
    }
  }

  return decision;
}
