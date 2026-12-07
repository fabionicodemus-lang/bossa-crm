-- Daily AI spend guard in BRT. Separate conservative reservations from
-- actual token estimates. Only trusted server code can access these tables/RPCs.
create table public.ai_budget_settings (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  daily_limit_usd numeric(12,4) not null default 1 check (daily_limit_usd between 0 and 1000),
  blocked_day date,
  blocked_count integer not null default 0,
  last_blocked_at timestamptz,
  updated_at timestamptz not null default now()
);
create table public.ai_budget_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  budget_day date not null,
  area text not null check (length(area) between 1 and 80),
  request_kind text not null check (length(request_kind) between 1 and 80),
  model text not null check (length(model) between 1 and 120),
  reserved_usd numeric(16,8) not null check (reserved_usd>0),
  actual_usd numeric(16,8) check (actual_usd>=0),
  input_tokens bigint not null default 0 check (input_tokens>=0),
  output_tokens bigint not null default 0 check (output_tokens>=0),
  cached_tokens bigint not null default 0 check (cached_tokens>=0),
  request_id text,
  status text not null default 'reserved' check (status in ('reserved','settled','uncertain')),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index ai_budget_requests_org_day_idx on public.ai_budget_requests(organization_id,budget_day);
create index ai_budget_requests_request_idx on public.ai_budget_requests(organization_id,request_id) where request_id is not null;
alter table public.ai_budget_settings enable row level security;
alter table public.ai_budget_requests enable row level security;
revoke all on public.ai_budget_settings,public.ai_budget_requests from public,anon,authenticated;
grant select,insert,update on public.ai_budget_settings,public.ai_budget_requests to service_role;
insert into public.ai_budget_settings(organization_id) select id from public.organizations on conflict do nothing;

-- Historical logs and per-request ledger share provider IDs: count a request once.
-- A reservation with no actual token report is deliberately kept at its estimate.
create or replace function public.ai_budget_usage(p_org uuid,p_from date,p_to date)
returns table(day date,area text,request_kind text,model text,cost_usd numeric,
  input_tokens bigint,output_tokens bigint,cached_tokens bigint,provisional boolean)
language sql stable set search_path=public as $fn$
 select r.budget_day,r.area,r.request_kind,r.model,
   coalesce(r.actual_usd,r.reserved_usd),r.input_tokens,r.output_tokens,r.cached_tokens,r.actual_usd is null
 from public.ai_budget_requests r
 where r.organization_id=p_org and r.budget_day between p_from and p_to
 union all
 select (u.created_at at time zone 'America/Sao_Paulo')::date,
   case l.kind::text when 'corretor' then 'plantao' when 'cliente' then 'nara' else 'historico' end,
   u.request_kind,u.model,coalesce(u.estimated_cost_usd,0),
   coalesce(u.input_tokens,0)::bigint,coalesce(u.output_tokens,0)::bigint,coalesce(u.cached_tokens,0)::bigint,
   u.estimated_cost_usd is null
 from public.ai_usage_logs u left join public.leads l on l.id=u.lead_id and l.organization_id=u.organization_id
 where u.organization_id=p_org
   and u.created_at >= p_from::timestamp at time zone 'America/Sao_Paulo'
   and u.created_at < (p_to+1)::timestamp at time zone 'America/Sao_Paulo'
   and not exists(select 1 from public.ai_budget_requests r where r.organization_id=p_org and r.request_id=u.request_id and u.request_id is not null and u.request_id<>'');
$fn$;

create or replace function public.reserve_ai_budget(p_org uuid,p_area text,p_kind text,p_model text,p_estimate numeric)
returns uuid language plpgsql set search_path=public as $fn$
declare
  v_day date := (now() at time zone 'America/Sao_Paulo')::date;
  v_limit numeric; v_used numeric; v_id uuid;
