// HTTP calls to RegistryHound with x402 surfacing. Uses the global fetch (Node 18+); no dependencies.
import type { Settings } from './config.js';

export interface CallResult {
  ok: boolean;
  status: number;
  contentType: string;
  body: string;
  /** Decoded PAYMENT-REQUIRED (x402 v2) when the server answered 402 */
  paymentRequired?: unknown;
  /** Decoded PAYMENT-RESPONSE (settlement receipt) after a paid x402 call */
  paymentResponse?: unknown;
  nextCursor?: string;
  rateLimit?: { limit?: string; remaining?: string; reset?: string };
}

/** base64 JSON header (x402 v2) -> object; undefined when absent or malformed. */
export function decodeB64Json(v: string | null | undefined): unknown {
  if (!v) return undefined;
  try { return JSON.parse(Buffer.from(v, 'base64').toString('utf8')); } catch { return undefined; }
}

export interface CallOptions {
  accept?: string;
  /** Send x-api-key (paid endpoints only; never sent to free routes) */
  auth?: boolean;
  paymentSignature?: string;
  idempotencyKey?: string;
  /** POST a JSON body instead of GET */
  json?: unknown;
}

export async function call(s: Settings, url: string, o: CallOptions = {}, fetchImpl: typeof fetch = fetch): Promise<CallResult> {
  const headers: Record<string, string> = { 'user-agent': s.userAgent, accept: o.accept ?? 'application/json' };
  if (o.auth && s.apiKey) headers['x-api-key'] = s.apiKey;
  if (o.paymentSignature) headers['payment-signature'] = o.paymentSignature;
  if (o.idempotencyKey) headers['idempotency-key'] = o.idempotencyKey;
  if (o.json !== undefined) headers['content-type'] = 'application/json';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), s.timeoutMs);
  try {
    const r = await fetchImpl(url, { headers, signal: ctrl.signal, redirect: 'follow', ...(o.json !== undefined ? { method: 'POST', body: JSON.stringify(o.json) } : {}) });
    const body = await r.text();
    const h = r.headers;
    let paymentRequired = r.status === 402 ? decodeB64Json(h.get('payment-required')) : undefined;
    if (r.status === 402 && paymentRequired === undefined) { try { paymentRequired = JSON.parse(body); } catch { /* not JSON */ } }
    const rl = h.get('x-ratelimit-limit') ? { limit: h.get('x-ratelimit-limit') ?? undefined, remaining: h.get('x-ratelimit-remaining') ?? undefined, reset: h.get('x-ratelimit-reset') ?? undefined } : undefined;
    return {
      ok: r.ok, status: r.status, contentType: h.get('content-type') ?? '', body,
      paymentRequired, paymentResponse: decodeB64Json(h.get('payment-response')),
      nextCursor: h.get('x-next-cursor') ?? undefined, rateLimit: rl,
    };
  } finally {
    clearTimeout(timer);
  }
}
