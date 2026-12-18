type Turn = { role: string; content: string };

function normalized(text: string) {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Detect inbound offers independently of AI availability and of who owns the lead.
export function brokerInquiry(text: string) {
  const s = normalized(text);
  if (/\b(?:proposta (?:comercial )?(?:de|para|sobre) (?:servicos|fornecimento|parceria|marketing|prestacao|publicidade|limpeza|manutencao)|ofereco (?:meus |nossos )?servicos|setor de suprimentos)\b/.test(s)) return 'supplier';
  if (/\b(?:minha (?:contra ?)?proposta|(?:contra ?)?proposta do cliente|cliente (?:oferece|propoe|fecha|paga)|ofereco|fecho por|segue (?:uma |a )?(?:contra ?)?proposta|proponho|oferecemos)\b/.test(s)) return null;
  if (/\b(?:(?:a )?(?:contra ?)?proposta (?:da bossa|de voces|que (?:voces|a bossa) (?:mandaram|enviaram|mandou|enviou))|(?:recebi|obrigad[oa] pela) (?:a |sua |essa )?contraproposta)\b/.test(s)) return 'outbound';
  if (/\b(?:simular|simula|simule|simulacao|simulacoes|simulem|simulando)\b/.test(s)) return 'simulation';
  if (/\b(?:condicao especial|fluxo diferenciado|condicao diferenciada|melhor condicao)\b/.test(s) && !/\b(?:proposta|contraproposta|aceitam|fechamos|pago)\b/.test(s)) return 'review';
  return null;
}

export function proposalSignal(text: string): boolean {
  const s = normalized(text);
  if (brokerInquiry(s)) return false;
  if (/\b(?:setor de suprimentos|compra de equipamentos|vaga de emprego|servicos de marketing|fornecimento de materiais|proposta comercial de servicos)\b/.test(s)) return false;
  if (/\b(?:obrigad[oa]|agradeco|valeu)\b.{0,60}\bpropostas?\b/.test(s) && !/\d|contraproposta|minha proposta/.test(s)) return false;
  if (/\b(?:me (?:envia|manda|passe|envie|mande)|pode (?:me )?(?:mandar|enviar|montar)|gostaria de receber|quero receber|consegue (?:montar|enviar|mandar))\b.{0,30}\bpropostas?\b/.test(s)
    && !/\b(?:minha proposta|contraproposta|proposta do cliente)\b/.test(s)) return false;
  const positive = s.replace(/\b(?:sem|nao (?:tenho|tem|quero|vou|vamos|fiz|mandei|enviei|e|ha|aceito|recebi|estou|estamos))\s+(?:\w+\s+){0,3}(?:contra ?proposta|proposta|oferta)s?\b/g, '')
    .replace(/\b(?:modelo|formulario|exemplo|minuta|status|retorno|resposta|andamento|noticias?) (?:de|da|das|sobre a) (?:contra ?proposta|proposta)s?\b/g, '');
  if (/\b(?:contra ?proposta|proposta|propuesta)s?\b/.test(positive)
    && !/\b(?:proposta de (?:emprego|parceria|marketing|prestacao de servicos)|como (?:faco|enviar|mandar|funciona) (?:uma |a )?proposta)\b/.test(positive)) return true;
  if (/\b(?:ofereco|oferecemos|oferece|ofereceu|minha oferta|oferta do cliente|proponho|proponemos|propoe|envio minha oferta|ofrezco)\b/.test(positive)
    && /\d|a vista|entrada|permuta/.test(positive)) return true;
  const money = /(?:r\$\s*\d[\d.,]*|\d[\d.,]*\s*(?:mil|k|milh[a-z]+|reais|a vista)|\d{5,}|\d{2,3}\.\d{3})\b/.test(positive);
  return money && (/\b(aceita[m]?|aceitariam|da pra fazer por|faria[m]? por|faz por|fecho|fecha[m]?|fechamos|pago|da pra fechar|conseguem fazer|fazem por|cliente paga|cliente da|oferta de|levo por|aceitaria[m]?|topa[m]?|venderia[m]?|pega[m]?)\b/.test(positive)
    || (/\b(entrada|ato|sinal)\b/.test(positive) && /\d+\s*x\b|\b(parcelas|mensais|reforcos|baloes|nas chaves)\b/.test(positive) && !/\b(qual|quanto|quais|como|simular|simulacao|tabela)\b/.test(positive)));
}

export function strategicTurn(history: Turn[]) {
  const latest = [...history].reverse().find(t => t.role === 'user')?.content || '';
  const s = normalized(latest);
  if (!s || /^(?:ok|obrigad[oa]|valeu|sim|nao|bom dia|boa tarde|boa noite|oi|ola|perfeito|👍)[. !]*$/.test(s)) return false;
  if (proposalSignal(s)) return true;
  if (/\b(?:car[oa]|salgado|fora do (?:meu )?orcamento|acima do (?:meu )?orcamento|nao cabe|nao consigo|desconto|negoci\w*|permuta|dacao|vou pensar|mais barato|concorrente|fechar|reserva[r]?|preco final|melhor condicao|entrada maior|prazo (?:mais )?curto|(?:preciso|tenho que|aguardando|esperando|dependo de) vender|venda d[oa] meu|esperando (?:a )?venda|vender (?:meu|minha|o imovel)|too expensive|counteroffer|discount|descuento|presupuesto)\b/.test(s)) return true;
  return /\d|a vista|entrada|parcel|chaves|reforco/.test(s)
    && history.slice(-5).filter(t => t.role === 'user').slice(0,-1).some(t => proposalSignal(t.content));
}

export function salesGuidance(kind: string) {
  const common = 'Venda consultiva por WhatsApp. Responda ao pedido primeiro. Use o histórico deste contato para lembrar objetivo, unidade, prazo, entrada, objeção e compromissos. Considere a correção mais recente. Nunca misture compradores de um corretor. Não repita perguntas. Faça no máximo uma pergunta útil e apenas se ela ajudar a decidir. ' +
    'Quando houver escolha, relacione a preferência declarada a uma opção vigente e explique a vantagem concreta. Compare com uma segunda apenas se útil ou apresente todas se pedirem. Se a pessoa depende da venda de outro imóvel, reconheça isso e, quando couber, pergunte em que etapa está a venda. Não pressione, não invente urgência, descontos, rentabilidade, dados ou disponibilidade. ' +
    'As regras de segurança, preço, qualificação, agenda e passagem humana continuam prioritárias. Proposta ou contraproposta concreta exige handoff imediato com resumo fiel, valores sugeridos separados da tabela, sem aceitar, aprovar, reservar ou prometer que alguém recebeu um aviso.';
  return common + (kind === 'corretor'
    ? ' ' + [
      'Ajude o corretor a vender. Leia em conjunto textos, áudios e imagens consecutivos como dados do contato. Se faltar um trecho, confirme só a informação que faltou.',
      'Para investimento, conecte até dois diferenciais comprovados ao objetivo e dê uma frase curta pronta para encaminhar ao comprador. Nunca garanta valorização ou renda.',
      'Diante de preço alto ou fluxo inviável, reconheça o limite, preserve entrada e prazo informados e mostre a alternativa vigente mais próxima com a diferença explícita. Sem opção confirmada, pergunte qual variável pode mudar ou encaminhe a exceção para análise. Nunca improvise parcelas.',
      'Envie o material pedido em anexo quando disponível. Confira empreendimento, unidade, edição vigente e formato. Para vídeo de unidade específica, não substitua por link, vídeo geral ou de outra unidade. Se faltar, diga o que falta e registre a pendência. Evite reenviar o que a equipe já enviou salvo novo pedido.',
      'Separe simulação, pedido de condição especial, resposta à Bossa e oferta efetiva do comprador. Só a última é proposta recebida. Para exceção comercial concreta solicite análise humana. Resuma empreendimento, unidade, entrada, saldo, prazo, objeção e próximo passo quando informados. Sem afirmar que a Taís foi avisada ou prometer retorno em horário específico.',
    ].join(' ')
    : ' Converse diretamente com o comprador. Mostre como o imóvel atende à necessidade dele. Respeite a fase da conversa, as regras da Nara para valores solicitados e o responsável definido pelo CRM. Nunca revele informações exclusivas de corretores.');
}

export function offerJob(lead: { id:string; organization_id:string; name:string; phone:string|null; enterprise:string|null },
  role: string, sourceId: string, text: string) {
  if (!['corretor','cliente'].includes(role) || !proposalSignal(text)) return null;
  const origin = role === 'cliente' ? 'Nara' : 'Plantão';
  const excerpt = text.replace(/\s+/g,' ').trim().slice(0, 570);
  return {
    organization_id: lead.organization_id, lead_id: lead.id, source_message_id: sourceId,
    alert_key: 'offer:' + sourceId, reason: origin + ' · possível proposta',
    broker_name: lead.name?.trim() || 'Contato sem nome', broker_phone: lead.phone || 'Sem telefone',
    summary: (lead.enterprise ? 'Cadastro: ' + lead.enterprise.slice(0,60) + '. ' : '') +
      'Mensagem recebida: “' + excerpt + '”. Conferir no CRM antes de negociar.',
    status: 'queued',
  };
}
