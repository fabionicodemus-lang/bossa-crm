import type { SupabaseClient } from '@supabase/supabase-js';
import { pricingFor } from './openai-model-routing';

export class AiBudgetError extends Error {
  constructor(message: string) { super(message); this.name = 'AiBudgetError'; }
}
type RequestSpec = { model: string; requestKind: string; inputTokens: number; maxOutputTokens: number };
type Settlement = { actualUsd: number | null; model: string; requestId?: string | null; input?: number; output?: number; cached?: number };
export type AiBudgetGuard = (spec: RequestSpec, send: () => Promise<Response>) => Promise<Response>;

const LONG_CONTEXT = 272_000;
const roundUsd = (n: number) => Math.max(0.00000001, Math.ceil(n * 1e8) / 1e8);
function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}
function tokenRates(model: string) {
  const rates = pricingFor(model);
  if (!rates.input || !rates.output) throw new AiBudgetError('Modelo sem tarifa de orçamento cadastrada: ' + model + '.');
  return rates;
}
// Text byte length is intentionally more conservative than characters / 4.
// Images pass a separate conservative token allowance, never their base64 size.
export function conservativeInputTokens(payload: unknown): number {
  return Math.max(1, Buffer.byteLength(JSON.stringify(payload) || '', 'utf8'));
}
export function estimateResponseReservation(spec: RequestSpec): number {
  const rates = tokenRates(spec.model);
  const input = Math.ceil(Math.max(1, spec.inputTokens) * 1.05);
  const output = Math.ceil(Math.max(1, spec.maxOutputTokens));
  const long = input > LONG_CONTEXT;
  return roundUsd((input * Math.max(rates.input, rates.write, rates.cached) * (long ? 2 : 1)
    + output * rates.output * (long ? 1.5 : 1)) / 1e6);
}
type ProviderUsage = { input_tokens?: number; output_tokens?: number; input_tokens_details?: {cached_tokens?: number; cache_write_tokens?: number} };
type ProviderResponse = {id?: string; model?: string; usage?: ProviderUsage};
export function responseSettlement(payload: ProviderResponse, requestedModel: string): Settlement {
  const model = payload.model || requestedModel;
  const input = tokenCount(payload.usage?.input_tokens);
  const output = tokenCount(payload.usage?.output_tokens);
  const cached = Math.min(input ?? 0, tokenCount(payload.usage?.input_tokens_details?.cached_tokens) ?? 0);
  const written = Math.min(Math.max(0, (input ?? 0) - cached), tokenCount(payload.usage?.input_tokens_details?.cache_write_tokens) ?? 0);
  const rates = pricingFor(model);
  const long = (input ?? 0) > LONG_CONTEXT;
  const actualUsd = input === null || output === null || !rates.input || !rates.output ? null :
    Number((((input - cached - written) * rates.input * (long ? 2 : 1)
      + cached * rates.cached * (long ? 2 : 1) + written * rates.write * (long ? 2 : 1)
      + output * rates.output * (long ? 1.5 : 1)) / 1e6).toFixed(8));
  return { actualUsd, model, requestId: payload.id ?? null, input: input ?? 0, output: output ?? 0, cached };
}
/** Análises internas têm teto próprio: o restante do limite diário fica para Nara e Plantão. */
export const BACKGROUND_BUDGET_SHARE = 0.4;
const BACKGROUND_AREAS = ['inteligencia_comercial', 'analise_corretores'];

async function assertBackgroundBudget(admin: SupabaseClient, organizationId: string, estimate: number) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const [settings, usage] = await Promise.all([
    admin.from('ai_budget_settings').select('daily_limit_usd').eq('organization_id', organizationId).maybeSingle(),
    admin.rpc('ai_budget_usage', { p_org: organizationId, p_from: day, p_to: day }),
  ]);
  if (settings.error || usage.error) throw new AiBudgetError('Controle de orçamento IA indisponível; análise interna adiada.');
  const limit = Number(settings.data?.daily_limit_usd ?? 1);
  const used = ((usage.data ?? []) as Array<{ area: string; cost_usd: number | string }>)
    .filter((row) => BACKGROUND_AREAS.includes(row.area))
    .reduce((total, row) => total + Number(row.cost_usd || 0), 0);
  if (used + estimate > limit * BACKGROUND_BUDGET_SHARE) {
    throw new AiBudgetError('Análise interna adiada: o restante do limite diário está reservado ao atendimento.');
  }
}

