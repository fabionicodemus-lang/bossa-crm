// Plantão: resposta conclusiva para o corretor e chamada de uma pessoa. Banco em memória; nenhum envio real.
import assert from 'node:assert/strict';
import { makeDb } from '../nara-cadence/fakedb.mjs';
import { guardPlantaoReply, asksForPerson, brokerFrustrated } from '../../src/lib/whatsapp/plantaoReplyGuard.ts';
import { queueBrokerAfterHoursAlert } from '../../src/lib/whatsapp/brokerAfterHoursAlert.ts';
import { queueUnansweredBackups } from '../../src/lib/whatsapp/plantaoAlertBackup.ts';
import { naraReplyNeedsCommercialProtection } from '../../src/lib/nara-commercial-guard.ts';

const MIN = 60_000;
const NOW = Date.parse('2026-12-23T15:46:00Z');
globalThis.NOW = NOW;
const at = (m) => new Date(NOW + m * MIN).toISOString();
const say = (reply, request, history = [], extra = {}) => {
  const turn = { reply, handoff: false, attachment_ids: [], summary: 'Campanha do Flow.', next_action: '', ...extra };
  return { turn, ...guardPlantaoReply({ turn, request, history, now: NOW }) };
};
const AWAY = /@|e-?mail|desculpa pela|frustra/i;

// Conversa real de 23/12, mensagem a mensagem.
const history = [];
let r = say('Sim, Fulana. A Taís pode te responder sobre a campanha do Flow. Você pode pedir para falar com ela pelo e-mail contato@exemplo.com.br.', 'A campanha do Flow ainda está valendo?');
assert.ok(r.alert); assert.equal(r.alert.repeat, false); assert.equal(r.turn.handoff, true);
assert.doesNotMatch(r.turn.reply, AWAY); assert.match(r.turn.reply, /^Estou passando seu pedido para a Taís agora/);
history.push({ direction: 'out', sender_kind: 'ia', body: r.turn.reply, created_at: at(-3) });
r = say('Desculpa pela dificuldade. Entendo a frustração de ter que procurar outro canal pra tirar essa dúvida.', 'Meu Deus, não tem como, obrigada 🙏', history);
assert.equal(r.alert.repeat, true); assert.match(r.turn.reply, /^Reforcei seu pedido/); assert.doesNotMatch(r.turn.reply, AWAY);
history.push({ direction: 'out', sender_kind: 'ia', body: r.turn.reply, created_at: at(-2) });
r = say('Você não precisa sair do WhatsApp: vou chamar a Taís agora.', 'Estou com cliente aqui e preciso mandar um e mail pra conseguir informações, com essas IAs vão perder mtas vendas', history);
assert.equal(r.turn.reply, '', 'não repete um terceiro aviso'); assert.match(r.alert.reason, /URGENTE/);
// Uma pessoa respondeu depois: o próximo pedido recebe aviso novo.
history.push({ direction: 'out', sender_kind: 'humano', body: 'Oi', created_at: at(-1) });
assert.match(say('Vou verificar com a equipe.', 'E a comissão da campanha?', history).turn.reply, /^Estou passando/);

// Resposta útil é preservada; valores com ponto não são cortados.
r = say('A unidade 802 tem 2 suítes e sai por R$ 1.250.000,00 na tabela. Vou confirmar a campanha com a Taís.', 'Qual o valor da 802 e tem campanha?');
assert.match(r.turn.reply, /R\$ 1\.250\.000,00 na tabela\.\n\nEstou passando/); assert.doesNotMatch(r.turn.reply, /Vou confirmar/);

