import {createHash,createHmac,randomUUID} from 'node:crypto';
import type {SupabaseClient} from '@supabase/supabase-js';
import {type Unit,type Terms,simulate,isSpecial,money} from './broker-simulation';

type State = 'review'|'ready'|'declined'|'sending'|'sent';
type Quote = {id:string;org:string;lead:string;unit:Unit;terms:Terms;state:State;by:string;created:string;decision?:string;approvedBy?:string};
const kind = 'plantao_simulacao';
const active = ['pending','overdue'];
export async function inventory(db:SupabaseClient,org:string):Promise<Unit[]> {
  const [units,projects]=await Promise.all([
    db.from('development_units').select('id,development_id,unit_code,list_price,entry_amount,installment_count,reinforcement_count,reinforcement_amount,keys_amount,payment_plan,updated_at').eq('organization_id',org).eq('status','disponivel').gt('list_price',0).order('unit_code'),
    db.from('developments').select('id,name,default_payment_plan').eq('organization_id',org).eq('active',true)
  ]);
  if(units.error||projects.error) throw Error('Estoque indisponível.');
  const cents=(n:number)=>Math.round(Number(n||0)*100);
  return (units.data||[]).flatMap(u=>{
    const d=projects.data?.find(p=>p.id===u.development_id);
    if(!d)return [];
    const tableVersion=createHash('sha256').update(JSON.stringify([d.default_payment_plan,u.payment_plan])).digest('hex');
    return [{id:u.id,tableVersion,label:d.name+' · '+u.unit_code,updated_at:u.updated_at,terms:{
      price:cents(u.list_price),entry:cents(u.entry_amount),months:Number(u.installment_count||0),
      extras:Number(u.reinforcement_count||0),extra:u.reinforcement_count?cents(u.reinforcement_amount):0,keys:cents(u.keys_amount)
    }}];
  });
}

