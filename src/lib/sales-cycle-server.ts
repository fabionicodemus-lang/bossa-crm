import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserContext } from './types';
import { decisions, staffedMinutes, detectObjections, eligibleTransition, kindLabels, local, normalize, reasons, report, validFlow, type Cycle, type Kind, type Step } from './sales-cycle';

export class ReviewError extends Error {}
function requireValue(condition:unknown,message='Dados inválidos. Atualize a página.'):asserts condition {
  if(!condition)throw new ReviewError(message);
}
const clean=(v:unknown,max=350)=>typeof v==='string'?v.trim().slice(0,max):'';
const day=()=>local(new Date()).slice(0,10);
export async function currentCycle(db:SupabaseClient,org:string){
  const r=await db.from('sales_cycles').select('*').eq('organization_id',org).lte('starts_on',day()).order('starts_on',{ascending:false}).limit(1).maybeSingle();
  if(r.error)throw r.error;
  return r.data as Cycle|null;
}
export async function steps(db:SupabaseClient,c:Cycle){
  const rows:Step[]=[];
  for(let i=0;;i+=500){
    const r=await db.from('sales_checkpoints')
      .select('id,lead_id,revision,kind,detail,created_at,unit_id,proposal_id,development_id,family')
      .eq('organization_id',c.organization_id).eq('cycle_id',c.id).order('created_at').order('id').range(i,i+499);
    if(r.error)throw r.error;
    rows.push(...r.data as Step[]);
    if(r.data.length<500)return rows;
  }
}
async function readPages<T>(query:(start:number)=>PromiseLike<{data:T[]|null;error:unknown}>){
  const all:T[]=[];
  for(let i=0;;i+=500){
    const result=await query(i);
    if(result.error||!result.data)throw Error('Leitura incompleta');
    all.push(...result.data);
    if(result.data.length<500)return all;
  }
}
const cutoff=(now:Date)=>new Date(now.getTime()-48*3600000).toISOString();
const live=(db:SupabaseClient,org:string)=>db.from('leads')
  .select('id,name,kind,automation_paused,stage,next_action,next_action_due_at,last_inbound_at,last_outbound_at,reactivation_at,enterprise,handoff_accepted_at,owner_mode')
  .eq('organization_id',org).in('kind',['corretor','cliente']).is('archived_at',null).eq('opt_out',false);
type Contact={id:string;name:string;kind:string;automation_paused:boolean;stage:string;next_action:string|null;
  next_action_due_at:string|null;last_inbound_at:string|null;last_outbound_at:string|null;reactivation_at:string|null;
  enterprise:string|null;handoff_accepted_at:string|null;owner_mode:string|null};