// Rotina continua com o Plantão, sem alerta e sem alterar o texto.
for (const [reply, request] of [
  ['Segue a tabela solicitada em PDF.', 'Oi Taís, me manda a tabela do Flow'],
  ['A comissão padrão é de 5% sobre o valor da venda.', 'Qual a comissão?'],
  ['Sim, a gente negocia. O valor final é fechado com a Taís quando houver cliente.', 'Aceita desconto?'],
  ['Não temos unidade de 3 suítes no Flow. Temos opções de 2 suítes.', 'Tem 3 suítes?'],
  ['Desculpa a demora! O Flow entrega em novembro de 2027 e o Alma em julho de 2030.', 'Quando entrega?'],
  ['O e-mail é contato@exemplo.com.br.', 'Qual o e-mail para enviar documentos?'],
  ['Vou te passar os detalhes: são 57 unidades no Flow.', 'Quantas unidades?'],
]) {
  r = say(reply, request); assert.equal(r.alert, null, request); assert.equal(r.turn.reply, reply); assert.equal(r.turn.handoff, false);
}
for (const text of ['Queria falar com a Taís', 'Chama a Tais por favor', 'quero falar com alguém', 'Pode me ligar?']) assert.ok(asksForPerson(text), text);
for (const text of ['Taís, pode me mandar o book?', 'não precisa chamar a Taís', 'Bom dia Taís']) assert.equal(asksForPerson(text), false, text);
for (const text of ['Meu Deus que lindo', 'Não tem como melhorar a entrada?', 'eu ia perguntar da obra', 'não tem como parcelar em 60']) assert.equal(brokerFrustrated(text), false, text);
// O modelo pediu passagem e tem arquivo: o material sai junto do aviso.
r = say('', 'Tenho cliente, manda a planta', [], { handoff: true, attachment_ids: ['a'] }); assert.match(r.turn.reply, /Estou passando/);
assert.equal(naraReplyNeedsCommercialProtection(r.turn.reply), false);

// Fila: primeiro a Taís; insistência chama também a segunda responsável; repetição não duplica.
const lead = { id: 'lead', organization_id: 'org', kind: 'corretor', name: 'Fulana', phone: '000', owner_mode: 'ai' };
const tables = { broker_after_hours_alert_jobs: [], leads: [lead], messages: [], client_handoff_settings: [{ organization_id: 'org', secondary_owner_alert_phone: '111' }] };
const admin = makeDb(tables);
const queue = (alert) => queueBrokerAfterHoursAlert({ admin, organizationId: 'org', lead, turn: { summary: 'x' }, decision: {}, lastUserMessage: alert.request, sourceMessageId: 'm', humanAlert: alert });
const first = { reason: 'Pergunta', request: 'A campanha vale para material do Flow?', repeat: false };
assert.equal((await queue(first)).queued, true); await queue(first);
const jobs = tables.broker_after_hours_alert_jobs;
assert.equal(jobs.length, 1); assert.match(jobs[0].alert_key, /^human:/); assert.match(jobs[0].summary, /campanha vale/);

// Sem resposta: nada antes de 10 minutos, um aviso depois, nenhum repetido.
Object.assign(jobs[0], { status: 'sent', created_at: at(0) });
assert.equal(await queueUnansweredBackups(admin, NOW + 9 * MIN), 0);
tables.messages.push({ id: 'h', lead_id: 'lead', direction: 'out', sender_kind: 'humano', created_at: at(5) });
assert.equal(await queueUnansweredBackups(admin, NOW + 11 * MIN), 0, 'Taís respondeu');
tables.messages.length = 0;
jobs[0].created_at = '2026-12-24T01:00:00.000Z';
assert.equal(await queueUnansweredBackups(admin, Date.parse('2026-12-24T01:20:00Z')), 0, '22h20');
jobs[0].created_at = at(0);
assert.equal(await queueUnansweredBackups(admin, NOW + 11 * MIN), 1);
assert.equal(await queueUnansweredBackups(admin, NOW + 12 * MIN), 0);
assert.match(jobs[1].alert_key, /^backup:/);
await queue({ ...first, repeat: true });
assert.equal(jobs.filter((j) => j.alert_key.startsWith('human2:')).length, 1);
assert.equal(jobs.filter((j) => j.alert_key.startsWith('backup:')).length, 1);
jobs.push({ id: 'p', organization_id: 'org', lead_id: 'lead', alert_key: 'offer:z', reason: 'Plantão · possível proposta', status: 'sent', created_at: at(0) },
  { id: 'n', organization_id: 'org', lead_id: 'lead', alert_key: 'offer:n', reason: 'Nara · possível proposta', status: 'sent', created_at: at(0) });
assert.equal(await queueUnansweredBackups(admin, NOW + 13 * MIN), 1, 'proposta de corretor sem resposta');
assert.ok(jobs.some((j) => j.alert_key === 'backup:offer:z'));
console.log('Plantão: resposta conclusiva, aviso único e chamada da segunda responsável verificados.');
