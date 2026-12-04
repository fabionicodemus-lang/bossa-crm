import assert from 'node:assert/strict';
import { POST as prepare } from '../../src/app/api/transmissoes/route.ts';
import { POST as send } from '../../src/app/api/transmissoes/[id]/send/route.ts';

// Exercise the real preparation and sending handlers, with only external adapters mocked.
globalThis.fetch = async () => { throw new Error('No network allowed in broadcast regression'); };
function fixture(channel = 'corretores') {
  const kind = channel === 'corretores' ? 'corretor' : 'cliente';
  const s = { sent: [], tables: {
    memberships: [{ user_id: 'user', organization_id: 'org', role: 'admin' }],
    whatsapp_templates: [{ id: 'template', organization_id: 'org', whatsapp_connection_id: 'channel', status: 'APPROVED', category: 'MARKETING', variable_count: 0, header_format: 'NONE', components: [], body_text: 'Mensagem sintética', name: 'test', language: 'pt_BR' }],
    whatsapp_connections: [{ id: 'channel', organization_id: 'org', channel, status: 'connected' }],
    leads: [], broadcasts: [], broadcast_recipients: [],
  }, channel: { id: 'channel', role: kind, status: 'connected' } };
  let seq = 0;
  s.db = {
    auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from(table) {
      let filters = [], offset = 0, end = Infinity, one = false, operation = 'select', values;
      const q = {
        select: () => q, order: () => q,
        eq(k,v) { filters.push(r => r[k] === v); return q; },
        is(k,v) { filters.push(r => r[k] == v); return q; },
        in(k,v) { filters.push(r => v.includes(r[k])); return q; },
        range(a,b) { offset = a; end = b + 1; return q; },
        limit(n) { end = n; return q; },
        single() { one = true; return q; }, maybeSingle() { one = true; return q; },
        insert(v) { operation = 'insert'; values = v; return q; },
        upsert(v) { operation = 'insert'; values = v; return q; },
        update(v) { operation = 'update'; values = v; return q; },
        delete() { operation = 'delete'; return q; },
        then(resolve, reject) {
          const rows = s.tables[table] ??= [];
          let matched = rows.filter(r => filters.every(f => f(r)));
          if (operation === 'insert') {
            matched = (Array.isArray(values) ? values : [values]).map(v => ({ id: `row-${++seq}`, ...v }));
            rows.push(...matched);
          } else if (operation === 'update') matched.forEach(r => Object.assign(r, values));
          else if (operation === 'delete') s.tables[table] = rows.filter(r => !matched.includes(r));
          matched = matched.slice(offset, end);
          return Promise.resolve({ data: structuredClone(one ? matched[0] ?? null : matched), error: null }).then(resolve,reject);
        },
      };
      return q;
    },
  };
  s.add = (id, extra = {}) => s.tables.leads.push({ id, organization_id: 'org', kind, phone: `554799${String(s.tables.leads.length).padStart(7, '0')}`, stage: 'novo_triagem', archived_at: null, opt_out: false, automation_paused: true, ai_enabled: false, owner_mode: 'human', metadata: {}, ...extra });
  s.prepare = () => prepare(new Request('https://example.invalid/api/transmissoes', { method: 'POST', body: JSON.stringify({ name: 'Teste', channel, stages: ['novo_triagem'], templateId: 'template', variableMappings: [] }) }));
  s.send = id => send(new Request('https://example.invalid/send', { method: 'POST' }), { params: Promise.resolve({ id }) });
  globalThis.broadcastTest = s;
  return s;
}
let s = fixture();
for (let i = 0; i < 105; i++) s.add(`broker-${i}`);
s.add('duplicate', { phone: s.tables.leads[0].phone });
s.add('optout', { opt_out: true });
s.add('no-phone', { phone: null });
s.add('archived', { archived_at: '2026-01-01' });
s.add('other-org', { organization_id: 'other' });
s.add('not-broker', { metadata: { plantao_triage_status: 'not_broker' } });
const before = structuredClone(s.tables.leads);
let response = await s.prepare();
assert.equal(response.status, 200);
let result = await response.json();
assert.equal(result.eligible, 105, 'all pages of paused brokers are eligible');
assert.equal(s.sent.length, 0, 'preparation must never dispatch');
assert.equal(result.broadcast.status, 'ready');
assert.deepEqual(s.tables.leads, before, 'preparation must not resume the AI');
const id = result.broadcast.id;
s.tables.leads[0].opt_out = true; // Revoked after the draft was prepared.
s.tables.leads[1].metadata = { plantao_triage_status: 'not_broker' };
response = await s.send(id);
assert.equal(response.status, 200);
response = await s.send(id); // Complete the second queue page.
assert.equal(response.status, 200);
assert.equal(s.sent.length, 103);
assert.equal(new Set(s.sent.map(m => m.to)).size, 103);
assert(s.tables.leads.every(l => l.automation_paused && !l.ai_enabled && l.owner_mode === 'human'));
assert.equal(s.tables.broadcast_recipients.filter(r => r.status === 'skipped').length, 2);
assert.equal((await s.send(id)).status, 409, 'completed campaign cannot be sent twice');

s = fixture('clientes');
s.add('paused-client');
assert.equal((await s.prepare()).status, 409, 'client pause behavior is unchanged');
s.add('active-client', { automation_paused: false });
result = await (await s.prepare()).json();
assert.equal(result.eligible, 1);
s.tables.leads[1].automation_paused = true;
assert.equal((await s.send(result.broadcast.id)).status, 200);
assert.equal(s.sent.length, 0, 'client paused after preparation remains blocked');
console.log('PASS: 105 paused brokers; pagination, opt-out revalidation, identity, duplicates, archived and tenant exclusion; no AI resume or send during preparation; client pauses preserved.');
