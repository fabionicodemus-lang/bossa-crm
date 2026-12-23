import type { AiTurn } from '../ai';

/**
 * Última conferência da resposta do Plantão antes do envio (pedido da Taís e do Fábio, 23/12/2026).
 * O corretor recebe uma resposta útil ou um único aviso de que a Taís foi acionada. Nunca é
 * mandado para e-mail ou outro canal, e nunca recebe desculpa ou "vou verificar" sem ação.
 */
export type PlantaoHumanAlert = {
  reason: string;
  request: string;
  /** Segundo pedido sem resposta de uma pessoa: chama também a segunda responsável. */
  repeat: boolean;
};
type HistoryRow = { direction: string; sender_kind: string; body: string | null; created_at: string };

const HOLD = 'Estou passando seu pedido para a Taís agora. Ela pode estar em atendimento neste momento, mas te responde aqui mesmo nesta conversa assim que puder.';
const HOLD_CLIENT = ' Marquei como urgente porque você está com cliente.';
const REPEAT = 'Reforcei seu pedido com a equipe agora, como urgente. A resposta vem por aqui mesmo, você não precisa procurar outro canal.';
const HOLD_MARK = /passando seu pedido para a tais agora|reforcei seu pedido com a equipe agora/;
const HOLD_WINDOW_MS = 60 * 60_000;

function normalize(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR').replace(/\s+/g, ' ').trim();
}

const PERSON = '(?:a |o |uma |um )?(?:tais|cintia|fabio|alguem|pessoa|gente|humano|atendente|responsavel|comercial)';

/** "Oi Taís, me manda a tabela" é rotina neste número; só conta quem pede para ser atendido por uma pessoa. */
export function asksForPerson(text: string) {
  const s = normalize(text);
  if (/\bnao (?:precisa|quero|e para|e pra)\b.{0,25}\b(?:falar|chamar|ligar|passar)\b/.test(s)) return false;
  return new RegExp(`\\b(?:falar|falo|conversar|contato) (?:direto |diretamente )?com ${PERSON}\\b`).test(s)
    || new RegExp(`\\b(?:chama|chame|chamar|aciona|cade|passa pra|passa para) ${PERSON}\\b`).test(s)
    || /\btais (?:esta|ta) (?:ai|por ai|disponivel|online)\b/.test(s)
    || /\b(?:atendimento humano|me liga|me ligue|pode me ligar|podem me ligar)\b/.test(s);
}

export function brokerFrustrated(text: string) {
  const s = normalize(text);
  return /\bess[ae]s? (?:ias?|robos?|bots?)\b(?! \w+r\b)/.test(s)
    || /\b(?:falando|falar|conversando|conversar|atendid[oa]) (?:com|por) (?:uma? |o |a )?(?:ia|robo|bot|maquina)\b/.test(s)
    || /\b(?:inteligencia artificial|resposta automatica|atendimento automatico)\b/.test(s)
    || /\b(?:perder|perdendo|perdem) (?:muitas |mtas |a |essa |uma )?(?:vendas?|clientes?)\b/.test(s)
    || /\b(?:ninguem (?:me )?(?:responde|respondeu|atende)|nao (?:resolve|resolveu|ajuda|ajudou|adianta)(?: nada)?$|voce nao (?:entende|entendeu)|nao foi isso que (?:eu )?(?:perguntei|pedi)|que dificil|ja (?:perguntei|falei|pedi) (?:isso|varias|duas|tres))\b/.test(s)
    || /^(?:meu deus|nossa|aff)?[,.! ]*(?:assim )?nao tem como\b[^?\d]{0,25}$/.test(s);
}

function clientPresent(text: string) {
  return /\b(?:estou|to|tou) (?:aqui )?com (?:um |uma |o |a |meu |minha )?client[ea]s?\b|\bcliente (?:esta |ta )?(?:aqui|na minha frente|do meu lado|comigo)\b/.test(normalize(text));
}

function asksForContact(text: string) {
  return /\b(?:qual|quais|me passa|me passe|me manda|tem|mando|envio)\b.{0,30}\b(?:e ?-?mail|telefone|numero|contato)\b/.test(normalize(text));
}

/** Manda o corretor sair da conversa. */
function deflects(sentence: string) {
  const s = normalize(sentence);
  return /[\w.+-]+@[\w-]+\.\w+/.test(s)
    || /\b(?:pelo|por|via|no|um|ao|para o|pro|seu) e ?-?mail\b/.test(s)
    || /\b(?:outro|outros) (?:canal|canais|numero|whatsapp)\b/.test(s)
    || /\b(?:entre|entrar) em contato\b/.test(s)
    || /\bwa\.me\b/.test(s)
    || /\b(?:ligue|liga|ligar|chame|chamar|escreva|fale|falar|contato)\b.{0,50}(?:\+?55 ?)?\(?\d{2}\)? ?9?\d{4}[- ]?\d{4}\b/.test(s);
}