// A equipe pode editar tarefas pelo CRM. Uma edição direta não pode fabricar aprovação.
function signature(payload:string){
  if(!process.env.CRON_SECRET)throw Error('Assinatura de aprovação indisponível.');
  return createHmac('sha256',process.env.CRON_SECRET).update('plantao-simulation-v1/'+payload).digest('hex');
}
function seal(q:Quote){
  const payload=JSON.stringify(q);
  return {payload,signature:signature(payload),state:q.state};
}
function verify(row:{id:string;metadata:Record<string,string>},org:string,lead:string){
  const {payload,signature:mac}=row.metadata||{};
  if(!payload||signature(payload)!==mac)throw Error('Registro inválido.');
  const q=JSON.parse(payload) as Quote;
  if(q.org!==org||q.lead!==lead||q.id!==row.id)throw Error('Contato inválido.');
  return q;
}
export function content(q:Quote){
  return ['Simulação · '+q.unit.label,simulate(q.terms).description,
    'Valores sujeitos à disponibilidade e às condições de correção da Bossa. Esta simulação não reserva a unidade.'].join('\n');
}
export function present(q:Quote){
  return {id:q.id,state:q.state,text:content(q),special:isSpecial(q.terms,q.unit),table:money(q.unit.terms.price),approved:q.approvedBy!=null,created:q.created};
}
export async function listQuotes(db:SupabaseClient,org:string,lead:string){
  const {data,error}=await db.from('lead_tasks').select('id,metadata,status').eq('organization_id',org).eq('lead_id',lead)
    .eq('type',kind).order('created_at',{ascending:false}).limit(30);
  if(error)throw Error('Não foi possível consultar simulações.');
  return (data||[]).flatMap(row=>{
    try{
      const q=verify(row,org,lead);
      if(['review','ready'].includes(q.state)&&!active.includes(row.status))return [];
      return [present(q)];
    }catch{return []}
  });
}
export async function createQuote(db:SupabaseClient,org:string,lead:string,unit:Unit,t:Terms,by:string){
  simulate(t);
  const terms:Terms={price:t.price,entry:t.entry,keys:t.keys,months:t.months,extra:t.extra,extras:t.extras};
  const special=isSpecial(terms,unit);
  const q:Quote={id:randomUUID(),org,lead,unit,terms,state:special?'review':'ready',by,created:new Date().toISOString()};
  const {error}=await db.from('lead_tasks').insert({
    id:q.id,organization_id:org,lead_id:lead,type:kind,assigned_mode:special?'manager':'human',assigned_to:special?null:by,
    title:(special?'Analisar condição especial · ':'Conferir simulação · ')+unit.label,description:content(q),
    created_by_kind:'human',created_by:by,status:'pending',priority:special?'high':'normal',metadata:seal(q),dedupe_key:'simulation:'+q.id,
    due_at:new Date(Date.now()+3600000).toISOString()
  });
  if(error)throw Error('Falha ao registrar simulação.');
}
export async function change(db:SupabaseClient,org:string,lead:string,id:string,action:'approve'|'decline'|'send',actor:string,manager:boolean){
  const {data}=await db.from('lead_tasks').select('id,metadata').eq('organization_id',org).eq('lead_id',lead).eq('id',id)
    .eq('type',kind).in('status',active).maybeSingle();
  if(!data)throw Error('Simulação encerrada ou inexistente.');
  const q=verify(data,org,lead);
  const sending=action==='send';
  if(sending ? q.state!=='ready' : (!manager||q.state!=='review'))throw Error('Ação sem autorização ou já realizada.');
  if(action!=='decline'){
    const u=(await inventory(db,org)).find(u=>u.id===q.unit.id);
    if(!u||u.updated_at!==q.unit.updated_at||u.tableVersion!==q.unit.tableVersion||u.label!==q.unit.label||isSpecial(q.unit.terms,u))throw Error('Estoque ou tabela alterados. Refaça a simulação.');
  }
  const next:Quote=sending?{...q,state:'sending'}:{...q,state:action==='approve'?'ready':'declined',decision:new Date().toISOString(),approvedBy:action==='approve'?actor:undefined};
  const {data:changed,error}=await db.from('lead_tasks').update({
    metadata:seal(next),assigned_mode:'human',assigned_to:q.by,
    title:(sending?'Conferir envio':action==='approve'?'Condição aprovada':'Condição recusada')+' · '+q.unit.label,
    ...(action==='decline'?{status:'cancelled',completed_at:next.decision}:{})
  }).eq('organization_id',org).eq('lead_id',lead).eq('id',id).eq('metadata->>signature',data.metadata.signature).in('status',active).select('id').maybeSingle();
  if(error||!changed)throw Error('Simulação já processada. Atualize o histórico.');
  if(!sending)await db.from('activities').insert({organization_id:org,lead_id:lead,user_id:actor,type:kind,title:action==='approve'?'Gestor aprovou condição':'Gestor recusou condição',description:content(q),metadata:{simulation_id:id}});
  return next;
}
export async function finishQuote(db:SupabaseClient,q:Quote,actor:string,now:string){
  const {error}=await db.from('lead_tasks').update({status:'completed',completed_at:now,metadata:seal({...q,state:'sent'}),title:'Simulação enviada · '+q.unit.label})
    .eq('organization_id',q.org).eq('lead_id',q.lead).eq('id',q.id);
  if(error)console.error('[plantao simulation]',error.message);
  const {error:err}=await db.from('lead_tasks').insert({organization_id:q.org,lead_id:q.lead,assigned_mode:'human',assigned_to:actor,
    type:'followup',title:'Confirmar retorno · '+q.unit.label,description:'Confira a última conversa antes de retomar a condição enviada.',
    priority:'normal',status:'pending',created_by_kind:'system',dedupe_key:'simulation-return:'+q.id,
    due_at:new Date(Date.parse(now)+86400000).toISOString(),metadata:{simulation_id:q.id,sent_at:now}});
  if(err)console.error('[plantao simulation followup]',err.message);
}
