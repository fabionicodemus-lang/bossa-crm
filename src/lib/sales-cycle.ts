export type Milestone = {day:string;offers:number;sales:number};
export type Target = {id:string;name:string;marks:Milestone[]};
export type Cycle = {id:string;organization_id:string;starts_on:string;ends_on:string;
  plan:{days:string[];shifts?:string[];targets:Target[];budget:number;rate:number}};
export const kindLabels = {
  touch:'Abordagem',response:'Resposta útil',qualified:'Família qualificada',objection:'Objeção',
  offer:'Proposta do comprador',answer:'Retorno da direção',sale:'Venda confirmada',lost:'Perda'
};
export type Kind = keyof typeof kindLabels;
export type Step = {
  id:string;lead_id:string;family:string;revision:number;kind:Kind;created_at:string;
  unit_id:string|null;proposal_id:string|null;development_id:string;
  detail:{label:string;note:string;partner:boolean;reason?:string;number?:number;version?:number;
    price?:number;unit?:string;contract?:string;receipt?:string;terms?:string;valid?:string;variant?:string;message?:string;due?:string;decision?:string;owner?:string;partnerId?:string;signed?:string;paid?:string};
};
export const normalize=(s:string)=>s.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
export const local=(date:Date)=>new Date(date.getTime()-10800000).toISOString().slice(0,16);
export const dayOf=(e:Step)=>local(new Date(e.created_at)).slice(0,10);
export const reasons=['Entrada','Mensais','Reforços','Chaves','Preço','Documentação','Prazo','Planta','Outro'];
export function detectObjections(text:string){
  const patterns=[/entrada|sinal|\bato\b/,/mensai|mensal|parcela/,/reforco|balao|baloes|anuais/,/chaves/,/preco|car[oa]\b|orcamento|desconto/,/document|registr|matricula|cartorio/,/prazo|entrega|demora/,/planta|tamanho|pequeno|metragem|dormitorio|suite/];
  const clauses=normalize(text).split(/[.!?\n]/);
  return reasons.filter((_,i)=>patterns[i]&&clauses.some(s=>patterns[i].test(s)&&
    /nao (?:cabe|da|conseg|posso|aceit|quer|tem como|funciona|serve|atende)|pesad|acima|alto|muito|car[oa]\b|inviavel|fora d|falt|aguard|depende|dific|apertad|sem condic|preocup|pequeno|precis[ao] (?:de )?(?:mais|menos|reduzir|evitar)/.test(s)
    && !/nao (?:e|foi) (?:um )?(?:problema|obstaculo)/.test(s)));
}
export function eligibleTransition(events:Step[],kind:Kind,admin:boolean){
  const last=events.at(-1);
  if(last && (last.kind==='sale'||last.kind==='lost'))return false;
  if(['sale','answer'].includes(kind)&&!admin)return false;
  if(['touch','response','qualified'].includes(kind)&&events.some(e=>e.kind===kind))return false;
  if(['answer','sale'].includes(kind)&&!events.some(e=>e.kind==='offer'))return false;
  return true;
}
// Count staffed time only. Prospecting dates and closing shifts have separate calendars.
export function staffedMinutes(c:Cycle,start:string,now:Date){
  const since=Date.parse(start);
  return (c.plan.shifts??c.plan.days).reduce((minutes,d)=>{
    const open=Date.parse(d+'T08:30:00-03:00'),close=Date.parse(d+'T17:30:00-03:00');
    return minutes+Math.max(0,Math.min(now.getTime(),close)-Math.max(open,since))/60000;
  },0);
}
export const decisions=['Aceite','Contraproposta','Pendência','Recusa'];
export function validFlow(total:number,items:{kind:string;amount:number;quantity:number;startDate:string;total:number;intervalMonths?:number}[]){
  if(!Array.isArray(items)||!items.length||!Number.isFinite(total)||total<=0)return false;
  let sum=0;
  for(const x of items){
    if(!x||!Number.isSafeInteger(x.quantity)||x.quantity<1||!Number.isFinite(x.amount)||x.amount<=0||!x.kind||
      (x.quantity>1&&(!Number.isSafeInteger(x.intervalMonths)||Number(x.intervalMonths)<1))||
      !Number.isFinite(x.total)||!/^\d{4}-\d{2}-\d{2}$/.test(x.startDate)||!Number.isFinite(Date.parse(x.startDate))||new Date(x.startDate).toISOString().slice(0,10)!==x.startDate)return false;
    const cents=Math.round(x.amount*100)*x.quantity;
    if(cents!==Math.round(x.total*100)||!Number.isSafeInteger(cents))return false;
    sum+=cents;
  }
  return items.some(i=>i.kind==='entrada')&&Number.isSafeInteger(sum)&&sum===Math.round(total*100);
}
export function report(c:Cycle,t:Target,history:Step[],now:Date){
  const time=local(now),day=time.slice(0,10),clock=time.slice(11),closed=clock>='17:30';
  const days=c.plan.days.filter(d=>d<day||(d===day&&closed));
  const goal=t.marks.at(-1)!;
  const passed=t.marks.filter(m=>m.day<day||(m.day===day&&closed)).at(-1);
  const next=t.marks.find(m=>m.day>day||(m.day===day&&!closed))??goal;
  const remaining=c.plan.days.filter(d=>(d>day||(d===day&&!closed))&&d<=next.day).length;
  const events=history.filter(e=>e.development_id===t.id&&dayOf(e)>=c.starts_on&&dayOf(e)<=c.ends_on&&Date.parse(e.created_at)<=now.getTime());
  const unique=(kind:Kind)=>[...new Map(events.filter(e=>e.kind===kind).map(e=>[e.family,e])).values()];
  const firstOffers=[...new Map(events.filter(e=>e.kind==='offer').reverse().map(e=>[e.family,e])).values()];
  const offers=firstOffers.length,sold=unique('sale'),sales=sold.length;
  const pending=unique('offer').filter(o=>!events.some(r=>r.family===o.family&&r.revision>o.revision&&['answer','sale','lost'].includes(r.kind)));
  const late=pending.filter(o=>staffedMinutes(c,o.created_at,now)>=120);
  const under=!!passed&&(offers<passed.offers||sales<passed.sales);
  const gapOffers=Math.max(0,(passed?.offers??0)-offers),gapSales=Math.max(0,(passed?.sales??0)-sales);
  const pace=remaining&&sales<goal.sales?Math.ceil(Math.max(0,next.offers-offers)/remaining):0;
  const outreach=unique('touch').filter(e=>e.detail.partner);
  const sample=outreach.filter(e=>staffedMinutes(c,e.created_at,now)>=240).slice(-10);
  const byGroup=(kind:Kind)=>new Set(sample.filter(e=>events.some(r=>r.lead_id===e.lead_id&&r.kind===kind&&r.created_at>=e.created_at)).map(e=>e.lead_id)).size;
  const replies=byGroup('response'),qualified=byGroup('qualified'),groupOffers=byGroup('offer');
  const reasons48=reasons.map(reason=>({reason,count:new Set(events.filter(e=>e.kind==='objection'&&e.detail.reason===reason&&
    now.getTime()-Date.parse(e.created_at)<=48*3600000).map(e=>e.family)).size})).filter(r=>r.count).sort((a,b)=>b.count-a.count);
  const alerts:string[]=[];
  const empty=(d:string)=>!firstOffers.some(o=>dayOf(o)===d);
  if(late.length)alerts.push(late.length+' proposta(s) há 2h sem decisão. Retornar ao responsável.');
  if(sales<goal.sales){
    if(under)alerts.push('Marco atrasado. Rever as cinco negociações mais próximas da decisão.');
    if(days.length&&empty(days.at(-1)!))alerts.push(days.length>=2&&empty(days.at(-2)!)?
      'Dois dias ativos sem nova proposta. Revisar o fluxo com o financeiro.':'Último dia ativo sem proposta. Acionar cinco novos parceiros.');
    if(sample.length>=10&&replies<3)alerts.push('Menos de 3 respostas úteis em 10. Trocar a abertura ou o canal.');
    if(sample.length>=10&&replies>=3&&qualified<2)alerts.push('Rever o perfil procurado e convidar o decisor para uma conversa.');
    const stalled=unique('qualified').filter(e=>dayOf(e)===day&&!events.some(o=>o.family===e.family&&['offer','lost'].includes(o.kind))).length;
    for(const reason of reasons){
      const losses=unique('lost').filter(e=>e.detail.reason===reason&&firstOffers.some(o=>o.family===e.family));
      if(losses.length>=2)alerts.push(reason+' em '+losses.length+' ofertas perdidas. Rever o limite comercial.');
    }
    if(stalled>=2)alerts.push(stalled>=5?'Direção deve revisar as cinco qualificações sem proposta.':'Solicitar o fluxo que o comprador autoriza apresentar.');
    for(const item of reasons48)if(item.count>=3)alerts.push(item.reason+' em '+item.count+' famílias em 48h. Testar uma mudança aprovada.');
    if(!remaining&&day>=goal.day)alerts.push('Priorizar contratos e comprovantes. Conferir o saldo da meta.');
  }
  return {goal,next,gapOffers,gapSales,sales,offers,pace,remaining,contacts:Math.ceil(pace/c.plan.rate),alerts,late,pending,reasons48,
    brokerSales:sold.filter(e=>e.detail.partner).length,touches:outreach.length,replies:unique('response').length,
    qualified:unique('qualified').length,sample:sample.length,sampleReplies:replies,sampleQualified:qualified,groupOffers};
}
