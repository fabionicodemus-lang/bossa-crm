-- Sidecar for campaign targets and evidence. No edits to historic deals or automations.
create table public.sales_cycles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  starts_on date not null,
  ends_on date not null,
  plan jsonb not null check(jsonb_typeof(plan)='object'),
  created_at timestamptz not null default now(),
  unique(organization_id,id),
  unique(organization_id,starts_on),
  check(ends_on>=starts_on)
);
create table public.sales_checkpoints (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  cycle_id uuid not null,
  development_id uuid not null references public.developments(id),
  lead_id uuid not null references public.leads(id),
  unit_id uuid references public.development_units(id),
  proposal_id uuid references public.proposals(id),
  actor uuid not null references public.profiles(id),
  kind text not null check(kind in ('touch','response','qualified','objection','offer','answer','sale','lost')),
  family text not null,
  revision int not null check(revision>0),
  detail jsonb not null,
  created_at timestamptz not null default now(),
  foreign key(organization_id,cycle_id) references public.sales_cycles(organization_id,id),
  unique(cycle_id, family, revision),
  check(kind not in ('offer','sale','answer') or (unit_id is not null and proposal_id is not null))
);
create unique index sales_unique_closing on public.sales_checkpoints(cycle_id,unit_id) where kind='sale';
create unique index sales_once on public.sales_checkpoints(cycle_id,family,kind) where kind in ('sale','qualified','response','touch','lost');
create unique index sales_one_touch on public.sales_checkpoints(cycle_id,lead_id) where kind='touch';
create index sales_checkpoint_time on public.sales_checkpoints(organization_id,cycle_id,created_at);
alter table public.sales_cycles enable row level security;
alter table public.sales_checkpoints enable row level security;
revoke all on public.sales_cycles,public.sales_checkpoints from anon,authenticated,public,service_role;
grant select on public.sales_cycles to service_role;
grant select,insert on public.sales_checkpoints to service_role;
create unique index sales_unique_signal on public.sales_checkpoints(cycle_id,(detail->>'message')) where kind='objection' and detail ? 'message';
create unique index sales_unique_offer on public.sales_checkpoints(cycle_id,proposal_id,(detail->>'version')) where kind='offer';
create unique index sales_unique_contract on public.sales_checkpoints(cycle_id,lower(detail->>'contract')) where kind='sale';
