import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { resolve as resolveTs } from '../ts-extension-loader.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('@/')) return next(pathToFileURL(path.resolve(here, '../../src', spec.slice(2) + '.ts')).href, ctx);
  return resolveTs(spec, ctx, next);
}
