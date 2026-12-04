const state = () => globalThis.broadcastTest;
export const createClient = async () => state().db;
export const createAdminClient = () => state().db;
export const findChannelById = async () => state().channel;
export const ensureConversation = async () => ({ id: 'conversation' });
export const channelAccess = () => ({ accessToken: 'synthetic', phoneNumberId: 'synthetic', provider: {
  sendTemplate: async (message) => {
    state().sent.push(message);
    return { messageId: `synthetic-${state().sent.length}`, raw: {} };
  },
} });
