import assert from 'node:assert/strict';
import { flowCampaignTopic as topic, flowCampaignReply as reply, flowCampaignActive } from '../src/lib/flow-broker-campaign.ts';
import { guardPlantaoReply } from '../src/lib/whatsapp/plantaoReplyGuard.ts';
const NOW = Date.parse('2026-12-23T18:00:00Z');
const t = (text, last = '') => topic(text, last, NOW);
for (const q of ['A campanha do Flow ainda está valendo?', 'Tem bônus?', 'Qual a comissão do Flow?', 'é verdade os 20 mil?']) assert.equal(t(q), 'bonus', q);
for (const q of ['Qual a condição da 1802?', 'quanto está a 1802 à vista?', 'tem parcelado na 1802']) assert.equal(t(q), 'unit', q);
for (const q of ['Tem campanha no Alma?', 'Valor da 2103?', 'Bom dia', 'Me manda a planta da 1802', 'Meu cliente oferece R$ 700 mil à vista na 1802', 'Me manda a tabela do Flow']) assert.equal(t(q), null, q);
assert.equal(t('Sim, manda', reply('bonus', true)), 'unit'); assert.equal(t('Sim'), null);
for (const q of ['Consegue condição especial na 2103?', 'Tem outra unidade com condição parecida com a 1802?', 'Tem desconto na 601?']) assert.equal(t(q), 'study', q);
{ const turn = { reply: reply('study', true), handoff: true, attachment_ids: [], summary: '', next_action: '' };
  assert.ok(guardPlantaoReply({ turn, request: 'Consegue condição especial na 2103?', history: [] }).alert);
  assert.match(turn.reply, /valores proporcionais[\s\S]*passando seu pedido para a Taís/); }
// Prazo: vale todo o dia 15/01 em Brasília.
assert.equal(flowCampaignActive(Date.parse('2027-01-15T23:59:00-03:00')), true);
assert.equal(topic('campanha do Flow?', '', Date.parse('2027-01-16T00:00:00-03:00')), null);
// Contas de cada opção e do desconto.
assert.equal(350000 + Math.round(36 * 9416.67) + 2 * 50000, 789000);
assert.equal(250000 + 48 * 7000 + 4 * 35000 + 114000, 840000);
assert.equal(200000 + 80 * 3600 + 6 * 50000 + 198590, 986590);
assert.equal(986590 - 720000, 266590);
assert.doesNotMatch(reply('unit', false) + reply('bonus', false), /720\.000/);
// O texto oficial passa pela conferência do Plantão sem alteração nem alerta.
for (const topicName of ['bonus', 'unit']) for (const available of [true, false]) {
  const text = reply(topicName, available);
  const turn = { reply: text, handoff: false, attachment_ids: [], summary: '', next_action: '' };
  assert.equal(guardPlantaoReply({ turn, request: 'A campanha vale?', history: [] }).alert, null); assert.equal(turn.reply, text);
}
console.log('Campanha do Flow: prazo, valores, unidade disponível e perguntas verificados.');