begin
  if p_estimate is null or p_estimate<=0 or p_estimate>100000 or p_estimate='NaN'::numeric then raise exception 'Invalid AI cost estimate'; end if;
  insert into public.ai_budget_settings(organization_id) values(p_org) on conflict do nothing;
  select daily_limit_usd into v_limit from public.ai_budget_settings where organization_id=p_org for update;
  select coalesce(sum(cost_usd),0) into v_used from public.ai_budget_usage(p_org,v_day,v_day);
  if v_used + p_estimate > v_limit then
    update public.ai_budget_settings set blocked_count=case when blocked_day=v_day then blocked_count+1 else 1 end,
      blocked_day=v_day,last_blocked_at=now() where organization_id=p_org;
    return null;
  end if;
  insert into public.ai_budget_requests(organization_id,budget_day,area,request_kind,model,reserved_usd)
  values(p_org,v_day,p_area,p_kind,p_model,p_estimate) returning id into v_id;
  return v_id;
end;
$fn$;

create or replace function public.settle_ai_budget(p_org uuid,p_id uuid,p_actual numeric,p_request_id text,
  p_model text,p_input bigint,p_output bigint,p_cached bigint)
returns void language plpgsql set search_path=public as $fn$
begin
  if p_actual is not null and (p_actual<0 or p_actual='NaN'::numeric) then raise exception 'Invalid actual AI cost'; end if;
  perform 1 from public.ai_budget_settings where organization_id=p_org for update;
  update public.ai_budget_requests set
    actual_usd=p_actual,request_id=nullif(p_request_id,''),model=coalesce(nullif(p_model,''),model),
    input_tokens=greatest(coalesce(p_input,0),0),output_tokens=greatest(coalesce(p_output,0),0),
    cached_tokens=greatest(coalesce(p_cached,0),0),
    status=case when p_actual is null then 'uncertain' else 'settled' end,settled_at=now()
  where organization_id=p_org and id=p_id and status='reserved';
end;
$fn$;

create or replace function public.ai_budget_report(p_org uuid)
returns jsonb language sql stable set search_path=public as $fn$
 with dates as (select (now() at time zone 'America/Sao_Paulo')::date as today),
 settings as (select coalesce(s.daily_limit_usd,1) as daily_limit,
    case when s.blocked_day=d.today then s.blocked_count else 0 end as blocked_today,s.last_blocked_at
    from dates d left join public.ai_budget_settings s on s.organization_id=p_org),
 usage as (select u.* from dates d cross join lateral public.ai_budget_usage(p_org,date_trunc('month',d.today)::date,d.today) u),
 breakdown as (select area,request_kind,model,count(*) as calls,sum(cost_usd) as cost_usd,
   sum(input_tokens) as input_tokens,sum(output_tokens) as output_tokens,sum(cached_tokens) as cached_tokens,
   count(*) filter(where provisional) as provisional_calls from usage group by 1,2,3),
 daily as (select day,count(*) calls,sum(cost_usd) cost_usd from usage group by day)
 select jsonb_build_object(
 'day',d.today,'daily_limit_usd',s.daily_limit,'blocked_today',s.blocked_today,'last_blocked_at',s.last_blocked_at,
 'today_usd',coalesce((select sum(cost_usd) from usage where day=d.today),0),
 'month_usd',coalesce((select sum(cost_usd) from usage),0),
 'provisional_today_usd',coalesce((select sum(cost_usd) from usage where day=d.today and provisional),0),
 'calls_today',(select count(*) from usage where day=d.today),
 'calls_month',(select count(*) from usage),
 'breakdown',coalesce((select jsonb_agg(to_jsonb(b) order by b.cost_usd desc) from breakdown b),'[]'::jsonb),
 'daily',coalesce((select jsonb_agg(to_jsonb(x) order by x.day desc) from daily x),'[]'::jsonb)
 ) from dates d cross join settings s;
$fn$;

revoke all on function public.ai_budget_usage(uuid,date,date),public.reserve_ai_budget(uuid,text,text,text,numeric),
  public.settle_ai_budget(uuid,uuid,numeric,text,text,bigint,bigint,bigint),public.ai_budget_report(uuid) from public,anon,authenticated;
grant execute on function public.ai_budget_usage(uuid,date,date),public.reserve_ai_budget(uuid,text,text,text,numeric),
  public.settle_ai_budget(uuid,uuid,numeric,text,text,bigint,bigint,bigint),public.ai_budget_report(uuid) to service_role;
