import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { offerJob, strategicTurn, salesGuidance, proposalSignal } from '../src/lib/sales-conversation.ts';
import { aiModelRoutingSettings, pricingFor, salesModels } from '../src/lib/openai-model-routing.ts';
const read = p => readFile(new URL('../src/lib/' + p,import.meta.url),'utf8');
const settings = aiModelRoutingSettings({OPENAI_MODEL:'gpt-6.1-sol'});
const user = content => ({role:'user', content});
for (const text of ['Me manda a tabela do Flow','Qual o preço da 1802?', 'Bom dia', 'Queria ver o apartamento', 'Me passa o book do Alma', 'Quero conhecer o empreendimento']) {
  assert.equal(salesModels(strategicTurn([user(text)]),settings).primary,'gpt-6.2-sol', text);
  assert.equal(proposalSignal(text),false);
}
for (const text of ['Prefiro entrada maior e prazo curto', 'Estou esperando vender meu imóvel no RJ', 'Achei caro', 'Aceita permuta?', 'Que desconto consegue?', 'Vou pensar']) {
  assert.equal(salesModels(strategicTurn([user(text)]),settings).primary,'gpt-6.3-astra', text);
  assert.equal(proposalSignal(text),false,text);
}
for (const text of ['Obrigada por mandar as propostas!', 'Pode me enviar uma proposta?', 'Setor de suprimentos, aceita permuta por R$ 400 mil e quer uma proposta', 'não tenho proposta', 'sem proposta', 'me envia o modelo de proposta?', 'tem retorno da proposta?', 'Como enviar uma proposta?', 'Qual a entrada e quantas parcelas para R$ 800 mil?']) assert.equal(proposalSignal(text),false,text);
const lead = {id:'lead', name:'Exemplo', organization_id:'org', enterprise:'Flow', phone:'000', ai_enabled:false,owner_mode:'human'};
for (const text of ['Segue proposta da 1802', 'Contraproposta 750 mil', 'Ofereço 720 mil à vista', 'Aceitam R$ 700.000?', 'Faz por R$ 710000?', 'Tenho uma proposta para um cliente, teria algum imóvel?', 'Entrada 300 mil e 36 parcelas', '[Documento: proposta_1802.pdf]', 'Áudio transcrito: fecho por 750 mil', 'Mi propuesta para la unidad']) {
  assert.equal(strategicTurn([user(text)]),true,text);
  for (const role of ['cliente','corretor']) {
    const job = offerJob(lead, role, 'one', text);
    assert.equal(job.broker_name,lead.name);
    assert.equal(job.broker_phone,lead.phone);
    assert.ok(job.summary.includes(text));
    assert.equal(job.alert_key,'offer:one');
    assert.notEqual(offerJob(lead,role,'two',text).alert_key,job.alert_key);
    assert.match(job.reason, role==='cliente'? /Nara/ : /Plantão/);
    assert.match(salesGuidance(role),/handoff imediato/);
  }
}
assert.equal(strategicTurn([user('proposta'),user('ok')]),false);
assert.equal(strategicTurn([user('proposta'),user('e mais 30 nas chaves')]),true);
assert.equal(salesModels(true,settings).fallback,'gpt-6.2-sol');
assert.equal(pricingFor('gpt-6.3-astra').output,40);
assert.equal(pricingFor('gpt-6.2-sol').input,2);
const queue = await read('whatsapp/brokerAfterHoursAlert.ts');
const snippet = queue.slice(queue.indexOf('export async function queueInboundProposal'),queue.indexOf('export async function queueBrokerAfterHoursAlert'));
const enqueue = Function('offerJob',stripTypeScriptTypes(snippet.replace('export ','')) + '\nreturn queueInboundProposal;')(offerJob);
const jobs = new Map();
const db = {from(table){
  assert.equal(table,'broker_after_hours_alert_jobs');
  return { upsert(row, opts){
    assert.ok(opts.ignoreDuplicates);
    assert.equal(opts.onConflict,'organization_id,alert_key');
    if (!jobs.has(row.alert_key)) jobs.set(row.alert_key,row);
    return {error:null};
  }};
}};
for (const id of ['1','1','2']) assert.ok(await enqueue(db,lead,'cliente',id,'Faço uma proposta'));
assert.equal(jobs.size,2);
assert.equal(await enqueue(db,lead,'corretor','3','Manda a tabela'),false);
console.log('Roteamento, objeções, propostas e fila da Taís verificados sem envio externo.');