export async function reserveAiBudget(admin: SupabaseClient, organizationId: string, area: string, kind: string, model: string, estimate: number): Promise<string> {
  if (BACKGROUND_AREAS.includes(area)) await assertBackgroundBudget(admin, organizationId, estimate);
  const { data, error } = await admin.rpc('reserve_ai_budget', {
    p_org: organizationId, p_area: area, p_kind: kind, p_model: model, p_estimate: roundUsd(estimate),
  });
  if (error) throw new AiBudgetError('Controle de orçamento IA indisponível; chamada suspensa por segurança.');
  if (typeof data !== 'string' || !data) throw new AiBudgetError('Limite diário de consumo de IA atingido ou saldo insuficiente para esta chamada. O atendimento humano permanece disponível.');
  return data;
}
export async function settleAiBudget(admin: SupabaseClient, organizationId: string, id: string, result: Settlement): Promise<void> {
  try {
    const { error } = await admin.rpc('settle_ai_budget', {
      p_org: organizationId, p_id: id, p_actual: result.actualUsd, p_request_id: result.requestId ?? null,
      p_model: result.model, p_input: result.input ?? 0, p_output: result.output ?? 0, p_cached: result.cached ?? 0,
    });
    if (error) console.error('[ai budget settlement]', error.message);
  } catch (error) {
    // Preserve the original reservation if settlement fails. Never free an
    // uncertain charge or repeat an already generated response for this reason.
    console.error('[ai budget settlement]', error instanceof Error ? error.message : 'unknown');
  }
}
export function createAiBudgetGuard(admin: SupabaseClient, organizationId: string, area: string): AiBudgetGuard {
  return async (spec, send) => {
    const id = await reserveAiBudget(admin, organizationId, area, spec.requestKind, spec.model, estimateResponseReservation(spec));
    let response: Response;
    try { response = await send(); }
    catch (error) {
      await settleAiBudget(admin, organizationId, id, {actualUsd: null, model: spec.model});
      throw error;
    }
    const data = await response.clone().json().catch(() => null) as ProviderResponse | null;
    await settleAiBudget(admin, organizationId, id, responseSettlement(data ?? {}, spec.model));
    return response;
  };
}
// Background, vision and commercial jobs which do not use the conversational
// engine still pass through the same atomic reservation.
export async function budgetedOpenAiResponses(admin: SupabaseClient, organizationId: string, area: string, kind: string, init: RequestInit, inputTokens?: number): Promise<Response> {
  const payload = JSON.parse(String(init.body)) as { model?: string; max_output_tokens?: number };
  if (!payload.model || !payload.max_output_tokens) throw new AiBudgetError('Requisição de IA sem modelo ou limite de saída.');
  const guard = createAiBudgetGuard(admin, organizationId, area);
  return guard({model: payload.model, requestKind: kind, inputTokens: inputTokens ?? conservativeInputTokens(payload), maxOutputTokens: payload.max_output_tokens},
    () => fetch('https://api.openai.com/v1/responses', init));
}

// WhatsApp voice notes are usually Ogg/Opus. Determine duration from the
// container, not from the size of compressed audio. PCM WAV is also supported.
export function verifiedAudioDuration(bytes: ArrayBuffer): number | null {
  const data = new Uint8Array(bytes);
  const view = new DataView(bytes);
  const ascii = (p: number, len: number) => String.fromCharCode(...data.subarray(p,p+len));
  if (data.length >= 27 && ascii(0,4) === 'OggS') {
    let offset = 0, serial: number | null = null, preSkip = 0, last = 0, ended = false;
    while (offset + 27 <= data.length) {
      if (ascii(offset,4) !== 'OggS' || data[offset+4] !== 0) return null;
      const segments = data[offset+26];
      if (offset+27+segments > data.length) return null;
      let size = 0;
      for (let i=0;i<segments;i++) size += data[offset+27+i];
      const payload = offset+27+segments, end = payload+size;
      if (end > data.length) return null;
      const pageSerial = view.getUint32(offset+14,true);
      if (serial === null) {
        if (size < 19 || ascii(payload,8) !== 'OpusHead') return null;
        serial = pageSerial; preSkip = view.getUint16(payload+10,true);
      }
      if (pageSerial !== serial) return null; // chained streams are not a verified duration
      const granule = view.getBigInt64(offset+6,true);
      if (granule >= 0n && granule <= BigInt(Number.MAX_SAFE_INTEGER)) last = Math.max(last,Number(granule));
      if ((data[offset+5] & 4) !== 0) ended = true;
      offset=end;
    }
    return ended && offset===data.length && last>preSkip ? (last-preSkip)/48_000 : null;
  }
  if (data.length>=12 && ascii(0,4)==='RIFF' && ascii(8,4)==='WAVE') {
    let offset=12, rate=0, size=0;
    while (offset+8<=data.length) {
      const type=ascii(offset,4), n=view.getUint32(offset+4,true), start=offset+8;
      if(start+n>data.length) return null;
      if(type==='fmt ' && n>=16) rate=view.getUint32(start+8,true);
      if(type==='data') size=n;
      offset=start+n+(n%2);
    }
    return rate>0 && size>0 ? size/rate : null;
  }
  return null;
}
// Official standard duration rate; token-priced legacy models use a provision
// based on the published per-minute estimate, not a fabricated actual charge.
export function audioBudgetEstimate(model: string, bytes: ArrayBuffer) {
  const duration = verifiedAudioDuration(bytes);
  const standard = model.startsWith('gpt-transcribe') ? 0.0045 :
    model.startsWith('gpt-4o-mini-transcribe') ? 0.003 :
    model.startsWith('gpt-4o-transcribe') || model.startsWith('whisper-1') ? 0.006 : 0;
  if (!standard) throw new AiBudgetError('Modelo de transcrição sem tarifa de orçamento cadastrada: ' + model + '.');
  // Fallback for formats without a verified duration: pessimistic bitrate
  // provision. Keep it explicitly provisional if the provider gives no duration.
  const seconds = duration ?? Math.max(1,bytes.byteLength*8/4_000);
  const estimatedUsd = roundUsd(Math.max(0.00001,Math.ceil(seconds+1)/60*standard*(model.startsWith('gpt-transcribe') ? 1 : 2)));
  return { duration, estimatedUsd, standard };
}
export function audioActualUsd(model: string, estimate: ReturnType<typeof audioBudgetEstimate>, data: {duration?: unknown; usage?: {seconds?: unknown; duration?: unknown}}): number | null {
  if (!model.startsWith('gpt-transcribe')) return null;
  const value = data.usage?.seconds ?? data.usage?.duration ?? data.duration ?? estimate.duration;
  return typeof value==='number' && Number.isFinite(value) && value>0
    ? Number((value/60*estimate.standard).toFixed(8)) : null;
}
