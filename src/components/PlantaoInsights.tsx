"use client";
import {useEffect,useState,useRef} from 'react';
import {type buildReport,norm,options} from '@/lib/plantao-insights';
import {useCrmUI} from './CrmUI';

type Report=ReturnType<typeof buildReport>&{from:string;to:string;manager:boolean};
type Row=Report['cases'][number];
const stages=['Alta','Média','Baixa','Revisar','Venda','Perdida','Sem contato'];
const events:Record<string,string>={visit_with_client:'Visita com cliente',visit_without_client:'Visita do corretor',sale:'Venda',interested_client:'Cliente interessado',proposal:'Proposta'};
const date=(s:string)=>s?.split('-').reverse().join('/')||'Sem data';
const flex={display:'flex',gap:10,alignItems:'center',flexWrap:'wrap' as const};
export function PlantaoInsights(){
  const ui=useCrmUI();
  const [report,setReport]=useState<Report>(),[period,setPeriod]=useState(30),[busy,setBusy]=useState(true);
  const [error,setError]=useState(''),[query,setQuery]=useState(''),[stage,setStage]=useState(''),[limit,setLimit]=useState(25);
  const [selected,setSelected]=useState(''),[broker,setBroker]=useState('');
  const seq=useRef(0);
  async function load(days:number,mark?:object){
    const n=++seq.current;
    setBusy(true);setError('');
    try{
      const r=await fetch('/api/plantao/insights',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days,mark})});
      const data=await r.json();
      if(!r.ok)throw Error(data.error);
      if(n===seq.current)setReport(data);
    }catch{if(n===seq.current){setReport(undefined);setError('Dados indisponíveis. Atualize antes de prosseguir.');}}
    finally{if(n===seq.current)setBusy(false)}
  }
  useEffect(()=>{const t=setTimeout(()=>void load(period),0);return()=>clearTimeout(t)},[period]);
  function edit(c:Row,field:keyof typeof options,value:string){
    if(!window.confirm('Registrar “'+value+'” para '+c.broker+' · '+c.ref+'?'))return;
    void load(period,{id:c.id,key:c.key,field,value});
  }
  const totals=report?.totals;
  const cards=totals?[
    ['Corretores atendidos',totals.served,'Saída do Plantão por IA'],
    ['Clientes interessados',totals.clients,'Interesses confirmados'],
    ['Simulações enviadas',totals.simulations,'Pelo simulador'],
    ['Propostas',totals.proposals,totals.received+' recebidas · '+totals.sent+' enviadas · '+(totals.proposals-totals.received-totals.sent)+' sem direção'],
    ['Visitas com cliente',totals.visits,totals.solo+' só com corretor'],
    ['Recuperadas',totals.recovered,'Retomada confirmada pela gestão'],
    ['Vendas',totals.sales,totals.origin+' originadas · '+totals.assisted+' assistidas · '+(totals.sales-totals.origin-totals.assisted)+' sem atribuição'],
    ['Conversão',totals.proposals?(100*totals.converted/totals.proposals).toLocaleString('pt-BR',{maximumFractionDigits:1})+'%':'—',totals.converted+' de '+totals.proposals+' propostas do período'],
    ['Perdidas',totals.lost,'Desfecho registrado no período']
  ]:[];
  const partners=new Map<string,string>();
  report?.cases.forEach(c=>partners.set(c.id,c.broker));
  report?.attended.forEach(c=>partners.set(c.id,c.name));
  const rows=(report?.cases||[]).filter(c=>(!stage||c.priority===stage)&&(!broker||c.id===broker)&&
    norm([c.client,c.broker,c.project,c.unit,c.ref,c.profile].join(' ')).includes(norm(query)))
    .sort((a,b)=>stages.indexOf(a.priority)-stages.indexOf(b.priority)||b.last.localeCompare(a.last));
  return <div style={{display:'grid',gap:16,minWidth:0}}>
    <div style={{...flex,justifyContent:'space-between'}}>
      <strong>{busy?'Conferindo registros…':report?date(report.from)+' a '+date(report.to)+' · Brasília':error}</strong>
      <div style={flex}>
        <select className="input" style={{width:'auto'}} aria-label="Período" disabled={busy} value={period} onChange={e=>{setPeriod(+e.target.value);setBroker('');setSelected('');setLimit(25)}}>
          {[7,30,90,365].map(d=><option key={d} value={d}>Últimos {d} dias</option>)}
        </select>
        <button className="btn btn-secondary" disabled={busy} onClick={()=>load(period)}>Atualizar</button>
      </div>
    </div>
    {report&&<>
      <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,215px),1fr))',gap:12}}>
        {cards.map(([label,value,note])=><div className="kpi" key={label}>
          <div className="kpi-label">{label}</div><div className="kpi-value">{value}</div><div className="kpi-note">{note}</div>
        </div>)}
      </div>
      <section className="card"><div className="card-body">
        <details><summary style={{cursor:'pointer'}}>Atendimentos da IA e critérios de contagem</summary>
          <div style={{...flex,marginTop:10}}>{report.attended.map(p=><button key={p.id} className="btn btn-sm btn-secondary" onClick={()=>ui.openLead(p.id,'whatsapp')}>{p.name}</button>)}</div>
          <p>Atendimentos exigem saída da IA com identificador do WhatsApp. Triagens, campanhas, testes identificados e falhas ficam fora. Os demais indicadores incluem a equipe comercial e usam os registros de corretores.</p>
          <p>Clientes e visitas somam quantidades confirmadas. Um cliente pode aparecer em mais de um registro. Eventos só são agrupados pelo vínculo com a mesma proposta do parceiro. A conversão conta propostas criadas e ganhas no período. Vendas e perdas usam a data do desfecho.</p>
          <p>Prioridade alta indica oferta recebida, negociação ou visita com cliente. Após sete dias sem evento comercial, revise a conversa. O perfil é uma sugestão até a confirmação da equipe.</p>
        </details>
        <div style={{...flex,marginTop:12}}><strong>Motivos de perda</strong>
          {Object.entries(report.losses).map(([reason,count])=><span key={reason}>{reason} · {count}</span>)}
          {!report.totals.lost&&<span className="faint">Sem perdas datadas no período</span>}
        </div>
      </div></section>
      <section className="card"><div className="card-body">
        <h3>Oportunidades · {rows.length}</h3>
        <div style={{...flex,marginBlock:16}}>
          <input className="input" style={{flex:'2 1 210px'}} placeholder="Corretor, comprador, unidade ou proposta" value={query} onChange={e=>setQuery(e.target.value)}/>
          <select aria-label="Parceiro" className="input" style={{flex:'1 1 160px'}} value={broker} onChange={e=>setBroker(e.target.value)}>
            <option value="">Todos os parceiros</option>
            {[...partners].sort((a,b)=>a[1].localeCompare(b[1],'pt-BR')).map(([id,name])=><option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label="Classificação" className="input" style={{flex:'1 1 140px'}} value={stage} onChange={e=>setStage(e.target.value)}>
            <option value="">Todas as classes</option>{stages.map(s=><option key={s}>{s}</option>)}
          </select>
        </div>
        {rows.slice(0,limit).map(c=>{
          const id=c.id+c.key;
          return <article key={id} style={{borderTop:'1px solid #85989b44',paddingBlock:14}}>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,155px),1fr))',alignItems:'center',gap:10}}>
              <div><strong>{c.broker}</strong><div className="faint">{c.client}</div></div>
              <div>{[c.project,c.unit].filter(Boolean).join(' · ')||'Imóvel a confirmar'}<div className="faint">{c.ref} · {date(c.last)}</div></div>
              <div><strong style={{color:c.priority==='Alta'?'var(--red)':undefined}}>{c.priority}</strong><div>{c.next}</div></div>
              <div style={flex}><button className="btn btn-sm btn-secondary" onClick={()=>setSelected(selected===id?'':id)}>{selected===id?'Fechar':'Histórico'}</button>
              <button className="btn btn-sm btn-primary" onClick={()=>ui.openLead(c.id,'whatsapp')}>Conversa</button></div>
            </div>
            {selected===id&&<div style={{marginTop:15,padding:14,background:'#849fa111',borderRadius:12}}>
              {c.proposed&&<p>{date(c.proposalDate)} · Proposta {c.ref} · {c.direction}</p>}
              {c.history.map((h,i)=><p key={i}>{[date(h.date),events[h.type],h.client,h.project,h.unit].filter(Boolean).join(' · ')}</p>)}
              {(c.lost||c.won)&&<p>{date(c.outcomeDate)} · {c.lost?c.reason:'Venda · '+c.attribution}</p>}
              <div style={flex}>
                <label>Perfil {c.manual?'registrado':'sugerido'}<select className="input" disabled={busy} value={c.manual?c.profile:''} onChange={e=>edit(c,'profile',e.target.value)}>
                  {!c.manual&&<option value="" disabled>{c.profile}</option>}{options.profile.map(v=><option key={v}>{v}</option>)}</select></label>
                {report.manager&&c.won&&<label>Participação do Plantão<select className="input" disabled={busy} value={c.attribution} onChange={e=>edit(c,'attribution',e.target.value)}>{options.attribution.map(v=><option key={v}>{v}</option>)}</select></label>}
                {report.manager&&<button disabled={busy} className="btn btn-secondary" onClick={()=>edit(c,'recovery',c.recovered?'Sem confirmação':'Recuperada')}>{c.recovered?'Desfazer retomada':'Confirmar retomada'}</button>}
              </div>
              <p className="faint">Confirme a retomada apenas com retorno comercial após uma interrupção. Atribua a venda ao Plantão apenas se ele iniciou ou ajudou a negociação.</p>
            </div>}
          </article>
        })}
        {!rows.length&&<p>Nenhum registro comercial para estes filtros.</p>}
        {limit<rows.length&&<button className="btn btn-secondary" onClick={()=>setLimit(limit+25)}>Ver mais 25</button>}
      </div></section>
    </>}
  </div>
}