/** Admite que não sabe, ou promete checar, sem entregar a resposta. */
function unresolved(sentence: string) {
  const s = normalize(sentence);
  return /\bnao (?:tenho|temos|consigo|consegui|encontrei|localizei|achei|sei)\b.{0,60}\b(?:informac|confirm|detalhe|regra|validar|responder|dizer|garantir)/.test(s)
    || /\b(?:vou|irei|preciso|vamos) (?:\w+ ){0,2}(?:confirmar|verificar|checar|consultar|conferir|chamar|acionar)\b/.test(s)
    || new RegExp(`\\b(?:encaminhar|repassar|passar|encaminhei|repassei)\\b.{0,40}\\b(?:para|pra|ao|com) (?:a |o )?(?:tais|comercial|equipe|time|responsavel)\\b`).test(s)
    || /\b(?:tais|comercial|equipe|time da bossa|responsavel)\b.{0,30}\b(?:pode|podem|podera|consegue|vai|ira|precisa)\b.{0,30}\b(?:responder|confirmar|verificar|analisar|avaliar|ajudar|complementar|informar|explicar|retornar|falar|cuidar)\b/.test(s)
    || /\bconfirm\w+ (?:isso )?com (?:a tais|o comercial|a equipe|o time)\b/.test(s)
    || /\bchame a tais\b/.test(s);
}

function apology(sentence: string) {
  return /^(?:\W*)(?:me )?(?:desculp|peco desculp|perdao|sinto muito|lamento|entendo (?:a |sua |o |seu )?(?:frustr|chate|incomod))/.test(normalize(sentence));
}

function filler(text: string) {
  const s = normalize(text).replace(/[^\p{L}\p{N} ]/gu, '').trim();
  return s.length < 25 || /^(?:(?:oi|ola|sim|claro|perfeito|certo|entendi|bom dia|boa tarde|boa noite)\b ?){1,3}\w*$/.test(s);
}

export function guardPlantaoReply(args: {
  turn: AiTurn;
  request: string;
  history: HistoryRow[];
  now?: number;
}): { alert: PlantaoHumanAlert | null; notice: string } {
  const { turn, request } = args;
  const now = args.now ?? Date.now();
  const frustrated = brokerFrustrated(request);
  const contactAllowed = asksForContact(request) && !frustrated;
  // Mantém espaços e quebras de linha em cada trecho; pontos dentro de valores não separam frases.
  const sentences = turn.reply.trim().split(/(?<=[.!?])(?=\s)|(?=\n)/);
  const sendsAway = !contactAllowed && sentences.some(deflects);
  const pending = sentences.some(unresolved);
  const onlyApology = Boolean(turn.reply.trim()) && !turn.attachment_ids.length
    && sentences.some(apology) && filler(sentences.filter((item) => !apology(item)).join(''));
  const person = asksForPerson(request);

  if (!turn.handoff && !frustrated && !person && !sendsAway && !pending && !onlyApology) {
    return { alert: null, notice: '' };
  }

  let useful = sentences
    .filter((item) => !unresolved(item) && !apology(item) && (contactAllowed || !deflects(item)))
    .join('').trim();
  if (filler(useful)) useful = '';

  const lastHuman = Math.max(0, ...args.history.filter((row) => row.direction === 'out' && row.sender_kind === 'humano')
    .map((row) => Date.parse(row.created_at) || 0));
  const notices = args.history.filter((row) => row.direction === 'out' && row.sender_kind === 'ia'
    && Date.parse(row.created_at) > Math.max(lastHuman, now - HOLD_WINDOW_MS)
    && HOLD_MARK.test(normalize(row.body || ''))).length;

  const urgent = clientPresent(request);
  const insists = frustrated || person || urgent;
  let notice = '';
  if (notices === 0) notice = (frustrated ? 'Você tem razão, desculpa. ' : '') + HOLD + (urgent ? HOLD_CLIENT : '');
  else if (notices === 1 && insists) notice = REPEAT;
  // Depois disso a IA não repete: entrega o que for útil ou espera a pessoa.

  turn.reply = [useful, notice].filter(Boolean).join('\n\n') || (turn.attachment_ids.length ? 'Segue o material.' : '');
  turn.handoff = true;
  const reason = urgent ? 'URGENTE · corretor com cliente na hora'
    : frustrated ? 'URGENTE · corretor insatisfeito com o atendimento automático'
      : person ? 'Corretor pediu para falar com uma pessoa'
        : sendsAway || pending || onlyApology ? 'Pergunta que o Plantão não soube responder'
          : 'Oportunidade que exige ação humana';
  turn.next_action = `Responder ao corretor nesta conversa. ${reason}.`;
  return { alert: { reason, request, repeat: notices > 0 && insists }, notice };
}
