"use client";
import {useState} from 'react';
import {type Terms,type Unit,money,simulate,isSpecial} from '@/lib/broker-simulation';

type Row={id:string;text:string;special:boolean;state:string;table:string;created:string;approved:boolean};
type Data={units:Unit[];manager:boolean;quotes:Row[]};
const labels:Record<keyof Terms,string>={price:'Valor total (R$)',entry:'Entrada (R$)',months:'Nº de mensais',extras:'Nº de reforços',extra:'Cada reforço (R$)',keys:'Chaves (R$)'};
const names:Record<string,string>={review:'Aguardando gestor',ready:'Pronta para envio',sending:'Confira o envio em WhatsApp',sent:'Enviada',declined:'Recusada'};
const factor=(k:keyof Terms)=>k==='months'||k==='extras'?1:100;
const fields=Object.keys(labels) as (keyof Terms)[];
export function BrokerSimulation({leadId,canSend}:{leadId:string;canSend:boolean}){
  const [data,setData]=useState<Data>();
  const [unit,setUnit]=useState<Unit>();
  const [values,setValues]=useState<Record<string,string>>({});
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [failed,setFailed]=useState(false);
  function select(u?:Unit){
    setUnit(u);
    setValues(u?Object.fromEntries(fields.map(k=>[k,String(u.terms[k]/factor(k))])):{});
  }
  const terms=Object.fromEntries(fields.map(k=>[k,values[k]?.trim()?Math.round(Number(values[k].replace(',','.'))*factor(k)):NaN])) as Terms;
  let preview='',validation='';
  if(unit)try{
    if(fields.some(k=>!(factor(k)===1?/^\d+$/:/^\d+(?:[.,]\d{1,2})?$/).test(values[k]||'')))throw Error('Preencha os campos sem separadores de milhar.');
    preview=simulate(terms).description;
  }catch(e){validation=(e as Error).message;}
  const special=unit && isSpecial(terms,unit);
  async function run(action:string,id?:string){
    if(busy)return;
    setBusy(true);setNotice('');setFailed(false);
    let sent=false;
    try{
      if(action==='send'){
        const result=await fetch('/api/whatsapp/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({leadId,quoteId:id})});
        if(!result.ok)throw Error((await result.json()).error||'Confira o envio no WhatsApp.');
        sent=true;
      }
      const r=await fetch('/api/broker-simulation',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:sent?'list':action,id,leadId,unitId:unit?.id,version:unit?.updated_at,tableVersion:unit?.tableVersion,terms})});
      const result=await r.json();
      if(!r.ok)throw Error(result.error||'Não foi possível carregar as simulações.');
      setData(result);select();
      setNotice(sent?'Envio registrado. Acompanhamento em 24 horas se não houver resposta.':
        action==='create'?(special?'Enviada ao gestor para análise.':'Simulação salva. Confira antes de enviar.'):
        action==='approve'?'Aprovada. O envio é separado.':action==='decline'?'Condição recusada.':'');
    }catch(e){setFailed(true);setNotice(sent?'Envio registrado. Atualize o histórico.':(e as Error).message);}
    finally{setBusy(false)}
  }
  return <section style={{border:'1px solid #879b9d55',padding:16,borderRadius:14,marginBottom:18}}>
    <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',justifyContent:'space-between'}}>
      <strong>Simulador do Plantão</strong>
      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={()=>run('list')}>{busy?'Aguarde…':data?'Atualizar estoque':'Simular ou analisar'}</button>
    </div>
    {notice&&<p role="status" className={failed?'error-box':''}>{notice}</p>}
    {data&&<>
      <select className="input" aria-label="Unidade disponível" disabled={busy} style={{width:'100%',marginBlock:12}} value={unit?.id||''} onChange={e=>select(data.units.find(u=>u.id===e.target.value))}>
        <option value="">Escolha uma unidade disponível</option>
        {data.units.map(u=><option key={u.id} value={u.id}>{u.label} · {money(u.terms.price)}</option>)}
      </select>
      {unit&&<>
        <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(128px,1fr))',gap:10}}>
          {fields.map(k=><label key={k}>{labels[k]}<input disabled={busy} className="input" style={{width:'100%'}} inputMode="decimal" value={values[k]} onChange={e=>setValues({...values,[k]:e.target.value})}/></label>)}
        </div>
        {validation?<p role="alert">{validation}</p>:<div style={{marginBlock:12,whiteSpace:'pre-line'}}>
          <strong>{special?'Condição especial · análise obrigatória':'Condição de tabela'}</strong>
          <p>{preview}</p>
          {terms.price!==unit.terms.price&&<p>Diferença para a tabela · {money(terms.price-unit.terms.price)}</p>}
          <small>Valores nominais, sem projeção de correção. Não reserva a unidade.</small>
        </div>}
        <button type="button" className="btn btn-primary" disabled={busy||!!validation} onClick={()=>run('create')}>{special?'Solicitar aprovação':'Salvar simulação'}</button>
      </>}
      {data.quotes.map(q=><article key={q.id} style={{borderTop:'1px solid #879b9d55',marginTop:12,paddingTop:12}}>
        <strong>{q.approved?'Aprovada · ':''}{names[q.state]}</strong>
        <div className="faint">{new Date(q.created).toLocaleString('pt-BR')} · Tabela {q.table}</div>
        <p style={{whiteSpace:'pre-line'}}>{q.text}</p>
        {q.state==='review'&&data.manager&&<>
          <button type="button" disabled={busy} className="btn btn-primary" onClick={()=>run('approve',q.id)}>Aprovar condição</button>
          <button type="button" disabled={busy} className="btn btn-secondary" onClick={()=>run('decline',q.id)}>Recusar</button>
        </>}
        {q.state==='ready'&&(canSend?<button type="button" className="btn btn-primary" disabled={busy}
          onClick={()=>{if(window.confirm('Enviar esta simulação pelo WhatsApp do Plantão? O atendimento automático ficará pausado por 30 minutos.'))void run('send',q.id)}}>Enviar pelo WhatsApp</button>:<small>Confira a conexão, a autorização e a janela de atendimento antes do envio.</small>)}
      </article>)}
    </>}
  </section>
}
