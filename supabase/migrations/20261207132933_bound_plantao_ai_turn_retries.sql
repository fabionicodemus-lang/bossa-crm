-- Prevent unlimited AI retries on the same broker message; keep Nara unchanged.
alter table public.whatsapp_ai_turn_claims
  add column if not exists attempt_count integer not null default 1 check (attempt_count >= 1),
  add column if not exists processed_at timestamptz,
  add column if not exists terminal_reason text;

-- Previous claims did not store attempt counts. Retire expired broker claims
-- rather than reprocess historical conversations with unknown retry counts.
update public.whatsapp_ai_turn_claims c
set attempt_count=3, processed_at=now(), terminal_reason='legacy_retry_stopped'
from public.whatsapp_conversations w
join public.whatsapp_channels ch on ch.id=w.channel_id
where c.conversation_id=w.id and ch.role='corretor'
  and c.sent_at is null and c.expires_at<now() and c.processed_at is null;

create or replace function public.claim_whatsapp_ai_turn(p_conversation_id uuid, p_source_message_id uuid)
returns boolean language plpgsql security definer set search_path=public as $function$
declare
  v_latest uuid;
  v_claimed uuid;
  v_broker boolean;
  v_exhausted uuid;
begin
  select ch.role='corretor' into v_broker
  from public.whatsapp_conversations w join public.whatsapp_channels ch on ch.id=w.channel_id
  where w.id=p_conversation_id;
  if not found then return false; end if;
  select id into v_latest from public.messages
  where whatsapp_conversation_id=p_conversation_id and direction='in'
  order by created_at desc,id desc limit 1;
  if v_latest is distinct from p_source_message_id then return false; end if;
  insert into public.whatsapp_ai_turn_claims as c
    (conversation_id,source_message_id,claimed_at,expires_at,sent_at,attempt_count,processed_at,terminal_reason)
  values (p_conversation_id,p_source_message_id,now(),
    now()+case when v_broker then interval '5 minutes' else interval '120 seconds' end,
    null,1,null,null)
  on conflict (conversation_id) do update
  set source_message_id=excluded.source_message_id,
      claimed_at=excluded.claimed_at,
      expires_at=excluded.expires_at,
      sent_at=null,
      attempt_count=case when c.source_message_id is distinct from excluded.source_message_id then 1 else c.attempt_count+1 end,
      processed_at=null,
      terminal_reason=null
  where c.source_message_id is distinct from excluded.source_message_id
     or (c.sent_at is null and c.expires_at<now()
        and (not v_broker or (c.processed_at is null and c.attempt_count<3)))
  returning source_message_id into v_claimed;
  if v_claimed is not null then return true; end if;

  -- One terminal audit event, without another model call or outbound message.
  if v_broker then
    update public.whatsapp_ai_turn_claims c
    set processed_at=now(),terminal_reason='retry_exhausted'
    where c.conversation_id=p_conversation_id and c.source_message_id=p_source_message_id
      and c.sent_at is null and c.processed_at is null
      and c.attempt_count>=3 and c.expires_at<now()
    returning c.source_message_id into v_exhausted;
    if v_exhausted is not null then
      insert into public.activities(organization_id,lead_id,type,title,description,metadata)
      select w.organization_id,w.lead_id,'plantao_retry_exhausted',
        'Plantão: limite de processamento atingido',
        'A mensagem não teve resposta confirmada após três tentativas. Verificar atendimento humano; nenhuma nova chamada de IA será feita para esta mensagem.',
        jsonb_build_object('conversation_id',w.id,'source_message_id',v_exhausted,'attempt_count',3)
      from public.whatsapp_conversations w where w.id=p_conversation_id;
    end if;
  end if;
  return false;
end;
$function$;

-- A successful model result is terminal for generation, even when intentionally
-- not sent. The active claim can still complete the original outbound send.
create or replace function public.whatsapp_ai_turn_mark_processed(p_conversation_id uuid,p_source_message_id uuid)
returns void language sql set search_path=public as $function$
  update public.whatsapp_ai_turn_claims c
  set processed_at=now(),terminal_reason='ai_generated'
  where c.conversation_id=p_conversation_id and c.source_message_id=p_source_message_id
    and c.processed_at is null and c.sent_at is null and c.expires_at>=now()
    and exists(select 1 from public.whatsapp_conversations w
      join public.whatsapp_channels ch on ch.id=w.channel_id
      where w.id=c.conversation_id and ch.role='corretor');
$function$;

-- Resume expired human pauses as before; do not select a message already
-- claimed, sent or terminal. Only the latest pending live message is eligible.
create or replace function public.plantao_human_pause_candidates(p_limit integer default 3)
returns table(lead_id uuid) language sql stable set search_path=public as $function$
  with eligible as (
    select l.*, exists (
      select 1 from public.messages m
      join public.whatsapp_channels ch on ch.id=m.whatsapp_channel_id
      join public.whatsapp_conversations w on w.id=m.whatsapp_conversation_id
      where m.lead_id=l.id and ch.role='corretor' and m.direction='in' and m.sender_kind='lead'
        and m.id=(select x.id from public.messages x where x.lead_id=l.id
          and x.direction='in' and x.sender_kind='lead' order by x.created_at desc,x.id desc limit 1)
        and m.created_at>l.plantao_human_pause_until-interval '30 minutes'
        and m.created_at>now()-interval '24 hours'
        and w.window_expires_at>now()
        and coalesce(m.raw_payload->>'source','')<>'whatsapp_business_app_history'
        and not exists(select 1 from public.messages o where o.whatsapp_conversation_id=m.whatsapp_conversation_id
          and o.direction='out' and o.created_at>=m.created_at)
        and not exists(select 1 from public.whatsapp_ai_turn_claims c
          where c.conversation_id=m.whatsapp_conversation_id and c.source_message_id=m.id
            and (c.sent_at is not null or c.processed_at is not null or c.expires_at>=now()))
    ) as waiting
    from public.leads l where l.kind='corretor' and l.plantao_human_pause_until<=now()
    and not l.opt_out and l.archived_at is null and l.stage not in ('encerrado','fechado_ganho')
    and coalesce(l.next_action_type,'')<>'falha_ia'
  ) select id from eligible
  where automation_paused or (owner_mode='ai' and ai_enabled and waiting)
  order by waiting desc,plantao_human_pause_until desc,id limit greatest(1,least(p_limit,20));
$function$;

revoke all on function public.claim_whatsapp_ai_turn(uuid,uuid) from public,anon,authenticated;
grant execute on function public.claim_whatsapp_ai_turn(uuid,uuid) to service_role;
revoke all on function public.whatsapp_ai_turn_mark_processed(uuid,uuid) from public,anon,authenticated;
grant execute on function public.whatsapp_ai_turn_mark_processed(uuid,uuid) to service_role;
revoke all on function public.plantao_human_pause_candidates(integer) from public,anon,authenticated;
grant execute on function public.plantao_human_pause_candidates(integer) to service_role;
