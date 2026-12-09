import { enterpriseInFocus, financialNegotiationIntent, explicitHumanRequest, purchaseIntent } from './nara-conversation-signals';
import { naraConversationLanguage } from './nara-language';
import { isAssistedSaleSignal, isBrokerRoutingSignal, isCurrentCustomerSignal } from './nara-contact-routing';

type Message = { role: 'user' | 'assistant'; content: string };
function norm(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

/** Site tracking references identify the click, not an apartment or a price request. */
export function withoutSiteReference(value: string): string {
  return value.replace(/\(?\bref\s*[.:#]\s*[a-z0-9_-]+\)?/gi, '').trim();
}

/** A request to discover the project is different from asking for stock or a quote. */
export function isNaraDevelopmentOverviewRequest(message: string): boolean {
  const value = norm(withoutSiteReference(message));
  if (financialNegotiationIntent(value) || explicitHumanRequest(value) || purchaseIntent(value)) return false;
  if (/\b(?:precos?|valores?|quanto|custa|tabela|orcamento|budget|price|prices|precio|how much|cuanto|pagamento|payment|pago|parcelas?|entrada|desconto|reserva|visita|agendar|videochamada|planta|folder|pdf|fotos?|videos?|onde|quando|localizacao|endereco|metragem|lazer|entrega|vista|sol|posicao|distancia|disponibilidade|quais|quantos|quantas|ainda tem|ainda esta|esta disponivel|tem disponivel)\b/.test(value)) return false;
  if (/\b(?:unidade|apartamento|apto|unit|apartment|departamento)\s*\d|\b\d{3,4}\b/.test(value)) return false;
  return /\b(?:saber mais|mais informacoes|mais detalhes|quero conhecer|gostaria de conhecer|me (?:fale|fala|conte|conta)|tenho interesse|more information|more details|tell me (?:more|about)|mas informacion|mas detalles|quiero conocer)\b/.test(value);
}

const DESCRIPTIONS = {
  soul: {
    pt: 'O Soul Residence fica em Itapema e já foi entregue, com apartamentos de duas suítes e cerca de 70 m². É uma opção para quem procura um imóvel pronto: você pode conhecer o que já foi construído e avaliar os ambientes antes de decidir. As duas suítes oferecem mais privacidade para a rotina da família ou para receber visitas.',
    es: 'Soul Residence está en Itapema y ya fue entregado, con departamentos de dos suites y unos 70 m². Es una opción para quien busca un inmueble terminado: puedes conocer lo construido y evaluar los ambientes antes de decidir. Las dos suites aportan privacidad para la familia o los invitados.',
    en: 'Soul Residence is in Itapema and has already been completed, with two-suite apartments of about 70 m². It suits people looking for a completed property: you can see the finished building and assess the rooms before deciding. The two suites offer privacy for family members or guests.',
  },
  flow: {
    pt: 'O Flow Aptos fica no Perequê, em Porto Belo, a 800 m do mar, com entrega prevista para novembro de 2027. Tem apartamentos de duas suítes, com 62 ou 73 m², e opções duplex de três suítes.\n\nUm dos diferenciais são os dois pavimentos de lazer: espaços para trabalhar, treinar e conviver no Flow Move e rooftop para aproveitar com a família e os amigos. A proposta combina a rotina da cidade com a praia e o lazer do condomínio.',
    es: 'Flow Aptos está en Perequê, Porto Belo, a 800 m del mar, con entrega prevista para noviembre de 2027. Tiene departamentos de dos suites, de 62 o 73 m², y opciones dúplex de tres suites.\n\nOfrece dos pisos de áreas comunes: espacios para trabajar, entrenar y convivir en Flow Move, y rooftop para disfrutar con familiares y amigos. Combina la vida en la ciudad con la playa y el ocio en el edificio.',
    en: 'Flow Aptos is in Perequê, Porto Belo, 800 m from the sea, with delivery planned for November 2027. It has two-suite apartments of 62 or 73 m² and three-suite duplex options.\n\nIts two leisure floors include spaces to work, exercise and socialize at Flow Move, plus a rooftop to enjoy with family and friends. The project combines city life with the beach and leisure spaces at home.',
  },
  alma: {
    pt: 'O Alma Seahouses fica no Perequê, em Porto Belo, a 300 m do mar, com entrega prevista para julho de 2030. São apenas dois apartamentos por andar, com plantas de três suítes e opções duplex de quatro suítes.\n\nA proposta é trazer o acolhimento de uma casa de praia para o apartamento, com espaços de convivência para receber família e amigos e dois pavimentos de lazer. A menor quantidade de apartamentos por andar é um dos diferenciais de privacidade do projeto.',
    es: 'Alma Seahouses está en Perequê, Porto Belo, a 300 m del mar, con entrega prevista para julio de 2030. Son solo dos departamentos por piso, con tres suites y opciones dúplex de cuatro suites.\n\nSu propuesta es llevar la comodidad de una casa de playa al departamento, con espacios para recibir a familiares y amigos y dos pisos de áreas comunes. Los dos departamentos por piso aportan una escala más privada.',
    en: 'Alma Seahouses is in Perequê, Porto Belo, 300 m from the sea, with delivery planned for July 2030. There are only two apartments per floor, with three-suite layouts and four-suite duplex options.\n\nIt brings the welcoming feel of a beach house to an apartment, with spaces for family and friends and two leisure floors. Having only two apartments per floor gives the project a more private scale.',
  },
};

/** Approved nonfinancial fallback; never splice unchecked model prose around a quote. */
export function naraDevelopmentOverview(history: Message[], enterprise?: string | null): string | null {
  const latest = [...history].reverse().find(m => m.role === 'user')?.content ?? '';
  if (history.some(m => m.role === 'user' && (isAssistedSaleSignal(m.content)
    || isBrokerRoutingSignal(m.content) || isCurrentCustomerSignal(m.content)))) return null;
  if (!isNaraDevelopmentOverviewRequest(latest)) return null;
  const named = [...new Set(norm(latest).match(/\b(?:soul|flow|alma)\b/g) ?? [])];
  if (named.length > 1) return null;
  const focus = named[0] || enterpriseInFocus(history) || norm(enterprise ?? '').match(/\b(?:soul|flow|alma)\b/)?.[0];
  if (focus !== 'soul' && focus !== 'flow' && focus !== 'alma') return null;
  const language = naraConversationLanguage(history);
  const users = norm(history.filter(m => m.role === 'user').map(m => m.content).join(' '));
  const assistants = norm(history.filter(m => m.role === 'assistant').map(m => m.content).join(' '));
  const declined = /\b(?:so (?:estou )?pesquisando|apenas pesquisando|nao (?:quero|sei)|sem perguntas|just browsing|just researching|no questions|solo (?:estoy )?(?:investigando|mirando)|sin preguntas)\b/.test(users);
  const purposeKnown = /\b(?:morar|moradia|veraneio|ferias|investir|investimento|alugar|renda|vivir|inversion|vacaciones|to live|living|investment|investing|holidays|rent)\b/.test(users);
  const roomsKnown = /\b(?:\d+|duas|tres|quatro|two|three|four|dos|tres|cuatro)\s+(?:suites?|quartos?|dormitorios?|bedrooms?)\b/.test(users);
  let question = '';
  if (!declined && !purposeKnown && !/\b(?:morar|investir|finalidade|to live|vivir)\b/.test(assistants)) {
    question = language === 'es' ? '¿Lo buscas para vivir, disfrutar en vacaciones o invertir?'
      : language === 'en' ? 'Are you looking for a home, a holiday apartment or an investment?'
        : 'Você procura para morar, aproveitar nas férias ou investir?';
  } else if (!declined && purposeKnown && !roomsKnown && !/\b(?:quantas suites|quantos quartos|how many bedrooms|cuantas suites)\b/.test(assistants)) {
    question = language === 'es' ? '¿Cuántas suites necesitas para tu idea de uso?'
      : language === 'en' ? 'How many suites would suit your plans?'
        : 'Quantas suítes fazem sentido para o que você procura?';
  }
  return [DESCRIPTIONS[focus][language], question].filter(Boolean).join('\n\n');
}
