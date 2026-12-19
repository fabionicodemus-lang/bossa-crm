import { normalizeWaId } from './utils';

type WebReplyContext = {
  scope: 'commercial' | 'ai';
  channel?: { status: string; connection_mode?: string | null };
  lead?: Record<string, unknown> | null;
  contactWaId: string;
};

// The conversation's WhatsApp ID is authoritative. Never infer a country code
// or fall back to another phone stored on a lead.
export function webReplyUrl({ scope, channel, lead, contactWaId }: WebReplyContext) {
  if (scope !== 'commercial' || channel?.status !== 'connected' ||
      channel.connection_mode !== 'coexistence') return null;
  if (!lead || lead.opt_out !== false || lead.archived_at !== null ||
      typeof lead.phone !== 'string') return null;
  if (lead.kind !== 'corretor' && lead.kind !== 'geral' &&
      lead.owner_mode === 'ai' && lead.ai_enabled) return null;
  if (!/^[1-9]\d{7,14}$/.test(contactWaId) || normalizeWaId(lead.phone) !== contactWaId) return null;
  // The operator copies the draft locally. Don't put commercial terms in the URL.
  return 'https://web.whatsapp.com/send?phone=' + contactWaId;
}
