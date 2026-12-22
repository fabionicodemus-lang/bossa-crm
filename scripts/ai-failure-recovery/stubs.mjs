export const NextResponse = { json: (body, init) => ({ body, status: init?.status ?? 200 }) };
export function createAdminClient() { return globalThis.TEST_ADMIN; }
export async function findChannelById() { return { id: 'channel', organization_id: 'org', role: 'corretor', status: 'connected' }; }
export async function processConversation(args) { globalThis.PROCESSED.push(args.sourceMessageId); }
export async function runDeferredNaraReplies() { return {}; }
export async function runNaraFollowups() { return {}; }
