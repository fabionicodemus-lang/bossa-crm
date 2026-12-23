import { proposalSignal } from './sales-conversation';

/**
 * Campanha do Flow para corretores, informada por Fábio em 23/12/2026. Só o Plantão usa.
 * Os textos são fixos porque a trava de preços só libera valores da tabela: aqui a fonte é a
 * condição aprovada, enviada palavra por palavra, e ela se desliga sozinha no fim do prazo.
 */
const ENDS_AT = Date.parse('2027-01-16T00:00:00-03:00');
export const CAMPAIGN_UNIT = '1802';

const BONUS = 'A campanha do Flow vale até 15/01/2027: bônus de R$ 20.000 por unidade vendida, além da sua comissão normal de 5%. O bônus é pago quando a entrada do cliente for paga.';
const TERMS = 'Vale para todas as unidades à venda.';
const OTHERS = 'Nas outras unidades, podemos estudar condições parecidas com a da 1802, com valores proporcionais.';
const STUDY = 'Dá para estudar, sim. Nas outras unidades do Flow podemos montar uma condição parecida com a da 1802, com valores proporcionais. Me diz a unidade, quanto o cliente tem de entrada e em quantos meses ele quer pagar.';
const UNIT_TEASER = 'E a 1802 (62 m², 2 suítes) está com condição especial: de R$ 986.590 por R$ 720.000 à vista. Tem também opções parceladas, é só pedir.';
const UNIT_OPTIONS = [
  'Flow 1802, 62 m², 2 suítes. Tabela: R$ 986.590.',
  '*Opção 1: R$ 720.000 à vista*\nR$ 266.590 abaixo da tabela',
  '*Opção 2: R$ 789.000*\nEntrada de R$ 350.000\n36x de R$ 9.416,67\n2 reforços de R$ 50.000\nSem parcela nas chaves',
  '*Opção 3: R$ 840.000*\nEntrada de R$ 250.000\n48x de R$ 7.000\n4 reforços de R$ 35.000\nChaves de R$ 114.000',
  '*Opção 4: R$ 986.590*\nEntrada de R$ 200.000\n80x de R$ 3.600\n6 reforços anuais de R$ 50.000, o primeiro em junho de 2027\nChaves de R$ 198.590',
  'Condições válidas até 15/01/2027. Vendendo, você recebe 5% de comissão mais bônus de R$ 20.000, pago quando a entrada do cliente for paga.',
  OTHERS,
].join('\n\n');

function normalize(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR').replace(/\s+/g, ' ').trim();
}

export function flowCampaignActive(now = Date.now()) {
  return now < ENDS_AT;
}

export type FlowCampaignTopic = 'bonus' | 'unit' | 'study';

/** Reconhece a pergunta. Proposta de cliente e outros empreendimentos seguem o caminho normal. */
export function flowCampaignTopic(request: string, lastReply = '', now = Date.now()): FlowCampaignTopic | null {
  const s = normalize(request);
  if (!flowCampaignActive(now) || !s || proposalSignal(request)) return null;
  const flow = /\bflow\b/.test(s);
  if (!flow && /\b(?:alma|soul|seahouses)\b/.test(s)) return null;

  const units: string[] = s.replace(/r\$ ?[\d.,]+/g, ' ').match(/\b\d{3,4}\b/g) ?? [];
  const special = /\b(?:parecid\w*|semelhante|proporcional|condic\w* (?:especia\w*|diferenciad\w*|melhor\w*|igua\w*)|mesma condicao|desconto|campanha|promocao)\b/.test(s);
  const otherUnit = units.some((unit) => unit !== CAMPAIGN_UNIT) || /\b(?:outr[ao]s?|demais) (?:unidades?|apartamentos?|aptos?|opc\w*)\b/.test(s);
  if (otherUnit && special) return 'study';
  const price = /\b(?:condic\w*|valor\w*|preco|quanto|parcel\w*|pagamento|a vista|desconto|opc\w*|entrada|chaves|reforco\w*|campanha|oferta|promocao|tabela|disponivel)\b/.test(s);
  if (units.length === 1 && units.includes(CAMPAIGN_UNIT)) return price ? 'unit' : null;
  if (units.length) return null;

  // "Sim, manda" ou "e parcelado?" logo depois de a IA oferecer as opções da 1802.
  if (lastReply.includes(UNIT_TEASER)
    && /^(?:sim|quero|manda|mande|pode|claro|por favor|isso|ok)\b|\b(?:parcel\w*|opc\w*|condic\w*|pagamento)\b/.test(s)) return 'unit';

  if (/\b(?:campanha|bonus|premio|premiacao|promocao)\b/.test(s) || /\b20 ?(?:k|mil)\b/.test(s)) return 'bonus';
  return flow && /\bcomiss(?:ao|oes)\b/.test(s) ? 'bonus' : null;
}

/** A 1802 só é oferecida enquanto o CRM confirmar que está disponível. */
export function flowCampaignReply(topic: FlowCampaignTopic, unitAvailable: boolean) {
  if (topic === 'study') return STUDY;
  if (topic === 'unit') {
    return unitAvailable ? UNIT_OPTIONS : `A 1802 não aparece como disponível no sistema agora. ${BONUS} ${TERMS}`;
  }
  return [`${BONUS} ${TERMS}`, unitAvailable ? UNIT_TEASER : '', unitAvailable ? OTHERS : ''].filter(Boolean).join('\n\n');
}

export function flowCampaignGuidance() {
  return 'CAMPANHA VIGENTE DO FLOW (fonte válida deste turno, só para corretores): ' + BONUS + ' ' + TERMS
    + ' O sistema envia o texto oficial da campanha e das opções da 1802. Perguntas respondidas por esse texto não exigem handoff. ' + OTHERS + ' Nunca calcule nem informe esses valores proporcionais: quem fecha a condição é a Taís.';
}
