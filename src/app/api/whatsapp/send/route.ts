import { PLANTAO_HUMAN_PAUSE_MS } from '@/lib/whatsapp/plantaoHumanPause';
import { after, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { generateAiTurn } from '@/lib/ai';
import { loadAiContext } from '@/lib/ai-context';
import { recordAiUsage } from '@/lib/ai-usage';
import { applyHybridDecision } from '@/lib/hybrid-server';
import type { Lead } from '@/lib/types';
import {
  channelAccess,
  ensureConversation,
  findChannelById,
  findChannelByRole,
  roleForLeadKind,
  type WhatsAppConversationRecord,
} from '@/lib/whatsapp/channelService';
import {
  isCustomerServiceWindowOpen,
  leadWindowExpiresAt,
  OUTSIDE_WINDOW_MESSAGE,
} from '@/lib/whatsapp/window';
import { normalizeWaId } from '@/lib/whatsapp/utils';
import { findCanonicalLeadByPhone } from '@/lib/contact-identity';
import { change, content, finishQuote } from '@/lib/broker-simulation-server';

export const runtime = 'nodejs';
export const maxDuration = 60;

type Material = { id: string; title: string; original_name: string; storage_path: string;
  storage_bucket: string; mime_type: string; size_bytes: number; development_id: string };

function mediaKind(f: Material, org: string): 'video' | 'document' | 'image' | null {
  if (f.storage_bucket !== 'development-files' || !f.storage_path.startsWith(org + '/') ||
    f.storage_path.includes('..') || !(f.size_bytes > 0)) return null;
  if (f.mime_type === 'video/mp4' && f.size_bytes <= 16_000_000) return 'video';
  if (['image/jpeg','image/png'].includes(f.mime_type) && f.size_bytes <= 5_000_000) return 'image';
  if (['application/pdf','application/msword','application/vnd.ms-excel','application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'].includes(f.mime_type)
    && f.size_bytes <= 100_000_000) return 'document';
  return null;
}

async function catalog(org: string, id?: string) {
  const db = createAdminClient();
  let q = db.from('development_files')
    .select('id,title,original_name,storage_path,storage_bucket,mime_type,size_bytes,development_id')
    .eq('organization_id', org).eq('active', true);
  if (id) q = q.eq('id', id);
  const [files, projects] = await Promise.all([q.order('title'), db.from('developments')
    .select('id,name').eq('organization_id', org).eq('active', true)]);
  if (files.error || projects.error) throw new Error('Falha ao carregar os arquivos.');
  const names = new Map<string,string>((projects.data ?? []).map(d => [d.id,d.name] as const));
  return ((files.data ?? []) as Material[]).flatMap(file => {
    const type = mediaKind(file, org);
    const project = names.get(file.development_id);
    return type && project ? [{file,type,project}] : [];
  });
}

export async function GET() {
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return NextResponse.json({}, {status:401});
  const {data:m} = await db.from('memberships').select('organization_id,role').eq('user_id',user.id).limit(1).maybeSingle();
  if (!m || m.role === 'viewer') return NextResponse.json({}, {status:403});
  const files = (await catalog(m.organization_id)).map(({file,project,type}) => ({
    id:file.id, label: [project, file.title || file.original_name, type === 'video' ? 'Vídeo' : type === 'image' ? 'Imagem' : 'Documento'].join(' · ')
  }));
  return NextResponse.json({files}, {headers:{'Cache-Control':'private, no-store'}});
}

async function analyzeAfterHumanMessage(organizationId: string, leadId: string) {
  const admin = createAdminClient();
  const { data: leadData } = await admin.from('leads').select('*').eq('id', leadId).maybeSingle();
  const lead = leadData as Lead | null;
  if (!lead || lead.opt_out || lead.kind === 'geral') return;
  const context = await loadAiContext(admin, organizationId, lead.kind);
  if (context.config?.active === false) return;
  const { data: rows } = await admin.from('messages').select('direction,body')
    .eq('lead_id', leadId).neq('direction', 'system').order('created_at', { ascending: true }).limit(100);
  const history = (rows ?? []).map((row) => ({
    role: row.direction === 'in' ? 'user' as const : 'assistant' as const,
    content: row.body,
  }));
  if (!history.length) return;
  const turn = await generateAiTurn(lead, history, context);
  if (!turn) return;
  const lastUserMessage = [...history].reverse().find((item) => item.role === 'user')?.content ?? '';
  await applyHybridDecision({ admin, organizationId, lead, turn, lastUserMessage });
  await recordAiUsage({ admin, organizationId, leadId, records: turn.usage_records ?? [] });
}

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sessão expirada.' }, { status: 401 });

    const { data: membership } = await supabase.from('memberships')
      .select('organization_id,role').eq('user_id', user.id).limit(1).maybeSingle();
    if (!membership || membership.role === 'viewer') {
      return NextResponse.json({ error: 'Você não possui permissão para enviar mensagens.' }, { status: 403 });
    }

    const body = await request.json().catch(() => ({})) as { leadId?: unknown; body?: unknown; conversationId?: unknown; fileId?: unknown; quoteId?: unknown };
    const leadId = String(body.leadId ?? '');
    const requestedConversationId = String(body.conversationId ?? '').trim();
    let text = String(body.body ?? '').trim().slice(0, 4096);
    const quoteId = String(body.quoteId ?? '').trim();
    const fileId = String(body.fileId ?? '').trim();
    if (!leadId || (!text && !fileId && !quoteId) || (quoteId && (text || fileId)) || (fileId && text.length > 1024)) return NextResponse.json({ error: 'Confira o arquivo e a legenda (até 1.024 caracteres).' }, { status: 400 });
    const item = fileId ? (await catalog(membership.organization_id,fileId))[0] : undefined;
    if (fileId && !item) return NextResponse.json({error:'Arquivo indisponível.'},{status:409});

    const admin = createAdminClient();
    const { data: leadData } = await admin.from('leads').select('*')
      .eq('id', leadId).eq('organization_id', membership.organization_id).maybeSingle();
    const requestedLead = leadData as Lead | null;
    if (!requestedLead) return NextResponse.json({ error: 'Contato não encontrado.' }, { status: 404 });
    if (!requestedLead.phone) return NextResponse.json({ error: 'O contato não possui telefone válido.' }, { status: 400 });

    const lead = await findCanonicalLeadByPhone({
      admin,
      organizationId: membership.organization_id,
      phone: requestedLead.phone,
      preferredKind: requestedLead.kind,
    }) ?? requestedLead;
    if (!lead.phone) return NextResponse.json({ error: 'O contato não possui telefone válido.' }, { status: 400 });

    const canonicalizedFromLeadId = requestedLead.id !== lead.id ? requestedLead.id : null;
    if ((item || quoteId) && (lead.opt_out || requestedLead.opt_out || canonicalizedFromLeadId || (quoteId && lead.kind !== 'corretor'))) {
      return NextResponse.json({error:'Confira o contato principal e a autorização para envio.'},{status:409});
    }
    const isBroker = lead.kind === 'corretor';
    const isGeneral = lead.kind === 'geral';
    const sharedPlantaoContact = isBroker || isGeneral;
    const takeoverAt = new Date().toISOString();
    const takeoverMetadata = sharedPlantaoContact ? {
      ...(lead.metadata || {}),
      whatsapp_manual_takeover: true,
      whatsapp_manual_takeover_at: takeoverAt,
      whatsapp_manual_takeover_by: user.id,
    } : (lead.metadata || {});

    // No número compartilhado do Plantão, uma resposta manual assume a conversa.
    // Para clientes do canal da Nara, mantemos a passagem explícita existente.
    if (lead.owner_mode === 'ai' && lead.ai_enabled && !sharedPlantaoContact) {
      return NextResponse.json({ error: 'Aceite a passagem ou assuma a conversa antes de enviar uma mensagem humana.' }, { status: 409 });
    }
    if (sharedPlantaoContact && !quoteId) {
      const { error: takeoverError } = await admin.from('leads').update({
        owner_id: lead.owner_id || user.id,
        owner_mode: 'human',
        ai_enabled: false,
        automation_paused: true,
        ...(isBroker ? { plantao_human_pause_until: new Date(Date.now() + PLANTAO_HUMAN_PAUSE_MS).toISOString() } : {}),
        metadata: takeoverMetadata,
        updated_at: takeoverAt,
      }).eq('id', lead.id);
      if (takeoverError) throw takeoverError;
    }

    let selectedConversation: WhatsAppConversationRecord | null = null;

    if (requestedConversationId) {
      const { data: requestedConversation, error: requestedConversationError } = await admin
        .from('whatsapp_conversations')
        .select('*')
        .eq('id', requestedConversationId)
        .eq('organization_id', membership.organization_id)
        .maybeSingle();
      if (requestedConversationError) throw requestedConversationError;
      if (!requestedConversation) {
        return NextResponse.json({ error: 'Conversa não encontrada.' }, { status: 404 });
      }
      const conversationPhone = normalizeWaId(String(requestedConversation.contact_wa_id || ''));
      const leadPhone = normalizeWaId(String(lead.phone || ''));
      if (!conversationPhone || !leadPhone || conversationPhone !== leadPhone) {
        return NextResponse.json({ error: 'A conversa selecionada não pertence a este contato.' }, { status: 404 });
      }
      if (requestedConversation.lead_id !== lead.id) {
        const { data: relinked, error: relinkError } = await admin
          .from('whatsapp_conversations')
          .update({ lead_id: lead.id, updated_at: new Date().toISOString() })
          .eq('id', requestedConversation.id)
          .select('*')
          .single();
        if (relinkError) throw relinkError;
        selectedConversation = relinked as WhatsAppConversationRecord;
      } else {
        selectedConversation = requestedConversation as WhatsAppConversationRecord;
      }
    } else {
      const { data: currentConversation, error: conversationReadError } = await admin
        .from('whatsapp_conversations')
        .select('*')
        .eq('lead_id', lead.id)
        .order('last_inbound_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (conversationReadError) throw conversationReadError;
      selectedConversation = currentConversation as WhatsAppConversationRecord | null;
    }

    let channel = selectedConversation
      ? await findChannelById(admin, membership.organization_id, selectedConversation.channel_id)
      : null;

    if (requestedConversationId && channel?.status !== 'connected') {
      return NextResponse.json({ error: 'O canal desta conversa não está conectado no momento.' }, { status: 409 });
    }

    if (channel?.status !== 'connected') channel = null;
    channel ??= await findChannelByRole(
      admin,
      membership.organization_id,
      roleForLeadKind(lead.kind),
    );
    if (!channel) return NextResponse.json({ error: 'O canal do WhatsApp ainda não está conectado.' }, { status: 409 });

    const storedConversation = selectedConversation?.channel_id === channel.id
      ? selectedConversation
      : null;
    const destination = normalizeWaId(storedConversation?.contact_wa_id ?? lead.phone);
    if (!destination) return NextResponse.json({ error: 'O telefone do contato não possui dígitos válidos.' }, { status: 400 });

    const conversation = storedConversation ?? await ensureConversation({
      admin,
      channel,
      contactWaId: destination,
      leadId: lead.id,
    });
    const windowExpiresAt = conversation.window_expires_at ?? leadWindowExpiresAt(lead);
    if (!isCustomerServiceWindowOpen(windowExpiresAt)) {
      return NextResponse.json({
        error: OUTSIDE_WINDOW_MESSAGE,
        code: 'WHATSAPP_WINDOW_CLOSED',
      }, { status: 409 });
    }

    if (normalizeWaId(lead.phone) !== destination) {
      const { error: phoneUpdateError } = await admin.from('leads').update({
        phone: destination,
        metadata: {
          ...takeoverMetadata,
          whatsapp_canonical_wa_id: destination,
          whatsapp_phone_corrected_at: new Date().toISOString(),
        },
      }).eq('id', lead.id);
      if (phoneUpdateError) throw phoneUpdateError;
    }

    const { provider, accessToken, phoneNumberId } = channelAccess(channel);
    if (quoteId && channel.role !== 'corretor') return NextResponse.json({error:'Use o canal do Plantão.'},{status:409});
    const quote = quoteId ? await change(admin,membership.organization_id,lead.id,quoteId,'send',user.id,false) : null;
    if (quote) text = content(quote);
    let link = '';
    if (item) {
      const signed = await admin.storage.from(item.file.storage_bucket).createSignedUrl(item.file.storage_path, 1800);
      if (!signed.data?.signedUrl || signed.error) throw new Error('Não foi possível abrir o arquivo.');
      link = signed.data.signedUrl;
    }
    const displayBody = item ? ['[' + item.project + ' · ' + item.file.title + ']',text].filter(Boolean).join(' ') : text;
    const result = item ? await provider.sendMedia({
      phoneNumberId, accessToken, to: destination, type: item.type, link,
      caption: text || undefined, filename: item.type === 'document' ? item.file.original_name : undefined,
    }) : await provider.sendText({
      phoneNumberId,
      accessToken,
      to: destination,
      body: text,
    });
    const now = new Date().toISOString();

    const transport = {
      organization_id: membership.organization_id,
      channel_id: channel.id,
      conversation_id: conversation.id,
      lead_id: lead.id,
      wamid: result.messageId,
      direction: 'out',
      sender_kind: 'humano',
      type: item?.type ?? 'text',
      body: displayBody,
      payload: { provider: result.raw, sender_user_id: user.id, development_file_id: item?.file.id, simulation_id:quote?.id },
      status: 'sent',
      category: 'service',
      sent_at: now,
    };
    if (result.messageId) {
      const { error: transportError } = await admin.from('whatsapp_messages')
        .upsert(transport, { onConflict: 'wamid', ignoreDuplicates: true });
      if (transportError) throw transportError;
    } else {
      const { error: transportError } = await admin.from('whatsapp_messages').insert(transport);
      if (transportError) throw transportError;
    }

    const { data: message, error } = await admin.from('messages').insert({
      organization_id: membership.organization_id,
      lead_id: lead.id,
      whatsapp_connection_id: channel.legacy_connection_id ?? null,
      whatsapp_channel_id: channel.id,
      whatsapp_conversation_id: conversation.id,
      direction: 'out',
      sender_kind: 'humano',
      sender_user_id: user.id,
      body: displayBody,
      status: 'sent',
      whatsapp_message_id: result.messageId,
      raw_payload: { category: 'service', type: item?.type ?? 'text', development_file_id: item?.file.id },
    }).select('*').single();
    if (error) throw error;

    const nextStage = isBroker
      ? lead.stage
      : isGeneral
        ? (lead.stage === 'encerrado' ? 'encerrado' : 'humano_ativo')
        : (['agendado', 'pos_reuniao', 'proposta_negociacao'].includes(lead.stage) ? lead.stage : 'humano_ativo');

    if (quote) await finishQuote(admin,quote,user.id,now);
    await admin.from('leads').update({
      owner_id: lead.owner_id || user.id,
      owner_mode: 'human',
      ai_enabled: false,
      automation_paused: sharedPlantaoContact,
      ...(quote ? {plantao_human_pause_until:new Date(Date.now()+PLANTAO_HUMAN_PAUSE_MS).toISOString()} : {}),
      stage: nextStage,
      ...(sharedPlantaoContact ? { metadata: takeoverMetadata } : {}),
      last_outbound_at: now,
      last_human_activity_at: now,
      updated_at: now,
    }).eq('id', lead.id);
    await admin.from('lead_tasks').update({ status: 'completed', completed_at: now })
      .eq('lead_id', lead.id).eq('status', 'pending').in('dedupe_key', ['human:first-contact', 'handoff:pending']);
    await admin.from('activities').insert({
      organization_id: membership.organization_id,
      lead_id: lead.id,
      user_id: user.id,
      type: 'mensagem_humana',
      title: isBroker
        ? 'Comercial respondeu ao corretor pelo WhatsApp'
        : isGeneral
          ? 'Comercial respondeu ao contato geral pelo WhatsApp'
          : 'Consultor respondeu pelo WhatsApp',
      description: displayBody,
      metadata: { message_id: message.id, whatsapp_channel_id: channel.id, category: 'service', manual_takeover: sharedPlantaoContact },
    });

    // A análise silenciosa só pertence ao funil de clientes. Contatos gerais não
    // disparam IA e o Plantão permanece pausado depois da resposta manual.
    if (lead.kind === 'cliente') {
      after(async () => {
        try {
          await analyzeAfterHumanMessage(membership.organization_id, lead.id);
        } catch (analysisError) {
          console.error('[silent hybrid analysis]', analysisError);
          await createAdminClient().from('activities').insert({
            organization_id: membership.organization_id,
            lead_id: lead.id,
            type: 'falha_analise_silenciosa',
            title: 'A análise silenciosa da IA falhou',
            description: analysisError instanceof Error ? analysisError.message : 'Erro desconhecido.',
            metadata: { message_id: message.id },
          });
        }
      });
    }

    if (canonicalizedFromLeadId) {
      try {
        await admin.rpc('merge_duplicate_lead', {
          p_keep: lead.id,
          p_dup: canonicalizedFromLeadId,
        });
      } catch (mergeError) {
        console.error('[whatsapp send canonical merge]', mergeError);
      }
    }

    return NextResponse.json({
      message,
      windowExpiresAt,
      manualTakeover: sharedPlantaoContact,
      canonicalLeadId: lead.id,
      mergedFromLeadId: canonicalizedFromLeadId,
    });
  } catch (error) {
    console.error('[whatsapp send]', error);
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Não foi possível enviar a mensagem.' }, { status: 500 });
  }
}
