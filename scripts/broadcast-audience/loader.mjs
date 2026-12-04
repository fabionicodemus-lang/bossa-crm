import { resolve as resolveTs } from '../ts-extension-loader.mjs';
const stubs = new Set(['@/lib/supabase/server', '@/lib/supabase/admin', '@/lib/whatsapp/channelService']);
export async function resolve(specifier, context, next) {
  if (stubs.has(specifier)) return next(new URL('./stubs.mjs', import.meta.url).href, context);
  if (specifier === 'next/server') return next('next/server.js', context);
  if (specifier === '@/lib/whatsapp') specifier = '@/lib/whatsapp/utils';
  if (specifier.startsWith('@/')) return next(new URL(`../../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
  return resolveTs(specifier, context, next);
}
