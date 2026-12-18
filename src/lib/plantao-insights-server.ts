import type {SupabaseClient} from '@supabase/supabase-js';
import {guidance,day,buildReport,type Deal,type Fact,type Mark,type Touch,type Partner} from './plantao-insights';

const eventCols='id,lead_id,event_type,occurred_on,client_name,development_name,unit_code,quantity,proposal_id,summary';
const dealCols='id,lead_id,status,created_at,proposal_number,workflow:snapshot->>workflow_status,outcome:snapshot->>outcome,reason:snapshot->>outcome_reason,client:snapshot->>client_name,project:snapshot->>development_name,unit:snapshot->>unit_code,direction:snapshot->>proposal_direction,closed:snapshot->>outcome_at,wonAt:snapshot->>closed_won_at,proposalDate:snapshot->>proposal_date';
const tag='plantao_insight_v1';
async function pages<T>(fn:(a:number,b:number)=>PromiseLike<{data:unknown[]|null;error:unknown}>){
  const rows:T[]=[];
  for(let start=0;;start+=500){
    const r=await fn(start,start+499);
    if(r.error||!r.data)throw Error('Consulta incompleta.');
    rows.push(...r.data as T[]);
    if(r.data.length<500)return rows;
  }
}
async function records(db:SupabaseClient,org:string,lead?:string){
  const [facts,deals,marks]=await Promise.all([
    pages<Fact>((a,b)=>{
      let q=db.from('broker_business_events').select(eventCols).eq('organization_id',org).eq('status','confirmed');
      if(lead)q=q.eq('lead_id',lead);
      return q.order('id').range(a,b);
    }),
    pages<Deal & {wonAt:string;proposalDate:string}>((a,b)=>{
      let q=db.from('proposals').select(dealCols).eq('organization_id',org);
      if(lead)q=q.eq('lead_id',lead);
      return q.order('id').range(a,b);
    }),
    pages<Mark>((a,b)=>{
      let q=db.from('activities').select('lead_id,metadata,created_at').eq('organization_id',org).eq('type',tag);
      if(lead)q=q.eq('lead_id',lead);
      return q.order('created_at',{ascending:false}).order('id').range(a,b);
    }),
  ]);
  return {facts,deals:deals.map(d=>({...d,closed:d.closed||d.wonAt,created_at:d.proposalDate||d.created_at})),marks};
}
export async function brokerHint(db:SupabaseClient,org:string,lead:string,request:string){
  try{
    const {facts,deals,marks}=await records(db,org,lead);
    return guidance(request,facts,marks,deals);
  }catch{return guidance(request,[],[])}
}
export async function report(db:SupabaseClient,org:string,days:number,lead?:string){
  const now=Date.now(),from=day(new Date(now-(days-1)*86400000).toISOString()),to=day(new Date(now).toISOString());
  const channels=await db.from('whatsapp_channels').select('id').eq('organization_id',org).eq('role','corretor');
  if(channels.error)throw Error('Canais indisponíveis.');
  const ids=(channels.data||[]).map(c=>c.id);
  const [data,touches]=await Promise.all([
    records(db,org,lead),
    ids.length?pages<Touch>((a,b)=>{
      let q=db.from('whatsapp_messages').select('id,lead_id,created_at,sender_kind,simulation:payload->>simulation_id')
        .eq('organization_id',org).in('channel_id',ids).eq('direction','out').in('status',['sent','delivered','read'])
        .not('wamid','is',null).neq('type','template').is('payload->>routing_reason',null).is('payload->>notification_kind',null)
        .is('payload->>broadcast_id',null).is('payload->>campaign_id',null).is('payload->>test',null)
        .or('sender_kind.eq.ia,payload->>simulation_id.not.is.null').gte('created_at',from+'T00:00:00-03:00');
      if(lead)q=q.eq('lead_id',lead);
      return q.order('id').range(a,b);
    }):Promise.resolve([] as Touch[])
  ]);
  const leads=[...new Set([...data.deals,...data.facts,...touches].map(x=>x.lead_id).filter(Boolean))];
  const partners:Partner[]=[];
  for(let i=0;i<leads.length;i+=100){
    const r=await db.from('leads').select('id,name,opt_out,stage').eq('organization_id',org).eq('kind','corretor').in('id',leads.slice(i,i+100));
    if(r.error)throw Error('Falha ao carregar parceiros.');
    partners.push(...(r.data||[]).filter(p=>!/(^|\s)(teste|test|sandbox)(\s|$)/i.test(p.name||'')));
  }
  return {...buildReport({...data,touches,partners},from,to),from,to};
}
