import Link from 'next/link';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { PageTopbar } from '@/components/PageTopbar';
import { requireAdmin } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';

const usd = (value: unknown, digits = 2) => new Intl.NumberFormat('pt-BR',{style:'currency',currency:'USD',minimumFractionDigits:digits,maximumFractionDigits:digits}).format(Number(value)||0);
const integer = (value: unknown) => new Intl.NumberFormat('pt-BR',{maximumFractionDigits:0}).format(Number(value)||0);
const labels: Record<string,string> = {plantao:'Plantão — corretores',nara:'Nara — clientes',treinamento:'Treinamento',avaliacao:'Avaliação',analise_corretores:'Desempenho dos corretores',inteligencia_comercial:'Inteligência comercial',midia:'Áudio e imagens',historico:'Histórico não classificado'};
const kinds: Record<string,string> = {response:'Resposta',summary:'Resumo do histórico',analysis:'Análise comercial',extraction:'Extração de eventos',image:'Leitura de imagem',audio:'Transcrição de áudio'};
type Breakdown = {area:string;request_kind:string;model:string;calls:number;cost_usd:number;input_tokens:number;output_tokens:number;cached_tokens:number;provisional_calls:number};
type Daily = {day:string;calls:number;cost_usd:number};
type Report = {day:string;daily_limit_usd:number;blocked_today:number;last_blocked_at:string|null;today_usd:number;month_usd:number;provisional_today_usd:number;calls_today:number;calls_month:number;breakdown:Breakdown[];daily:Daily[]};
async function saveLimit(formData: FormData) {
  'use server';
  const context = await requireAdmin();
  const raw = String(formData.get('limit') ?? '').trim().replace(',','.');
  if (!/^\d{1,4}(?:\.\d{1,2})?$/.test(raw) || !Number.isFinite(Number(raw)) || Number(raw)<0 || Number(raw)>1000) redirect('/configuracoes/consumo-ia?erro=valor');
  const { error } = await createAdminClient().from('ai_budget_settings').upsert({organization_id:context.organization.id,daily_limit_usd:Number(raw),updated_at:new Date().toISOString()},{onConflict:'organization_id'});
  if (error) redirect('/configuracoes/consumo-ia?erro=salvar');
  revalidatePath('/configuracoes/consumo-ia');
  redirect('/configuracoes/consumo-ia?salvo=1');
}

