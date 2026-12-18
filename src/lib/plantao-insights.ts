export type Profile='Investidor'|'Família'|'A confirmar';
export type Fact={id:string;lead_id:string;event_type:string;occurred_on:string;client_name:string|null;development_name:string|null;unit_code:string|null;quantity:number;proposal_id:string|null;summary:string};
export type Deal={id:string;lead_id:string;status:string;created_at:string;proposal_number:number;workflow:string;outcome:string;reason:string;client:string;project:string;unit:string;direction:string;closed:string};
export type Mark={lead_id:string;metadata:{key:string;field:string;value:string};created_at:string};
export type Touch={id:string;lead_id:string;created_at:string;simulation:string|null;sender_kind:string};
export type Partner={id:string;name:string;opt_out:boolean;stage:string};
export type Input={facts:Fact[];deals:Deal[];marks:Mark[];touches:Touch[];partners:Partner[]};
export const options={
  profile:['Investidor','Família','A confirmar'],
  attribution:['Originada','Assistida','Sem atribuição'],
  recovery:['Recuperada','Sem confirmação']
};
export function norm(s:string|null){
  return (s||'').normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
}
export function profile(text:string):Profile{
  const s=norm(text);
  if(/\b(nao|sem|nem)\b.{0,38}\b(invest\w*|familia|morar|filhos|aluguel)\b/.test(s))return 'A confirmar';
  const investor=/\b(investidor\w*|investir|investimento|renda de aluguel|rentabilidade|locacao por temporada|airbnb)\b/.test(s);
  const family=/\b(familia\w*|filhos|criancas|para morar|pra morar|moradia)\b/.test(s);
  return investor===family?'A confirmar':investor?'Investidor':'Família';
}
export function day(iso:string){
  if(!iso||iso.length===10)return iso||'';
  const t=Date.parse(iso);
  return Number.isFinite(t)?new Date(t-10800000).toISOString().slice(0,10):'';
}
export function caseKey(f:Fact){
  return f.proposal_id?'p:'+f.proposal_id:'e:'+f.id;
}
const validName=(s:string)=>s.length>=3&&!/^(cliente|nao|sem|comprador|interessado|investidor|familia|desconhecid|a definir|anonimo|indefinido|pendente)\b/.test(s)&&!/\d/.test(s);

