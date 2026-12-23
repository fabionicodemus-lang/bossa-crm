// Only use an ephemeral local cluster. Never read connection settings from the CRM.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
if (process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux') {
  const bin=execFileSync('pg_config',['--bindir'],{encoding:'utf8'}).trim();
  const scratch=mkdtempSync(join(tmpdir(),'crm-schema-'));
  const data=join(scratch,'pg');
  const invoke=(name,args,input='')=>execFileSync(join(bin,name),args,{
    input,encoding:'utf8',timeout:30000,env:{PATH:process.env.PATH,LC_ALL:'C',HOME:scratch}
  });
  const migration=readFileSync(new URL('../supabase/migrations/20261223093000_sales_monitor.sql',import.meta.url),'utf8');
  let running=false;
  try{
    invoke('initdb',['-D',data,'-U','fixture','--no-sync','--encoding=UTF8','-A','trust']);
    invoke('pg_ctl',['-D',data,'-l',join(scratch,'log'),'-w','-o',"-k "+scratch+" -c listen_addresses=''","start"]);
    running=true;
    invoke('psql',['-X','-v','ON_ERROR_STOP=1','-h',scratch,'-U','fixture','-d','postgres'],`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table public.organizations(id uuid primary key);
      create table public.developments(id uuid primary key);
      create table public.development_units(id uuid primary key);
      create table public.profiles(id uuid primary key);
      create table public.leads(id uuid primary key);
      create table public.proposals(id uuid primary key);
      alter default privileges grant all on tables to anon,authenticated,service_role;
      ${migration}
      do $$
      declare
        k uuid:=gen_random_uuid();
        c uuid:=gen_random_uuid();
      begin
        if has_table_privilege('anon','sales_cycles','SELECT')
          or has_table_privilege('authenticated','sales_checkpoints','INSERT')
          or has_table_privilege('service_role','sales_checkpoints','UPDATE')
          or not has_table_privilege('service_role','sales_checkpoints','INSERT')
          or (select count(*) from pg_class where relname in ('sales_cycles','sales_checkpoints') and relrowsecurity)<>2
          then raise exception 'privileges'; end if;
        insert into public.organizations values(k);
        insert into public.developments values(k);
        insert into public.development_units values(k);
        insert into public.profiles values(k);
        insert into public.leads values(k);
        insert into public.proposals values(k);
        insert into sales_cycles(id,organization_id,starts_on,ends_on,plan) values(c,k,current_date,current_date,'{}');
        insert into sales_checkpoints(organization_id,cycle_id,development_id,lead_id,unit_id,proposal_id,actor,kind,family,revision,detail)
          values(k,c,k,k,k,k,k,'offer','A',1,'{"version":1}'),(k,c,k,k,k,k,k,'offer','A',2,'{"version":2}'),
            (k,c,k,k,k,k,k,'sale','A',3,'{"contract":"test","receipt":"entry"}');
        begin
          insert into sales_checkpoints(organization_id,cycle_id,development_id,lead_id,unit_id,proposal_id,actor,kind,family,revision,detail)
            values(k,c,k,k,k,k,k,'offer','B',1,'{"version":2}');
          raise exception 'duplicate offer accepted';
        exception when unique_violation then null; end;
        begin
          insert into sales_checkpoints(organization_id,cycle_id,development_id,lead_id,unit_id,proposal_id,actor,kind,family,revision,detail)
            values(k,c,k,k,k,k,k,'sale','B',1,'{"contract":"other","receipt":"other-entry"}');
          raise exception 'duplicate closing accepted';
        exception when unique_violation then null; end;
      end $$;
    `);
    console.log('Migração validada em PostgreSQL isolado, incluindo permissões e unicidade.');
  }finally{
    if(running)invoke('pg_ctl',['-D',data,'-m','immediate','-w','stop']);
    rmSync(scratch,{recursive:true,force:true});
  }
}