export default async function AiConsumptionPage({searchParams}:{searchParams:Promise<{salvo?:string;erro?:string}>}) {
  const context = await requireAdmin();
  const params = await searchParams;
  const { data,error } = await createAdminClient().rpc('ai_budget_report',{p_org:context.organization.id});
  const report = data as Report | null;
  const total = Number(report?.today_usd ?? 0), limit=Number(report?.daily_limit_usd ?? 1);
  const remaining=Math.max(0,limit-total), percentage=limit>0 ? Math.min(100,total/limit*100) : 100;
  return <>
    <PageTopbar title="Consumo de IA" subtitle="Orçamento diário e custos por função • horário de Brasília" actions={<Link className="btn" href="/configuracoes">Configurações</Link>}/>
    <div className="page-content" style={{display:'grid',gap:16}}>
      {error || !report ? <section className="card" style={{padding:20}} role="alert">Não foi possível consultar o controle financeiro de IA. Nenhuma alteração foi feita.</section> : <>
      <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(185px,1fr))',gap:12}}>
        {[['Hoje',usd(total),integer(report.calls_today)+' chamadas contabilizadas'],['Saldo estimado',usd(remaining),'Limite '+usd(limit)+' / dia'],['Mês atual',usd(report.month_usd),integer(report.calls_month)+' chamadas contabilizadas'],['Bloqueios hoje',integer(report.blocked_today),'Sem chamada de IA autorizada']].map(([title,value,sub])=>
          <section className="card" style={{padding:18}} key={title}><small>{title}</small><h2 style={{fontSize:28,margin:'8px 0'}}>{value}</h2><small>{sub}</small></section>)}
      </div>
      <section className="card" style={{padding:20}}>
        <h2>Orçamento diário</h2>
        <p>O CRM reserva o custo estimado antes de autorizar cada geração. O limite é renovado à meia-noite de Brasília; a equipe humana continua atendendo normalmente.</p>
        <div style={{display:'flex',justifyContent:'space-between',gap:12,margin:'12px 0 6px'}}><strong>{usd(total)} / {usd(limit)}</strong><span>{percentage.toFixed(0)}%</span></div>
        <progress value={percentage} max={100} aria-label="Consumo estimado do orçamento diário" style={{width:'100%',height:12,accentColor:percentage>=80?'#d97706':'#0d9488'}}/>
        {(percentage>=80 || report.blocked_today>0) && <p role="status" style={{fontWeight:600}}>Atenção: orçamento próximo do limite ou chamada recusada por saldo insuficiente.</p>}
        <p>Valor reservado sem confirmação de custo hoje: <strong>{usd(report.provisional_today_usd,4)}</strong>. As reservas incertas permanecem contabilizadas por segurança.</p>
        <form action={saveLimit} style={{display:'flex',alignItems:'end',gap:12,flexWrap:'wrap',marginTop:16}}>
          <label style={{display:'grid',gap:6}}>Limite por dia (USD)<input type="number" name="limit" min="0" max="1000" step="0.01" required defaultValue={limit} style={{padding:10,minWidth:140}}/></label>
          <button className="btn primary" type="submit">Salvar limite</button>
        </form>
        <small>Use US$ 0,00 para suspender as novas chamadas protegidas. Somente administradores podem alterar este valor.</small>
        {params.salvo && <p role="status">Limite salvo com sucesso.</p>}
        {params.erro && <p role="alert">{params.erro==='valor'?'Informe um valor de 0 a 1.000 dólares, com até duas casas decimais.':'Não foi possível salvar o limite.'}</p>}
      </section>
      <section className="card" style={{padding:20}}>
        <h2>Consumo por função e modelo — mês atual</h2>
        <p>Histórico anterior à implantação utiliza os registros existentes; novas chamadas incluem as estimativas de cada requisição, inclusive quando não há envio de mensagem.</p>
        <div style={{overflowX:'auto'}}><table style={{width:'100%',borderCollapse:'collapse',textAlign:'left'}}><thead><tr>{['Função','Operação','Modelo','Chamadas','Entrada','Cache','Saída','Custo USD','Provisórias'].map(x=><th key={x} style={{padding:10,borderBottom:'1px solid #8885',whiteSpace:'nowrap'}}>{x}</th>)}</tr></thead><tbody>
          {report.breakdown.map((row)=><tr key={row.area+':'+row.request_kind+':'+row.model}>{[labels[row.area]??row.area,kinds[row.request_kind]??row.request_kind,row.model,integer(row.calls),integer(row.input_tokens),integer(row.cached_tokens),integer(row.output_tokens),usd(row.cost_usd,4),integer(row.provisional_calls)].map((x,i)=><td key={i} style={{padding:10,borderBottom:'1px solid #8883',whiteSpace:'nowrap'}}>{x}</td>)}</tr>)}
          {!report.breakdown.length && <tr><td colSpan={9} style={{padding:10}}>Nenhum consumo registrado neste mês.</td></tr>}
        </tbody></table></div>
      </section>
      <section className="card" style={{padding:20}}>
        <h2>Histórico diário — mês atual</h2>
        <div style={{display:'grid',gap:10}}>{report.daily.map(row=><div key={row.day} style={{display:'grid',gridTemplateColumns:'90px 1fr 100px',alignItems:'center',gap:10}}><span>{row.day.split('-').reverse().join('/')}</span><progress aria-label={row.day+' consumo'} value={Number(row.cost_usd)} max={Math.max(1,...report.daily.map(d=>Number(d.cost_usd)))} style={{width:'100%',height:12}}/><strong style={{textAlign:'right'}}>{usd(row.cost_usd)}</strong></div>)}</div>
      </section>
      <p style={{fontSize:13,opacity:.8}}>Valores estimados pelas tarifas cadastradas e pelo consumo informado pela API. Não são a fatura oficial nem um teto garantido pela OpenAI; cobranças externas, tarifas alteradas e formatos sem duração verificada podem gerar diferenças. <a href="https://platform.openai.com/settings/organization/analytics/spend" target="_blank" rel="noreferrer">Conferir painel oficial da OpenAI</a>.</p>
      </>}
    </div>
  </>;
}