// Pass only a closed vocabulary into the model, never the stored case text.
export function guidance(request:string,facts:Fact[],marks:Mark[],deals:Deal[]=[]){
  const s=' '+norm(request)+' ';
  const current=profile(request);
  const other=/\b(outro|outra|novo cliente|nova cliente|mudando|diferente|dois clientes|duas clientes|nao)\b/.test(s);
  const candidates=[...facts.map(f=>({name:norm(f.client_name),key:caseKey(f),hint:profile(f.summary)})),
    ...deals.map(d=>({name:norm(d.client),key:'p:'+d.id,hint:profile('')}))];
  const matched=candidates.filter(c=>validName(c.name)&&s.includes(' '+c.name+' '));
  const keys=new Set(matched.map(m=>m.key));
  let selected=current;
  const sameCaseNames=new Set(candidates.filter(c=>keys.has(c.key)&&validName(c.name)).map(c=>c.name));
  if(!other && keys.size===1 && sameCaseNames.size===1 && current==='A confirmar' && !/\b(invest\w*|familia\w*|morar|filhos|aluguel)\b/.test(s)){
    const explicit=marks.find(m=>m.metadata?.key===matched[0].key&&m.metadata.field==='profile');
    const hints=new Set(matched.map(c=>c.hint).filter(p=>p!=='A confirmar'));
    const hint=explicit?.metadata.value??(hints.size===1?[...hints][0]:'');
    if(hint==='Investidor'||hint==='Família')selected=hint;
  }
  if(keys.size>1||/\b(dois clientes|duas clientes)\b/.test(s))selected='A confirmar';
  const rule='Separe os compradores do parceiro. Nunca transporte valores, nomes, descontos ou compromissos entre negociações. A mensagem atual prevalece. ';
  if(selected==='Investidor')return rule+'Priorize argumentos de investimento com liquidez, locação e diferenciais comprovados. Não prometa ganhos ou valorização.';
  if(selected==='Família')return rule+'Priorize uso familiar, planta, conforto, deslocamentos e lazer conforme fatos confirmados.';
  return rule+'Perfil incerto. Se necessário, confirme qual comprador e o objetivo antes de personalizar. Atenda primeiro ao pedido objetivo.';
}
export function buildReport(input:Input,from:string,to:string){
  const {partners,facts,deals,touches,marks}=input;
  const byId=new Map(partners.map(p=>[p.id,p]));
  const within=(d:string)=>d>=from&&d<=to;
  const period=touches.filter(t=>byId.has(t.lead_id)&&within(day(t.created_at)));
  const served=new Set(period.filter(t=>t.sender_kind==='ia').map(t=>t.lead_id));
  const simulations=new Set(period.filter(t=>t.simulation).map(t=>t.simulation));
  const rows=new Map<string,{key:string;partner:Partner;events:Fact[];deal?:Deal}>();
  function put(lead:string,key:string,f?:Fact,d?:Deal){
    const partner=byId.get(lead);if(!partner)return;
    const id=lead+'/'+key;
    const row=rows.get(id)||{key,partner,events:[] as Fact[],deal:d};
    if(f)row.events.push(f);
    rows.set(id,row);
  }
  for(const d of deals)put(d.lead_id,'p:'+d.id,undefined,d);
  for(const f of facts)put(f.lead_id,caseKey(f),f);
  const losses:Record<string,number>=Object.create(null);
  const cases=[...rows.values()].map(({partner,key,events,deal:d})=>{
    events.sort((a,b)=>b.occurred_on.localeCompare(a.occurred_on));
    const tags=marks.filter(m=>m.lead_id===partner.id&&m.metadata?.key===key);
    const mark=(field:string)=>tags.find(m=>m.metadata.field===field);
    const pick=(field:string)=>mark(field)?.metadata.value;
    const wf=d?.workflow||d?.status;
    const sale=events.find(f=>f.event_type==='sale');
    const won=!!sale||wf==='convertida'||d?.outcome==='won';
    const lost=!won&&(wf==='recusada'||wf==='expirada'||d?.outcome==='lost');
    const outcomeDate=day(d?.closed||'')||sale?.occurred_on||'';
    const proposalDate=day(d?.created_at||'')||events.find(f=>f.event_type==='proposal')?.occurred_on||'';
    const proposed=!!(d&&wf!=='rascunho')||events.some(e=>e.event_type==='proposal');
    const received=d?.direction==='received_by_bossa';
    const visit=events.some(e=>e.event_type==='visit_with_client');
    const last=[events[0]?.occurred_on,proposalDate,outcomeDate].filter(Boolean).sort().at(-1)||'';
    const stale=last<=day(new Date(Date.parse(to+'T12:00:00Z')-7*86400000).toISOString());
    const blocked=partner.opt_out||['encerrado','fechado_ganho'].includes(partner.stage);
    const priority=won?'Venda':lost?'Perdida':blocked?'Sem contato':stale?'Revisar':received||visit||wf==='negociacao'?'Alta':proposed||events.some(e=>e.event_type==='interested_client')?'Média':'Baixa';
    const reason=d?.reason?.trim()||'Sem motivo registrado';
    const recovery=mark('recovery');
    const recovered=recovery?.metadata.value==='Recuperada'&&within(day(recovery.created_at));
    const names=[...new Set([d?.client,...events.map(e=>e.client_name)].filter((s):s is string=>!!s&&validName(norm(s))))];
    const client=names.length===1?names[0]:names.length?'Conferir vínculo':'Sem identificação';
    const hint=profile(events.map(e=>e.summary).join(' '));
    const attribution=pick('attribution')||'Sem atribuição';
    const next=won?'Conferir pós-venda':lost?reason:blocked?'Respeitar encerramento':stale?'Verificar andamento antes de retomar':received?'Conferir resposta à proposta':visit?'Colher retorno da visita':proposed?'Conferir condições e retorno':'Confirmar objetivo do comprador';
    return {key,broker:partner.name,id:partner.id,client,profile:pick('profile')||hint,manual:!!pick('profile'),priority,next,last,won,lost,reason,
      ref:d?'#'+d.proposal_number:'Evento '+key.slice(2,9),project:d?.project||events[0]?.development_name||'',unit:d?.unit||events[0]?.unit_code||'',
      direction:received?'Recebida':d?.direction==='sent_by_bossa'?'Enviada':'Direção indefinida',attribution,recovered,
      proposed,cohort:proposed&&within(proposalDate),sale:won&&within(outcomeDate),loss:lost&&within(outcomeDate),
      active:within(proposalDate)||within(outcomeDate)||recovered||events.some(e=>within(e.occurred_on)),
      history:events.map(e=>({date:e.occurred_on,type:e.event_type,client:e.client_name,unit:e.unit_code,project:e.development_name})),outcomeDate,proposalDate};
  }).filter(c=>c.active);
  const proposals=cases.filter(c=>c.cohort);
  const sales=cases.filter(c=>c.sale);
  for(const c of cases)if(c.loss)losses[c.reason]=(losses[c.reason]||0)+1;
  const count=(type:string)=>facts.filter(f=>byId.has(f.lead_id)&&f.event_type===type&&within(f.occurred_on)).reduce((a,f)=>a+(f.quantity||1),0);
  const totals={served:served.size,clients:count('interested_client'),simulations:simulations.size,proposals:proposals.length,
    received:proposals.filter(c=>c.direction==='Recebida').length,sent:proposals.filter(c=>c.direction==='Enviada').length,
    visits:count('visit_with_client'),solo:count('visit_without_client'),recovered:cases.filter(c=>c.recovered).length,
    sales:sales.length,origin:sales.filter(c=>c.attribution==='Originada').length,assisted:sales.filter(c=>c.attribution==='Assistida').length,
    lost:cases.filter(c=>c.loss).length,converted:proposals.filter(c=>c.sale).length};
  return {cases,totals,losses,attended:partners.filter(p=>served.has(p.id)).map(p=>({id:p.id,name:p.name}))};
}
