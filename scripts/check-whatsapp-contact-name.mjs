import assert from 'node:assert/strict';
import { inboundContactNameUpdate } from '../src/lib/whatsapp/contactName.ts';

const known = { name: 'Marina Oliveira', phone: '5547999990000' };
const corruptingMessages = [
  'Justo eu que sou ciumenta',
  'Sou corretor',
  'Sou sim',
  'Sou do Soul 1401',
  'Sou o assistente virtual. Como posso ajudar?',
  'Sou especialista em investimentos imobiliários',
  'Deixa só eu editar tudo aqui e lhe mando assim que puder',
  'Ainda mais que aqui é alta temporada',
  'Aqui é a de alumínio simples.',
  'Não sou corretor, me chamo Bruno',
  'No soy inversionista',
  "I'm interested in an apartment",
  'I am a broker',
  'A cliente me disse: meu nome é Ana',
];

for (const message of corruptingMessages) {
  assert.deepEqual(inboundContactNameUpdate(known, 'Outro perfil', message), {}, message);
  assert.deepEqual(inboundContactNameUpdate({ name: known.phone, phone: known.phone }, '', message), {}, message);
}

// A valid existing name must never be included in a webhook update, so a stale
// webhook cannot write an old name back over a simultaneous human correction.
for (const name of [known.name, 'Lead Imóveis', 'marina', 'Maria D’Ávila']) {
  const update = inboundContactNameUpdate({ name, phone: known.phone }, 'Perfil diferente', 'Me chamo João');
  assert.deepEqual(update, {});
  assert.equal({ name: 'Nome corrigido pela equipe', ...update }.name, 'Nome corrigido pela equipe');
}

for (const name of [null, '', 'Lead', 'Lead 123', known.phone, '+55 (47) 99999-0000']) {
  const lead = { name, phone: known.phone };
  assert.deepEqual(inboundContactNameUpdate(lead, 'Marina Oliveira', 'Bom dia'), { name: 'Marina Oliveira' });
  assert.deepEqual(inboundContactNameUpdate(lead, '', 'Me chamo João'), { name: 'João' });
  assert.deepEqual(inboundContactNameUpdate(lead, '', 'Oi, meu nome é Ana. Gostaria de uma planta.'), { name: 'Ana' });
  assert.deepEqual(inboundContactNameUpdate(lead, '', 'Hola, me llamo María'), { name: 'María' });
  assert.deepEqual(inboundContactNameUpdate(lead, '', 'My name is Anne-Marie'), { name: 'Anne-Marie' });
  assert.deepEqual(inboundContactNameUpdate(lead, known.phone, 'Bom dia'), {});
  assert.deepEqual(inboundContactNameUpdate({ ...lead, metadata: { contact_name_manually_confirmed: true } }, 'Perfil', 'Me chamo João'), {});
}

console.log('WhatsApp contact names: existing names preserved, conversational phrases rejected, explicit introductions and profile fallback passed.');
