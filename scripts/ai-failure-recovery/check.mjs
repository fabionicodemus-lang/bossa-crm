// Falhas da IA, resgate de corretores e teto das análises internas. Banco em memória; nenhum envio real.
import assert from 'node:assert/strict';
import { makeDb } from '../nara-cadence/fakedb.mjs';
import { recoverAiFailures } from '../../src/lib/whatsapp/aiFailureRecovery.ts';
import { handleAiFailure, resolveAiChannelFailure } from '../../src/lib/whatsapp/aiFailure.ts';
import { AiBudgetError, reserveAiBudget } from '../../src/lib/ai-budget.ts';
import { generateAiTurn } from '../../src/lib/ai.ts';

const MIN = 60_000;
const NOW = Date.parse('2026-12-21T15:00:00Z'); // segunda, 12h em Brasília
globalThis.NOW = NOW;
const at = (minutes) => new Date(NOW + minutes * MIN).toISOString();

function fixture(overrides = {}, extraMessages = [], config = { active: true }) {
  globalThis.PROCESSED = [];
  const tables = {
    leads: [{ id: 'lead', organization_id: 'org', kind: 'corretor', phone: '5547999990000', stage: 'passagem_pendente',
      owner_mode: 'human', owner_id: null, ai_enabled: false, automation_paused: true, opt_out: false, archived_at: null,
      next_action_type: 'falha_ia', last_inbound_at: at(-11), ...overrides,
      metadata: { ai_last_error_at: at(-10), ai_failure_previous_stage: 'qualificacao_ia', ...overrides.metadata } }],
    messages: [{ id: 'in', lead_id: 'lead', direction: 'in', sender_kind: 'lead', body: 'Tem planta?', created_at: at(-11),
      whatsapp_conversation_id: 'conv', whatsapp_channel_id: 'channel' }, ...extraMessages],
    whatsapp_conversations: [{ id: 'conv', lead_id: 'lead', window_expires_at: new Date(Date.now() + 3_600_000).toISOString() }],
    ai_agent_configs: [{ organization_id: 'org', agent: 'plantao', ...config }],
  };
  return { tables, lead: tables.leads[0], run: (now = NOW) => recoverAiFailures(makeDb(tables), now) };
}

// Retoma a mensagem pendente e devolve a etapa anterior.
let f = fixture();
assert.equal((await f.run()).attempted, 1);
assert.deepEqual(globalThis.PROCESSED, ['in']);
assert.equal(f.lead.stage, 'qualificacao_ia');
assert.equal(f.lead.ai_enabled, true);
assert.equal(f.lead.metadata.ai_recovery.attempts, 1);

// Contatos presos por falhas antigas, sem etapa salva, também voltam.
f = fixture({ metadata: { ai_failure_previous_stage: undefined } });
await f.run(); assert.equal(f.lead.stage, 'nutricao_ativa');

// Negociação retomada pela pausa de 30 minutos não regride de etapa.
f = fixture({ metadata: { ai_failure_previous_stage: 'proposta_negociacao', ai_failure_previous_pause_until: at(-60) } });
await f.run(); assert.equal(f.lead.stage, 'proposta_negociacao'); assert.equal(f.lead.plantao_human_pause_until, at(-60));

// Limites: espera inicial, espera longa na segunda tentativa e no máximo duas por mensagem.
const tried = (attempts, minutes) => fixture({ last_inbound_at: at(minutes - 1), metadata: { ai_last_error_at: at(minutes),
  ai_recovery: { source_message_id: 'in', attempts } } });
for (const [label, item, expected] of [
  ['cedo demais', fixture({ metadata: { ai_last_error_at: at(-2) } }), 0],
  ['segunda antes de 4h', tried(1, -60), 0], ['segunda após 4h', tried(1, -241), 1], ['teto atingido', tried(2, -900), 0],
  ['Plantão desligado', fixture({}, [], { active: false }), 0],
  ['opt-out', fixture({ opt_out: true }), 0],
  ['pausa manual', fixture({ next_action_type: 'followup_humano' }), 0],
  ['já respondido', fixture({}, [{ id: 'o', lead_id: 'lead', direction: 'out', sender_kind: 'ia', created_at: at(-10.5), whatsapp_conversation_id: 'conv' }]), 0],
]) {
  assert.equal((await item.run()).attempted, expected, label);
}
// Cliente da Nara não recebe retomada de madrugada.
f = fixture({ kind: 'cliente', last_inbound_at: at(-11) });
assert.equal((await f.run(Date.parse('2026-12-22T05:00:00Z'))).attempted, 0);

// Pessoa respondeu: não reprocessa e libera a pausa normal de 30 minutos.
f = fixture({}, [{ id: 'h', lead_id: 'lead', direction: 'out', sender_kind: 'humano', created_at: at(-5), whatsapp_conversation_id: 'conv' }]);
assert.deepEqual(await f.run(), { released_to_human: 1, attempted: 0, failed: 0 });
assert.equal(f.lead.next_action_type, 'followup_humano');
assert.equal(f.lead.automation_paused, true);

// A falha nasce com responsável e aviso; o sucesso encerra os dois, e nova falha reabre o aviso.
const tables = { leads: [{ id: 'lead', organization_id: 'org', kind: 'cliente', name: 'Teste', phone: '5547999990000', stage: 'nutricao_ativa', owner_id: null, metadata: {} }],
  client_handoff_settings: [{ organization_id: 'org', enabled: true, primary_owner_user_id: 'tais' }] };
