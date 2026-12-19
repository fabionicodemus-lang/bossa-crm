import assert from 'node:assert/strict';
import { webReplyUrl } from '../src/lib/whatsapp/webHandoff.ts';
import { isCustomerServiceWindowOpen } from '../src/lib/whatsapp/window.ts';

const channel = { status: 'connected', connection_mode: 'coexistence' };
const lead = {
  kind: 'corretor', owner_mode: 'ai', ai_enabled: true,
  phone: '+1 (202) 555-0100', opt_out: false, archived_at: null,
};
const example = { scope: 'commercial', channel, lead, contactWaId: '12025550100' };
const url = webReplyUrl(example);
assert.equal(url, 'https://web.whatsapp.com/send?phone=12025550100');
assert.equal(webReplyUrl({ ...example, lead: { ...lead, owner_mode: 'human' } }), url);
for (const change of [
  { scope: 'ai' },
  { channel: null },
  { channel: { ...channel, status: 'disconnected' } },
  { channel: { ...channel, connection_mode: 'api_only' } },
  { lead: null },
  { lead: { ...lead, phone: null } },
  { lead: { ...lead, opt_out: true } },
  { lead: { ...lead, opt_out: undefined } },
  { lead: { ...lead, archived_at: '2026-12-01' } },
  { lead: { ...lead, kind: 'cliente' } },
  { contactWaId: '12025550101' },
  { contactWaId: '12025550100&text=unsafe' },
  { contactWaId: '12025550100@g.us' },
  { contactWaId: '' },
]) assert.equal(webReplyUrl({ ...example, ...change }), null, JSON.stringify(change));

const expires = '2026-12-19T11:30:43-03:00';
assert.equal(isCustomerServiceWindowOpen(expires, Date.parse(expires) - 1), true);
assert.equal(isCustomerServiceWindowOpen(expires, Date.parse(expires)), false);
assert.equal(isCustomerServiceWindowOpen(null), false);
console.log('WhatsApp Web — elegibilidade, destinatário e janela verificados.');
