import assert from 'node:assert/strict';
import { handleMixedPlantaoConversation } from '../src/lib/whatsapp/plantaoMixedRouting.ts';
import { isCurrentBrokerPriceTable, requestedBrokerPriceTables } from '../src/lib/ai-file-ranking.ts';
import { makeDb } from './nara-cadence/fakedb.mjs';
import { sent } from './nara-cadence/stubs/cs.mjs';
import { queueBrokerAfterHoursAlert } from '../src/lib/whatsapp/brokerAfterHoursAlert.ts';
import { brokerBurstStart, understandInboundMedia } from '../src/lib/whatsapp/aiMediaUnderstanding.ts';
import { matchesBrokerVideo } from '../src/lib/ai-file-ranking.ts';
import { salesGuidance } from '../src/lib/sales-conversation.ts';

globalThis.NOW = Date.now();

function fixture(mode, body, { kind = 'geral', active = true, metadata = {} } = {}) {
  sent.length = 0;
  const lead = { id: 'lead', organization_id: 'org', kind, metadata };
  const tables = {
    ai_agent_configs: [{ organization_id: 'org', agent: 'plantao', active }],
    leads: [lead],
    messages: [{ id: 'incoming', body }],
  };
  const admin = makeDb(tables);
  admin.rpc = async () => ({ data: true, error: null });
  const args = {
    admin, lead, sourceMessageId: 'incoming',
    channel: { id: 'channel', organization_id: 'org', role: 'corretor', routing_mode: mode,
      legacy_connection_id: mode === 'mixed_plantao' ? 'legacy' : null },
    conversation: { id: 'conversation', contact_wa_id: '15550100001' },
  };
  return { tables, run: () => handleMixedPlantaoConversation(args) };
}

for (const mode of ['mixed_plantao', 'direct_role']) {
  const known = fixture(mode, 'Me envia a tabela do Flow?', { kind: 'corretor' });
  assert.equal((await known.run()).handled, false);
  const general = fixture(mode, 'Não sou!', { metadata: { plantao_triage_status: 'awaiting_broker_answer' } });
  await general.run();
  assert.equal(general.tables.leads[0].metadata.plantao_triage_status, 'not_broker');
  general.tables.whatsapp_messages[0]['payload->>routing_reason'] = 'general_not_broker';
  general.tables.messages[0].body = 'Minha ideia seria uma permuta de um imóvel.';
  await general.run();
  assert.equal(sent.length, 1);
  assert.equal(general.tables.lead_tasks.length, 1);
  assert.equal(general.tables.leads[0].metadata.plantao_triage_answer, 'Não sou!');
  const off = fixture(mode, 'Quero a planta do duplex', { kind: 'corretor', active: false });
  assert.equal((await off.run()).handled, true);
  assert.equal(sent.length, 0);

  const triage = fixture(mode, 'Oi!');
  await triage.run();
  const outbound = triage.tables.messages.find((row) => row.direction === 'out');
  assert.equal(outbound.whatsapp_channel_id, 'channel');
  assert.equal(outbound.whatsapp_connection_id, mode === 'mixed_plantao' ? 'legacy' : null);
  assert.equal(sent.length, 1);
  // O adaptador de teste usa chaves literais para filtros JSON do PostgREST.
  triage.tables.whatsapp_messages[0]['payload->>routing_reason'] = 'broker_question_first';
  triage.tables.leads[0].metadata = {};
  triage.tables.messages[0].raw_payload = { type: 'sticker' };
  await triage.run();
  assert.equal(sent.length, 1);
  triage.tables.messages[0].raw_payload = { type: 'text' };
  await triage.run();
  assert.equal(sent.length, 1);
  assert.equal(triage.tables.lead_tasks.length, 1);

  triage.tables.messages[0].body = 'Estou apresentando para um cliente. Tem planta do duplex?';
  const result = await triage.run();
  assert.equal(result.promotedToBroker, true);
  assert.equal(triage.tables.leads[0].kind, 'corretor');
  assert.equal(sent.length, 1);
}

for (const mode of ['mixed_plantao', 'direct_role']) {
  const takeover = fixture(mode, 'Sou corretor', { metadata: { whatsapp_manual_takeover: true } });
  takeover.tables.leads[0].automation_paused = true;
  assert.equal((await takeover.run()).handled, true);
  assert.equal(takeover.tables.leads[0].kind, 'geral');
  assert.equal(sent.length, 0);
}

