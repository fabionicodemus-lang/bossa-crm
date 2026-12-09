type ContactIdentity = {
  name?: string | null;
  phone?: string | null;
  metadata?: Record<string, unknown> | null;
};

function isPlaceholderName(name: string, phone: string) {
  if (!name || /^lead(?:\s+#?\d+)?$/iu.test(name)) return true;
  const digits = name.replace(/\D/g, '');
  return /^[\d\s()+-]+$/.test(name)
    && (digits === phone.replace(/\D/g, '') || /^\d{10,15}$/.test(digits));
}

// A conversation is not permission to rename an existing CRM contact. Even
// explicit introductions can refer to a different person using the same phone.
export function inboundContactNameUpdate(
  lead: ContactIdentity,
  profileName: string,
  message: string,
): { name: string } | Record<string, never> {
  if (lead.metadata?.contact_name_manually_confirmed) return {};
  if (!isPlaceholderName(String(lead.name ?? '').trim(), lead.phone ?? '')) return {};

  // Only an explicit introduction at the start of a message may fill a missing
  // name. "Sou corretor", "sou ciumenta" and "aqui e lhe mando" are not names.
  const introduction = message.match(/^\s*(?:(?:ol[áa]|oi|bom dia|boa tarde|boa noite|hola|hello|hi)[,!:.]?\s+)?(?:me chamo|meu nome (?:é|e)|me llamo|mi nombre es|my name is)\s+([\p{L}'’-]{2,})(?=$|[\s,.!?;:])/iu);
  const proposedName = introduction?.[1]?.trim() || profileName.trim();
  if (!proposedName || isPlaceholderName(proposedName, lead.phone ?? '')) return {};
  return { name: proposedName };
}
