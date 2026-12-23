'use client';

import Link from 'next/link';
import {useEffect,useState,useCallback,useRef,type FormEvent} from 'react';
import {decisions,eligibleTransition,kindLabels,local,normalize,reasons,report,type Kind,type Step} from '@/lib/sales-cycle';
import type {Board} from '@/lib/sales-cycle-server';
import styles from './SalesBoard.module.css';

const money=(n:number)=>n.toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const short=(v:string)=>v.slice(0,10).split('-').slice(1).reverse().join('/');
const when=(v:string)=>new Date(v).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
const empty={partnerId:'',decision:'',due:'',label:'',project:'',lead:'',proposal:'',reason:'',note:'',message:'',kind:'touch' as Kind,variant:'',updated:'',revision:0};
export function SalesBoard({admin,initial}:{admin:boolean;initial?:string}){
  const [data,setData]=useState<Board|null>(null);
  const [error,setError]=useState(''),[success,setSuccess]=useState('');
  const [filter,setFilter]=useState(''),[query,setQuery]=useState(''),[busy,setBusy]=useState(false);
  const [partnerQuery,setPartnerQuery]=useState('');
  const [form,setForm]=useState(empty);
  const initialized=useRef(false),seq=useRef(0);
  const editor=useRef<HTMLFormElement>(null);
  const reload=useCallback(async()=>{
    const request=++seq.current;
    try{
      const res=await fetch('/api/metas',{cache:'no-store'});
      const b=await res.json();
      if(request!==seq.current)return;
      if(!res.ok){setData(null);setError(b.error);return}
      setData(b);
      if(!initialized.current){
        initialized.current=true;
        const p=(b as Board).proposals.find(p=>p.id===initial);
        if(initial&&!p)setError('Proposta fora do ciclo ou sem contato ativo. Confira a origem.');
        if(p){
          const prev=(b as Board).events.filter(e=>e.proposal_id===p.id).at(-1);
          const linked=prev&&(b as Board).events.filter(e=>e.family===prev.family).at(-1);
          setForm({...empty,kind:'offer',proposal:p.id,project:p.development_id,lead:p.lead_id,updated:p.updated_at,
            label:linked?.detail.label||'',revision:linked?.revision||0});
          setTimeout(()=>editor.current?.scrollIntoView({block:'center'}),50);
        }
      }
    }catch{if(request===seq.current)setError('Falha ao atualizar. Consulte o horário da última leitura.')}
  },[initial]);
  useEffect(()=>{
    const first=setTimeout(()=>void reload(),0);
    const id=setInterval(()=>{if(document.visibilityState==='visible')void reload()},60000);
    return ()=>{clearTimeout(first);clearInterval(id);seq.current++};
  },[reload]);
  const start=(partial:Partial<typeof empty>)=>{
    setError('');setSuccess('');setQuery('');setPartnerQuery('');editor.current?.reset();
    setForm({...empty,...partial});
    editor.current?.scrollIntoView({behavior:'smooth',block:'center'});
  };
  if(!data)return <div className="card card-body" role="status">{error||'Consultando a campanha…'} {error&&<button className="btn" onClick={()=>{setError('');void reload()}}>Tentar de novo</button>}</div>;
  const {cycle,events,leads,proposals,hints,requests,queue,simulations}=data;
  const overdue=queue.filter(l=>!l.wait),scheduled=queue.filter(l=>l.wait);
  const now=new Date(data.at),today=local(now).slice(0,10);
  const available=cycle.ends_on>=today;
  const list=events.filter(e=>e.family===normalize(form.label));
  const latest=list.at(-1);
  const cases=[...new Map([...events].reverse().map(e=>[e.family,e.family])).values()].map(k=>events.filter(e=>e.family===k).at(-1)!);
  const budget=events.some(e=>e.kind==='sale'&&e.detail.partner);
  const needsQuote=['offer','answer','sale'].includes(form.kind);
  const picked=proposals.find(p=>p.id===form.proposal);
  const activeLeads=leads.filter(l=>l.id===form.lead||normalize(l.name||'').includes(normalize(query)));
  const chosen=leads.find(l=>l.id===form.lead);
  const options=chosen?[chosen,...activeLeads.filter(l=>l.id!==chosen.id).slice(0,100)]:activeLeads.slice(0,100);
  const linked=form.revision>0;
  const direct=leads.find(l=>l.id===form.lead)?.kind==='cliente';
  const stale=(latest?.revision??0)!==form.revision||(needsQuote&&!!picked&&form.updated!==picked.updated_at);
  const patch=(p:Partial<typeof empty>)=>setForm(f=>({...f,...p}));
  function resume(e:Step){
    const offer=events.filter(x=>x.family===e.family&&x.kind==='offer').at(-1);
    const p=proposals.find(x=>x.id===offer?.proposal_id);
    start({partnerId:e.detail.partnerId||'',label:e.detail.label,lead:e.lead_id,project:e.development_id,revision:e.revision,
      kind:offer&&admin?'answer':'objection',variant:e.detail.variant||'',proposal:p?.id||'',updated:p?.updated_at||''});
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy||stale)return;
    const values=new FormData(event.currentTarget);
    setBusy(true);setError('');setSuccess('');
    try{
      const res=await fetch('/api/metas',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...form,due:['lost','sale'].includes(form.kind)?'':form.due,cycle:cycle.id,qualified:values.has('qualified'),confirmed:values.has('confirmed'),signed:values.get('signed'),paid:values.get('paid'),contract:values.get('contract'),receipt:values.get('receipt')})});
      if(!res.ok){const response=await res.json();setError(response.error||'Confira os dados.');return}
      setSuccess('Histórico atualizado · '+kindLabels[form.kind]);setForm(empty);setQuery('');editor.current?.reset();
      await reload();
      window.dispatchEvent(new Event('crm:data-changed'));
    }catch{setError('Confirme o histórico antes de tentar de novo.')}
    finally{setBusy(false)}
  }
  return <div className={styles.root}>
    <div className={styles.bar}><div><strong>{short(cycle.starts_on)} a {short(cycle.ends_on)} · Brasília</strong>
      <div>Leitura de {when(data.at)} · atualização a cada minuto</div></div>
      <div>Mídia direta · {budget?'primeira venda via parceiro confirmada • teto '+money(cycle.plan.budget):'aguardar venda via corretor'}</div>
      <button className="btn btn-ghost" onClick={()=>{setError('');void reload()}}>Atualizar</button></div>
    {!available&&<p>Campanha encerrada. Histórico em leitura.</p>}
    <div className={styles.grid}>
      {cycle.plan.targets.map(t=>{
        const r=report(cycle,t,events,now);
        const logs=simulations.filter(l=>l.project===t.id);
        const files=proposals.filter(p=>p.development_id===t.id&&p.direction==='received_by_bossa'&&!events.some(e=>e.proposal_id===p.id));
        return <section key={t.id} className={'card '+styles.card}>
          <div className={styles.bar}><h2>{t.name}</h2><button className="btn btn-ghost btn-sm" onClick={()=>setFilter(filter===t.id?'':t.id)}>{filter===t.id?'Ver todas':'Filtrar histórico'}</button></div>
          <div className={styles.stats}><div>Compradores com oferta<b>{r.offers} / {r.goal.offers}</b></div><div>Vendas confirmadas<b>{r.sales} / {r.goal.sales}</b></div></div>
          <progress max={r.goal.sales} value={r.sales} aria-label="Meta de vendas"/>
          <p>{r.brokerSales} via parceiros · {r.sales-r.brokerSales} diretas · {r.pending.length} propostas aguardando decisão</p>
          {(r.gapOffers>0||r.gapSales>0)&&r.sales<r.goal.sales&&<strong>Faltam {r.gapOffers} ofertas e {r.gapSales} venda(s) para o último marco.</strong>}
          <details><summary>{logs.filter(l=>!l.presented).length} envios registrados · {logs.filter(l=>l.presented).length} apresentações</summary>
            <p>Confirmações manuais em Propostas, por data e versão.</p>
            {logs.map(l=><div key={l.id}>{when(l.at)} · #{l.number} v{l.version} · {l.lead} · {l.presented?'apresentação':'envio'}</div>)}</details>
          <p>{r.touches} abordagens a corretores · {r.replies} respostas úteis · {r.qualified} famílias qualificadas</p>
          <div className={styles.box}>{r.sales>=r.goal.sales?'Meta de vendas atingida':!available?'Campanha encerrada':
            r.remaining?'Até '+short(r.next.day)+' · '+r.next.offers+' ofertas e '+r.next.sales+' venda(s). Ritmo de '+r.pace+' oferta(s) e cerca de '+r.contacts+' contatos por dia ativo.':'Fechamento · conferir contratos e pagamentos.'}</div>
          {r.alerts.map(a=><div key={a} className={styles.alert}>{a}</div>)}
          <p><strong>Objeções confirmadas em 48h</strong><br/>{r.reasons48.map(v=>v.reason+' ('+v.count+')').join(' · ')||'Nenhuma confirmada'}</p>
          <details><summary>Rodada e marcos</summary><p>Últimos {r.sample} parceiros com pelo menos 4h desde a abordagem. {r.sampleReplies} retornos, {r.sampleQualified} qualificações e {r.groupOffers} com oferta. Hipótese de conversão de {Math.round(cycle.plan.rate*100)}%.</p>
          {t.marks.map(m=><div key={m.day}>{short(m.day)} · {m.offers} ofertas · {m.sales} vendas</div>)}</details>
          {files.length>0&&<details><summary>{files.length} possíveis propostas para revisar, inclusive históricas</summary>
            {files.map(p=><p key={p.id}><Link href={'/metas?proposta='+p.id} onClick={e=>{e.preventDefault();start({kind:'offer',lead:p.lead_id,proposal:p.id,updated:p.updated_at,project:t.id})}}>#{p.proposal_number} · {p.lead} · {when(p.updated_at)}</Link></p>)}</details>}
        </section>
      })}
    </div>
    <section className={'card '+styles.card}>
      <h3>Fila do plantão</h3>
      <p>{requests.length} pedidos possíveis sem retorno registrado há pelo menos 5 minutos de plantão. Conferir a conversa antes de agir.</p>
      {requests.map(r=><div key={r.id} className={styles.row}>
        <Link href={'/leads/'+r.lead}>{r.name} · {r.age} min</Link>
        <span>{r.product} · {r.request}<br/>{r.action}{r.paused?' · atendimento manual':''}</span>
        <strong>{r.age>=15?'Revisar agora':'Acompanhar'}</strong></div>)}
      <details><summary>{overdue.length} retornos vencidos · {overdue.filter(l=>l.deal).length} em negociação</summary>
        <p>Corretores com mensagem desde o início do mês da campanha. Prazos anteriores podem ter sido resolvidos fora do CRM.</p>
        {overdue.map(l=><div key={l.id} className={styles.row}><Link href={'/leads/'+l.id}>{l.name}</Link>
          <span>{l.deal?'Negociação · ':''}{l.next}{l.paused?' · pausa manual':''}</span><time>{when(l.due)}</time></div>)}
      </details>
      <details><summary>{scheduled.length} retornos futuros ou em espera</summary>
        {scheduled.map(l=><div key={l.id} className={styles.row}><Link href={'/leads/'+l.id}>{l.name}</Link>
          <span>{l.next}</span><time>{when(l.due)}</time></div>)}
      </details>
      <h3>Decisões em aberto</h3>
      {cycle.plan.targets.flatMap(t=>report(cycle,t,events,now).pending).map(e=>
        <div className={styles.row} key={e.id}><strong>{e.detail.label}</strong><span>{e.detail.unit} · {money(e.detail.price||0)} · {when(e.created_at)}</span>
          <button className="btn btn-ghost btn-sm" onClick={()=>resume(events.filter(x=>x.family===e.family).at(-1)!)}>Conferir</button></div>)}
      {!cycle.plan.targets.some(t=>report(cycle,t,events,now).pending.length)&&<p>Não há oferta verificada aguardando retorno.</p>}
      <details><summary>{hints.length} mensagens com possíveis objeções em 48h</summary>
        <p>Trechos e áudios transcritos. Confira o contexto antes de confirmar. As sugestões não afetam as metas.</p>
        {hints.map(h=><div className={styles.row} key={h.id}><Link href={'/leads/'+h.lead}>{h.name}</Link>
          <span>{h.issues.join(' · ')} — {h.text}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={()=>start({kind:'objection',lead:h.lead,project:h.project,reason:h.issues[0],message:h.id,note:h.text})}>Revisar</button></div>)}
      </details>
    </section>
    {available&&<form className={'card '+styles.card} ref={editor} onSubmit={submit}>
      <div className={styles.bar}><h3>{linked?'Atualizar negociação':'Registrar atividade'}</h3>
        <button className="btn btn-ghost btn-sm" type="button" onClick={()=>start({})}>Novo caso</button></div>
      <p>Use o mesmo código para todas as versões da negociação. Registros de envio, simulações e detecções da IA não somam ofertas ou vendas.</p>
      <div className={styles.grid}>
        <label>Identificador da negociação<input className="input" required minLength={3} maxLength={90} placeholder="Código interno da família" readOnly={linked} value={form.label} onChange={e=>patch({label:e.target.value})}/></label>
        <label>Empreendimento<select className="select" required disabled={linked} value={form.project} onChange={e=>patch({project:e.target.value,proposal:'',updated:''})}>
          <option value="">Selecionar obra</option>{cycle.plan.targets.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
        {!linked&&<label>Localizar contato<input className="input" placeholder="Digite o nome · até 100 resultados" value={query} onChange={e=>{setQuery(e.target.value);patch({lead:'',proposal:'',message:'',partnerId:''})}}/></label>}
        <label>Origem no CRM<select className="select" required disabled={linked} value={form.lead} onChange={e=>patch({lead:e.target.value,proposal:'',message:'',partnerId:''})}>
          <option value="">Escolher contato</option>{options.map(l=><option key={l.id} value={l.id}>{l.name} · {l.kind} · {l.id.slice(-5)}{l.automation_paused?' · pausa manual':''}</option>)}</select></label>
        {direct&&!linked&&<><label>Buscar corretor de origem<input className="input" placeholder="Digite o nome do parceiro" value={partnerQuery} onChange={e=>{setPartnerQuery(e.target.value);patch({partnerId:''})}}/></label>
          <label>Corretor de origem, se houver<select className="select" value={form.partnerId} onChange={e=>patch({partnerId:e.target.value})}>
          <option value="">Direto · conferir histórico antes de salvar</option>{leads.filter(l=>l.kind==='corretor'&&normalize(l.name||'').includes(normalize(partnerQuery))).slice(0,100).map(l=><option value={l.id} key={l.id}>{l.name} · {l.id.slice(-5)}</option>)}</select></label></>}
        <label>Etapa<select className="select" value={form.kind} onChange={e=>patch({kind:e.target.value as Kind})}>
          {Object.entries(kindLabels).filter(([k])=>eligibleTransition(list,k as Kind,admin)).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label>
        <label>Versão da abordagem<input className="input" maxLength={50} placeholder="Ex. vídeo da obra A" value={form.variant} onChange={e=>patch({variant:e.target.value})}/></label>
        {(form.kind==='objection'||form.kind==='lost')&&<label>Motivo<select className="select" required value={form.reason} onChange={e=>patch({reason:e.target.value})}>
          <option value="">Selecionar motivo</option>{reasons.map(x=><option key={x}>{x}</option>)}</select></label>}
        {form.kind==='qualified'&&<label className={styles.check}><input type="checkbox" required name="qualified"/> Conferi planta, prazo, entrada, capacidade de pagamento, decisores e próxima conversa.</label>}
      {needsQuote&&<label>Documento e versão<select className="select" required value={form.proposal} onChange={e=>patch({proposal:e.target.value,updated:proposals.find(p=>p.id===e.target.value)?.updated_at||''})}>
          <option value="">Selecionar proposta</option>{proposals.filter(p=>p.lead_id===form.lead&&p.development_id===form.project).map(p=>
            <option key={p.id} value={p.id}>#{p.proposal_number} v{p.version} · {p.unit||'Sem unidade'} · {money(Number(p.proposed_price))}</option>)}</select></label>}
        {form.kind==='answer'&&<label>Decisão<select required className="select" value={form.decision} onChange={e=>patch({decision:e.target.value})}><option value="">Selecionar</option>{decisions.map(d=><option key={d}>{d}</option>)}</select></label>}
        {!['sale','lost'].includes(form.kind)&&<label>Próximo retorno em Brasília<input type="datetime-local" className="input" value={form.due}
          required={['qualified','answer'].includes(form.kind)} onChange={e=>patch({due:e.target.value})}/></label>}
        {form.kind==='sale'&&<><label>Referência do contrato assinado<input className="input" required minLength={4} name="contract"/></label>
          <label>Referência da entrada compensada<input className="input" required minLength={4} name="receipt"/></label>
          <label>Data de assinatura<input className="input" type="date" min={cycle.starts_on} max={today} required name="signed"/></label>
          <label>Data da compensação<input className="input" type="date" min={cycle.starts_on} max={today} required name="paid"/></label></>}
      </div>
      {needsQuote&&<p><Link href="/propostas">Editar em Propostas</Link>{picked&&<> · <a href={'/api/propostas/'+picked.id+'/pdf'} target="_blank" rel="noreferrer">Conferir PDF</a> · {picked.valid_until?'válida até '+short(picked.valid_until):'validade ausente'}</>}</p>}
      <label>Evidência e próximo passo<textarea className="input" required minLength={5} maxLength={350} rows={2} value={form.note} onChange={e=>patch({note:e.target.value})}/></label>
      {form.kind==='qualified'&&<label className={styles.check}><input type="checkbox" required name="qualified"/> Conferi planta, prazo, entrada, capacidade de pagamento, decisores e próxima conversa.</label>}
      {needsQuote&&<label className={styles.check}><input key={form.kind+form.proposal+form.revision} type="checkbox" required name="confirmed"/> {form.kind==='sale'?'Conferi a assinatura e a compensação da entrada desta campanha.':form.kind==='answer'?'O retorno desta versão foi dado ao responsável.':'O comprador autorizou esta proposta durante o ciclo e conferi unidade, valores, datas e origem.'}</label>}
      {stale&&<div className={styles.alert}>Caso existente ou versão alterada. {latest?<button className="btn btn-ghost" type="button" onClick={()=>resume(latest)}>Abrir última revisão</button>:'Selecione a versão atual.'}</div>}
      {error&&<div className={styles.alert} role="alert">{error}</div>}
      {success&&<p role="status">{success}</p>}
      <button disabled={busy||stale} className="btn btn-primary" type="submit">{busy?'Salvando…':'Registrar no CRM'}</button>
    </form>}
    <section className={'card '+styles.card}><h3>Histórico por negociação</h3>
      <p>O registro é interno. A confirmação de venda neste painel não altera estoque ou contabilidade.</p>
      {cases.filter(e=>!filter||e.development_id===filter).map(e=><details key={e.family}>
        <summary>{e.detail.label} · {cycle.plan.targets.find(t=>t.id===e.development_id)?.name} · {kindLabels[e.kind]} · {when(e.created_at)}{!['lost','sale'].includes(e.kind)&&' · há '+Math.floor((now.getTime()-Date.parse(e.created_at))/3600000)+'h'}</summary>
        <Link href={'/leads/'+e.lead_id}>{leads.find(l=>l.id===e.lead_id)?.name||'Abrir contato'}</Link> · {e.detail.partner?'Via parceiro '+(leads.find(l=>l.id===e.detail.partnerId)?.name||''):'Direto'}
        {events.filter(x=>x.family===e.family).map(x=><div key={x.id}>{when(x.created_at)} · {x.detail.owner} · {kindLabels[x.kind]} {x.detail.variant} {x.detail.reason}
          {x.detail.number&&<strong> · #{x.detail.number} v{x.detail.version} · {x.detail.unit} · {money(x.detail.price||0)}</strong>} — {x.detail.note}
          {x.detail.decision&&<> · {x.detail.decision}</>}
          {x.detail.due&&<> · Retornar em {when(x.detail.due)}</>}
          {x.detail.terms&&<details><summary>Pagamentos da versão · validade {short(x.detail.valid||'')}</summary>
            {(JSON.parse(x.detail.terms) as {label:string;quantity:number;amount:number;startDate:string}[]).map((i,j)=><div key={j}>{i.label} · {i.quantity} × {money(i.amount)} · início {i.startDate.split('-').reverse().join('/')}</div>)}</details>}
          {x.detail.contract&&<> · Contrato {x.detail.contract} em {short(x.detail.signed||'')} · Entrada {x.detail.receipt} em {short(x.detail.paid||'')}</>}</div>)}
        {available&&!['lost','sale'].includes(e.kind)&&<button type="button" className="btn btn-ghost" onClick={()=>resume(e)}>Atualizar negociação</button>}
      </details>)}
      {!cases.length&&<p>O ciclo ainda não tem registros verificados.</p>}
    </section>
  </div>
}