const video = {category:'video', title:'Flow', original_name:'tour.mp4'};
const request = 'Manda o vídeo do Flow 1802 com entrada de 400 mil';
assert.equal(matchesBrokerVideo(video, request), false);
assert.equal(matchesBrokerVideo({...video,title:'Flow 1702'}, request), false);
assert.equal(matchesBrokerVideo({...video,title:'Alma 1802'}, request), false);
assert.equal(matchesBrokerVideo({...video,title:'Flow 1802'}, request), true);
assert.equal(matchesBrokerVideo(video, 'Manda o vídeo do Flow'), true);
assert.match(salesGuidance('corretor'), /alternativa vigente/);
assert.match(salesGuidance('corretor'), /frase curta pronta/);
assert.doesNotMatch(salesGuidance('cliente'), /frase curta pronta/);

const rows = ['in','out','in','in','in'].map((direction,i) => ({
  direction, created_at: new Date(NOW + i * 1000).toISOString()
}));
assert.equal(brokerBurstStart(rows,4),2);
rows[4].created_at = new Date(NOW + 360000).toISOString();
assert.equal(brokerBurstStart(rows,4),4);
const cached = raw_payload => understandInboundMedia({row:{raw_payload}});
const first = await cached({type:'audio',bossa_transcription:'Flow 1802, condição especial'});
const second = await cached({type:'audio',bossa_ai_understanding:'400 mil de entrada'});
assert.equal(await cached({type:'image',bossa_ai_understanding:'Planta'}),'Planta');
const jobs = {ai_agent_configs:[{organization_id:'org',agent:'plantao',active:true}]};
const alert = (lastUserMessage,brokerRequest=lastUserMessage,sourceMessageId='a') => queueBrokerAfterHoursAlert({
  admin:makeDb(jobs),organizationId:'org',lead:{kind:'corretor',id:'l',organization_id:'org'},
  turn:{},decision:{handoffRequired:true},sourceMessageId,lastUserMessage,brokerRequest
});
await alert(second,first + '\n' + second);
await alert(second,first + '\n' + second);
assert.equal(jobs.broker_after_hours_alert_jobs.length,1);
assert.equal(jobs.broker_after_hours_alert_jobs[0].alert_key,'review:a');
assert.match(jobs.broker_after_hours_alert_jobs[0].summary,/Flow 1802.*400 mil/);
for (const question of ['Simula uma proposta no Soul com 200 mil de entrada e 100x',
  'Recebi a contraproposta da Bossa de 750 mil', 'Proposta comercial de limpeza']) {
  assert.equal((await alert(question)).queued,false);
}
await alert('Meu cliente oferece 750 mil à vista',undefined,'b');
assert.equal(jobs.broker_after_hours_alert_jobs[1].alert_key,'offer:b');
await alert('Vi a simulação. Segue a proposta do cliente de R$ 720 mil',undefined,'c');
assert.equal(jobs.broker_after_hours_alert_jobs[2].alert_key,'offer:c');

const november = { category: 'tabela', version_label: 'Novembro', valid_from: '2026-11-01T03:00:00Z', valid_until: '2026-12-01T02:59:59Z' };
const testDate = Date.parse('2026-11-23T22:00:00Z');
assert.equal(isCurrentBrokerPriceTable(november, testDate), true);
for (const fields of [{ valid_until: null }, { version_label: ' ' }, { valid_from: 'invalid' },
  { valid_from: '2026-12-01T03:00:00Z' }, { valid_until: '2026-11-01T03:00:00Z' }]) {
  assert.equal(isCurrentBrokerPriceTable({ ...november, ...fields }, testDate), false);
}

const catalog = ['Flow Aptos', 'Alma Seahouses'].map((name) => ({
  ...november, id: name, title: 'Tabela de vendas · ' + name, version_label: 'Novembro 2026',
}));
const selectTables = (text, files = catalog) => requestedBrokerPriceTables(files, text, testDate).map((file) => file.id);
assert.deepEqual(selectTables('Teste do plantão: sou corretor e gostaria da tabela do Flow'), ['Flow Aptos']);
assert.deepEqual(selectTables('Sou corretor. Pode me enviar as tabelas em PDF de novembro do Flow Aptos e do Alma Seahouses?'),
  ['Flow Aptos', 'Alma Seahouses']);
for (const text of ['Não quero a tabela do Flow', 'Tabela do Flow e planta do duplex', 'Tabela de outubro do Flow',
  'Me passa a tabela?', 'A tabela do Alma tem a unidade 2101?', 'Quanto custa a tabela do Flow?']) {
  assert.deepEqual(selectTables(text), []);
}
assert.deepEqual(selectTables('Tabelas Flow e Alma', [catalog[0]]), []);
assert.deepEqual(selectTables('Tabela Flow', [catalog[0], catalog[0]]), []);

const manual = fixture('mixed_plantao', 'Estou apresentando para um cliente', {
  metadata: { contact_kind_manually_confirmed: 'geral' },
});
assert.equal((await manual.run()).handled, true);
assert.equal(manual.tables.leads[0].kind, 'geral');
assert.equal(sent.length, 0);
console.log('Plantão validado nos dois canais, com triagem, horários e registro do envio.');