const admin = makeDb(tables);
const channel = { id: 'channel', organization_id: 'org', label: 'Clientes' };
const fail = () => handleAiFailure({ admin, channel, conversation: { id: 'conv', window_expires_at: at(60) }, lead: structuredClone(tables.leads[0]), error: new Error('x') });
await fail();
const task = tables.lead_tasks.find((row) => row.dedupe_key === 'system:ai-failure');
assert.equal(task.assigned_to, 'tais'); assert.equal(task.assigned_mode, 'human');
assert.equal(tables.leads[0].metadata.ai_failure_previous_stage, 'nutricao_ativa');
const alert = tables.broker_after_hours_alert_jobs[0];
assert.equal(alert.status, 'queued'); assert.ok(Date.parse(alert.updated_at) > Date.now() + 9 * MIN);
await resolveAiChannelFailure({ admin, channel, lead: structuredClone(tables.leads[0]), succeededAt: at(0) });
assert.equal(task.status, 'completed'); assert.equal(alert.status, 'cancelled');
assert.equal(tables.leads[0].metadata.ai_attention_required, false);
await fail();
assert.equal(tables.broker_after_hours_alert_jobs.length, 1); assert.equal(alert.status, 'queued');

// Análises internas param em 40% do limite; atendimento segue usando o restante.
const budget = (used) => { const db = makeDb({ ai_budget_settings: [{ organization_id: 'org', daily_limit_usd: 1 }] });
  db.rpc = async (fn) => ({ error: null, data: fn === 'ai_budget_usage' ? [{ area: 'analise_corretores', cost_usd: used }, { area: 'nara', cost_usd: 0.3 }] : 'reserva' }); return db; };
assert.equal(await reserveAiBudget(budget(0.3), 'org', 'analise_corretores', 'x', 'm', 0.05), 'reserva');
await assert.rejects(reserveAiBudget(budget(0.38), 'org', 'inteligencia_comercial', 'x', 'm', 0.05), AiBudgetError);
assert.equal(await reserveAiBudget(budget(0.38), 'org', 'nara', 'x', 'm', 0.05), 'reserva');

// Resumo que estoura o limite não derruba a resposta; saldo curto desce para o modelo mais barato.
process.env.OPENAI_API_KEY = 'test';
const models = [];
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/input_tokens')) return Response.json({ input_tokens: 1000 });
  const body = JSON.parse(init.body);
  if (!body.text.format) return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
  models.push(body.model);
  return Response.json({ status: 'completed', model: body.model, output: [{ content: [{ type: 'output_text', text: JSON.stringify({
    reply: 'Claro, te ajudo com isso.', classification: 'ativo', score: 50, stage: 'n1', summary: '', next_action: '', handoff: false,
    attachment_ids: [], extracted: {} }) }] }] });
};
const history = Array.from({ length: 41 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Mensagem ${i}` }));
const lead = { id: 'lead', organization_id: 'org', kind: 'corretor', name: 'Teste', stage: 'qualificacao_ia', metadata: {} };
assert.equal((await generateAiTurn(lead, history)).reply, 'Claro, te ajudo com isso.');
models.length = 0;
const onlyCheap = async (spec, send) => { if (spec.model.includes('astra')) throw new AiBudgetError('saldo'); return send(); };
await generateAiTurn(lead, [{ role: 'user', content: 'Meu cliente quer fazer uma proposta de 900 mil' }], { liveSales: true, budget: onlyCheap });
assert.equal(models.length, 1); assert.ok(!models[0].includes('astra'));
await assert.rejects(generateAiTurn(lead, [{ role: 'user', content: 'Oi, tudo bem?' }], { liveSales: true, budget: async () => { throw new AiBudgetError('saldo'); } }), AiBudgetError);

// Corretor quieto há 3 dias fica com o Plantão; quem já estava preso volta; cliente continua escalando.
process.env.CRON_SECRET = 'test';
const old = new Date(Date.now() - 4 * 86_400_000).toISOString();
const base = { organization_id: 'org', stage: 'nutricao_ativa', owner_mode: 'ai', owner_id: null, ai_enabled: true, automation_paused: false, opt_out: false,
  archived_at: null, metadata: {}, last_outbound_at: old, last_inbound_at: new Date(Date.parse(old) - MIN).toISOString(), updated_at: old };
const stuck = { ...base, kind: 'corretor', stage: 'humano_ativo', owner_mode: 'human', owner_id: 'cintia', ai_enabled: false,
  next_action_type: 'resgate_sem_resposta_3d', handoff_requested_at: old, handoff_accepted_at: null };
const world = { leads: [{ ...base, id: 'corretor', kind: 'corretor' }, { ...base, id: 'cliente', kind: 'cliente' }, { ...stuck, id: 'preso' },
  { ...stuck, id: 'atendido', last_human_activity_at: new Date(Date.parse(old) + 86_400_000).toISOString() }],
  lead_tasks: ['corretor', 'cliente'].map((id) => ({ id: `t-${id}`, lead_id: id, assigned_mode: 'ai', assigned_to: null, status: 'pending', created_at: old })),
  memberships: [{ organization_id: 'org', user_id: 'cintia', role: 'comercial', profiles: { full_name: 'Cíntia' } }] };
globalThis.TEST_ADMIN = makeDb(world);
const { GET } = await import('../../src/app/api/automation/followup/route.ts');
const result = await GET(new Request('http://localhost', { headers: { authorization: 'Bearer test' } }));
const stage = Object.fromEntries(world.leads.map((row) => [row.id, row.stage]));
assert.deepEqual(stage, { corretor: 'nutricao_ativa', cliente: 'humano_ativo', preso: 'nutricao_ativa', atendido: 'humano_ativo' });
assert.equal(world.leads[2].owner_id, null); assert.equal(world.leads[2].ai_enabled, true);
assert.equal(result.body.brokers_returned, 1); assert.equal(result.body.ai_no_reply_escalated, 1);

console.log('PASS: retomada após falha da IA, responsável e aviso, reserva de orçamento, resumo tolerante e resgate de corretores.');