type Incoming={id:string;lead_id:string;body:string|null;created_at:string;transcript:string|null;media:string|null};
async function incoming(db:SupabaseClient,org:string,now:Date){
  return readPages<Incoming>(i=>db.from('messages')
    .select('id,lead_id,body,created_at,transcript:raw_payload->>bossa_transcription,media:raw_payload->>type')
    .eq('organization_id',org).eq('direction','in').gte('created_at',cutoff(now))
    .order('created_at',{ascending:false}).order('id').range(i,i+499));
}
function excerpt(m:Incoming){
  return (m.transcript?'Áudio · '+m.transcript:m.media==='audio'?'Ouvir áudio no atendimento':m.body||'Conferir mídia').slice(0,180);
}
const openContact=(l:Contact)=>!['encerrado','fechado_ganho','fechado_perdido'].includes(l.stage);
function waiting(l:Contact,now:Date){
  return Date.parse(l.reactivation_at||'')>now.getTime()||Date.parse(l.next_action_due_at||'')>now.getTime();
}
export function unanswered(c:Cycle,contacts:Contact[],messages:Incoming[],now:Date){
  const people=new Map(contacts.map(l=>[l.id,l])),seen=new Set<string>();
  return messages.flatMap(m=>{
    const l=people.get(m.lead_id);
    if(!l||seen.has(l.id))return [];
    seen.add(l.id);
    const time=Date.parse(m.created_at);
    if(!openContact(l)||Date.parse(l.reactivation_at||'')>now.getTime()||time<Date.parse(c.starts_on+'T00:00:00-03:00')
      ||Date.parse(l.last_outbound_at||'')>=time||Date.parse(l.handoff_accepted_at||'')>=time
      ||m.media==='reaction'||/^(ok|obrigad[oa]|valeu|bom dia|boa (tarde|noite)|agrade[cç]o)[.!, ]*$/i.test((m.body||'').trim()))return [];
    const request=excerpt(m);
    if(!m.transcript&&m.media!=='audio'&&!/[?]|propost|simula|pre[cç]o|valor|dispon|entrada|condi[cç]|corretor|parcel|visita|tabela|preciso|cliente|planta|agendar|refor[cç]|[0-9]{3}/i.test(request))return [];
    const age=Math.floor(staffedMinutes(c,m.created_at,now));
    return age>=5?[{id:m.id,lead:l.id,name:l.name,request,age,product:c.plan.targets.find(t=>normalize(request).includes(normalize(t.name).split(' ')[0]))?.name||l.enterprise||'Confirmar obra',
      action:l.next_action||'Conferir o pedido no atendimento',paused:l.automation_paused||l.owner_mode==='human'}]:[];
  });
}
export async function board(db:SupabaseClient,c:Cycle){
  const org=c.organization_id,ids=c.plan.targets.map(t=>t.id),now=new Date();
  const [events,prices,contacts,messages,units,sent]=await Promise.all([
    steps(db,c),
    readPages(i=>db.from('proposals').select('id,development_id,lead_id,proposal_number,version,unit_id,proposed_price,status,valid_until,updated_at,direction:snapshot->>proposal_direction')
      .eq('organization_id',org).in('development_id',ids).order('updated_at',{ascending:false}).order('id').range(i,i+499)),
    readPages<Contact>(i=>live(db,org).order('last_inbound_at',{ascending:false,nullsFirst:false}).order('id').range(i,i+499)),
    incoming(db,org,now),
    db.from('development_units').select('id,unit_code,development_id,status').eq('organization_id',org).in('development_id',ids),
    readPages(i=>db.from('activities')
      .select('id,lead_id,doc:metadata->evidence->>proposal_id,version:metadata->dimensions->>proposal_version,at:metadata->>occurred_at,event:metadata->>event')
      .eq('organization_id',org).eq('type','nara_funil').in('metadata->>event',['proposta_enviada','proposta_apresentada'])
      .gte('metadata->>occurred_at',new Date(c.starts_on+'T00:00:00-03:00').toISOString())
      .lte('metadata->>occurred_at',new Date(c.ends_on+'T23:59:59.999-03:00').toISOString())
      .order('created_at',{ascending:false}).order('id').range(i,i+499))
  ]);
  if(units.error)throw Error('Consulta incompleta');
  const queue=contacts.filter(l=>openContact(l)&&l.kind==='corretor'&&l.last_inbound_at&&
    local(new Date(l.last_inbound_at)).slice(0,10)>=c.starts_on.slice(0,7)+'-01'&&
    (waiting(l,now)||Date.parse(l.next_action_due_at||'')<=now.getTime()))
    .map(l=>({id:l.id,name:l.name,paused:l.automation_paused,deal:l.stage==='proposta_negociacao',
      next:l.next_action||'Revisar a última conversa',wait:waiting(l,now),due:Date.parse(l.reactivation_at||'')>now.getTime()?l.reactivation_at!:l.next_action_due_at!}))
    .sort((a,b)=>Number(b.deal)-Number(a.deal)||Date.parse(a.due)-Date.parse(b.due));
  const requests=unanswered(c,contacts,messages,now);
  const leads=contacts.map(({id,name,kind,automation_paused})=>({id,name,kind,automation_paused}));
  const byId=new Map(leads.map(l=>[l.id,l]));
  const proposals=prices.flatMap(p=>{
    const lead=byId.get(p.lead_id),u=units.data.find(x=>x.id===p.unit_id);
    return lead?[{...p,lead:lead.name,unit:u?.unit_code||'',available:u?.status==='disponivel'}]:[];
  });
  const hints=messages.flatMap(m=>{
    const lead=byId.get(m.lead_id);
    if(!lead||events.some(e=>e.detail.message===m.id))return [];
    const text=String(m.transcript||m.body||''),issues=detectObjections(text);
    if(!issues.length)return [];
    const matches=c.plan.targets.filter(t=>normalize(text).includes(normalize(t.name).split(' ')[0]));
    return [{id:m.id,lead:lead.id,name:lead.name,text:text.slice(0,220),issues,time:m.created_at,
      project:matches.length===1?matches[0].id:''}];
  });
  const simulations=sent.flatMap(s=>{
    const doc=proposals.find(p=>p.id===s.doc&&p.lead_id===s.lead_id);
    return doc?[{id:s.id,project:doc.development_id,lead:doc.lead,number:doc.proposal_number,version:s.version,at:s.at,
      presented:s.event==='proposta_apresentada'}]:[];
  });
  return {cycle:c,events,proposals,leads,hints,queue,requests,simulations,at:now.toISOString()};
}
export type Board=Awaited<ReturnType<typeof board>>;
export async function register(db:SupabaseClient,c:Cycle,ctx:UserContext,b:Record<string,unknown>){
  const org=ctx.organization.id,kind=clean(b.kind) as Kind;
  requireValue(['admin','comercial'].includes(ctx.role),'Sem permissão.');
  requireValue(org===c.organization_id&&c.starts_on<=day()&&day()<=c.ends_on,'Campanha fora do período.');
  requireValue(b.cycle===c.id&&Object.hasOwn(kindLabels,kind)&&c.plan.targets.some(t=>t.id===b.project));
  const label=clean(b.label,90),family=normalize(label),note=clean(b.note),id=clean(b.lead,36);
  requireValue(family.length>=3&&note.length>=5,'Identifique a negociação e inclua a evidência ou próximo passo.');
  const [lead,list]=await Promise.all([
    db.from('leads').select('id,kind,archived_at,opt_out').eq('organization_id',org).eq('id',id).maybeSingle(),
    db.from('sales_checkpoints').select('*').eq('organization_id',org).eq('cycle_id',c.id).eq('family',family).order('revision')]);
  if(lead.error||list.error)throw Error('Não foi possível verificar a negociação');
  const prior=list.data as Step[],prev=prior.at(-1);
  requireValue(lead.data&&!lead.data.archived_at&&['corretor','cliente'].includes(lead.data.kind),'Confira o cadastro ativo.');
  requireValue(!lead.data.opt_out||['lost','sale'].includes(kind),'Contato com recusa registrada.');
  requireValue((prev?.revision??0)===b.revision,'Outra pessoa já atualizou este caso. Recarregue para conferir.');
  requireValue(!prev||(prev.lead_id===id&&prev.development_id===b.project),'Código já vinculado a outra origem ou obra. Confira a família.');
  requireValue(eligibleTransition(prior,kind,ctx.role==='admin'),'Ação já registrada, encerrada ou sem permissão.');
  const detail:Step['detail']={label,note,partner:prev?.detail.partner??(lead.data.kind==='corretor'),variant:clean(b.variant,50)};
  detail.owner=ctx.fullName;
  detail.partnerId=prev?.detail.partnerId||(lead.data.kind==='corretor'?id:clean(b.partnerId,36));
  if(!prev&&detail.partnerId&&detail.partnerId!==id){
    const broker=await db.from('leads').select('id').eq('organization_id',org).eq('kind','corretor').eq('id',detail.partnerId).maybeSingle();
    requireValue(broker.data,'Confira o parceiro de origem.');
    detail.partner=true;
  }
  if(kind==='qualified')requireValue(b.qualified===true,'Confirme os critérios de qualificação.');
  if(b.due||kind==='answer'||kind==='qualified'){
    const due=clean(b.due,16);
    requireValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(due)&&Date.parse(due+':00-03:00')>Date.now(),'Agende o próximo passo em horário de Brasília.');
    detail.due=due+':00-03:00';
  }
  if(kind==='answer'){
    detail.decision=clean(b.decision);
    requireValue(decisions.includes(detail.decision),'Indique a decisão.');
  }
  if(kind==='objection'||kind==='lost'){
    detail.reason=clean(b.reason,40);
    requireValue(reasons.includes(detail.reason),'Informe o impedimento.');
    if(kind==='objection'&&b.message){
      const m=await db.from('messages').select('id').eq('organization_id',org).eq('lead_id',id)
        .eq('direction','in').eq('id',clean(b.message,36)).maybeSingle();
      requireValue(m.data,'Mensagem não vinculada a este contato.');
      detail.message=m.data.id;
    }
  }
  let unit:string|null=null,proposal:string|null=null;
  if(['offer','answer','sale'].includes(kind)){
    const {data:p,error}=await db.from('proposals')
      .select('id,unit_id,proposed_price,proposal_number,version,valid_until,status,updated_at,snapshot')
      .eq('organization_id',org).eq('development_id',b.project).eq('lead_id',id).eq('id',clean(b.proposal,36)).maybeSingle();
    requireValue(!error&&p?.unit_id&&p.updated_at===b.updated,'Proposta sem unidade ou alterada. Reabra a versão atual.');
    const {data:u}=await db.from('development_units').select('id,unit_code,status').eq('organization_id',org)
      .eq('development_id',b.project).eq('id',p.unit_id).maybeSingle();
    requireValue(u,'Unidade não localizada.');
    requireValue(p.snapshot?.origin!=='corretor'||detail.partner,'Confira a origem. A proposta tem corretor vinculado.');
    requireValue(b.confirmed===true,'Confirme a evidência para registrar.');
    const offer=prior.filter(e=>e.kind==='offer').at(-1);
    if(kind==='offer'){
      const existing=await db.from('sales_checkpoints').select('family').eq('cycle_id',c.id).eq('organization_id',org)
        .eq('proposal_id',p.id).neq('family',family).limit(1);
      requireValue(!existing.error&&!existing.data?.length,'Documento vinculado a outra negociação. Use o mesmo código.');
      requireValue(u.status==='disponivel','Confira a disponibilidade da unidade.');
      requireValue(p.valid_until&&p.valid_until>=day()&&!['recusada','cancelada','expirada'].includes(p.status),'Atualize a validade e o status da proposta.');
      requireValue(validFlow(Number(p.proposed_price),p.snapshot?.schedule_items),'Confira o cronograma de pagamentos, as datas e a soma em centavos na proposta.');
      requireValue(!offer||offer.proposal_id!==p.id||offer.detail.version!==p.version,'Esta versão já foi registrada.');
      detail.terms=JSON.stringify(p.snapshot.schedule_items);
    }else{
      requireValue(offer&&offer.proposal_id===p.id&&offer.unit_id===u.id&&offer.detail.version===p.version&&
        offer.detail.valid===p.valid_until&&offer.detail.price===Number(p.proposed_price)&&offer.detail.terms===JSON.stringify(p.snapshot?.schedule_items),
        'Condição diferente da última oferta. Confira a versão e registre a revisão autorizada.');
      if(kind==='sale'){
        requireValue(!['cancelada','recusada','expirada'].includes(p.status),'Proposta encerrada.');
        detail.signed=clean(b.signed,10);detail.paid=clean(b.paid,10);
        for(const date of [detail.signed,detail.paid]){
          requireValue(/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(Date.parse(date))&&
            new Date(date).toISOString().slice(0,10)===date&&date>=c.starts_on&&date<=day(),
            'Assinatura e compensação devem estar dentro da campanha e até hoje.');
        }
        detail.contract=clean(b.contract,100);detail.receipt=clean(b.receipt,100);
        requireValue(detail.contract.length>3&&detail.receipt.length>3&&detail.receipt!==detail.contract,
          'Informe as referências do contrato assinado e do comprovante de entrada.');
      }
    }
    unit=u.id;proposal=p.id;
    Object.assign(detail,{price:Number(p.proposed_price),number:p.proposal_number,version:p.version,unit:u.unit_code,valid:p.valid_until});
  }
  const {error}=await db.from('sales_checkpoints').insert({organization_id:org,cycle_id:c.id,development_id:b.project,lead_id:id,
    actor:ctx.userId,kind,family,revision:prior.length+1,detail,unit_id:unit,proposal_id:proposal});
  if(error?.code==='23505')throw new ReviewError('Registro duplicado ou alteração simultânea. Atualize e confira o histórico.');
  if(error)throw error;
}
export async function notifySales(db:SupabaseClient,c:Cycle,now:Date){
  const today=local(now).slice(0,10),clock=local(now).slice(11);
  if(today<c.starts_on||today>c.ends_on)return;
  const org=c.organization_id;
  const [history,messages,people,settings]=await Promise.all([steps(db,c),incoming(db,org,now),
    readPages<Contact>(i=>live(db,org).gte('last_inbound_at',cutoff(now)).order('id').range(i,i+499)),db.from('client_handoff_settings')
    .select('primary_owner_user_id,manager_user_id').eq('organization_id',org).maybeSingle()]);
  if(settings.error||!settings.data)throw Error('Verificar responsáveis comerciais');
  const recipients=[...new Set([settings.data.primary_owner_user_id,settings.data.manager_user_id].filter(Boolean))];
  const {data:members,error}=await db.from('memberships').select('user_id').eq('organization_id',org).in('user_id',recipients).in('role',['admin','comercial']);
  if(error||!members?.length)throw Error('Responsáveis não encontrados');
  const rows=[];
  for(const r of unanswered(c,people,messages,now).filter(r=>r.age>=15)){
    for(const m of members){
      const id=createHash('sha256').update([org,c.id,'request',r.id,m.user_id].join('/')).digest('hex').slice(0,32);
      rows.push({id,organization_id:org,user_id:m.user_id,source:'sales_cycle',kind:'task',
        title:r.product+' · conferir pedido sem retorno',body:r.request+' · '+r.action.slice(0,100),lead_id:r.lead,metadata:{action:'sales_review'}});
    }
  }
  for(const target of c.plan.targets){
    const r=report(c,target,history,now);
    const notices=r.pending.map(e=>({key:'offer/'+e.id,lead:e.lead_id as string|null,body:'Proposta recebida · unidade '+e.detail.unit+' · conferir em até 2h.'}));
    for(const e of r.late)notices.push({key:'late/'+e.id,lead:e.lead_id,body:'Proposta há mais de 2h sem decisão · unidade '+e.detail.unit+'.'});
    const window=clock>='17:30'?'17h30':clock>='12:00'?'12h':'';
    if(window&&(c.plan.shifts??c.plan.days).includes(today)&&r.alerts.length)notices.push({key:today+window,lead:null,
      body:r.alerts.slice(0,3).join(' ')});
    const latest=new Map(history.filter(e=>e.development_id===target.id).map(e=>[e.family,e]));
    for(const e of latest.values())if(!['sale','lost'].includes(e.kind)&&e.detail.due&&Date.parse(e.detail.due)<=now.getTime()){
      notices.push({key:'due/'+e.id,lead:e.lead_id,body:'Retorno programado em aberto · '+e.detail.label+'. Conferir histórico antes de contatar.'});
    }
    for(const n of notices)for(const m of members){
      const hash=createHash('sha256').update([org,c.id,target.id,n.key,m.user_id].join('/')).digest('hex').slice(0,32);
      rows.push({id:hash,organization_id:org,user_id:m.user_id,source:'sales_cycle',kind:'task',
        title:target.name+' · acompanhamento',body:n.body,lead_id:n.lead,metadata:{action:'sales_review'}});
    }
  }
  if(rows.length){
    const result=await db.from('user_notifications').upsert(rows,{onConflict:'id',ignoreDuplicates:true});
    if(result.error)throw result.error;
  }
}
