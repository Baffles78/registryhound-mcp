// MCP tools generated from RegistryHound's live OpenAPI document (markets, trigger types, parameters,
// descriptions and paid paths all come from /openapi.json). A built-in fallback keeps the server usable
// when the document can't be fetched.
import type { Settings } from './config.js';
import { call, type CallResult } from './http.js';

type Json = Record<string, any>;
export type JsonSchema = Json;

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  structuredContent?: Json;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: Json;
  run(args: Json): Promise<ToolResult>;
}

export const FALLBACK_MARKETS = ['fmcsa', 'faa', 'sec', 'cms', 'osha', 'grants'];
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

interface Op { path: string; method: string; op: Json }

export function operations(spec: Json | null): Op[] {
  const out: Op[] = [];
  for (const [path, item] of Object.entries<Json>(spec?.paths ?? {}))
    for (const m of HTTP_METHODS) if (item?.[m]) out.push({ path, method: m, op: item[m] });
  return out;
}
const byId = (spec: Json | null, id: string) => operations(spec).find(o => o.op.operationId === id);

/** Resolve a local $ref ("#/components/...") one level deep. */
function deref(spec: Json | null, v: Json): Json {
  if (!v?.$ref || typeof v.$ref !== 'string' || !v.$ref.startsWith('#/')) return v;
  return v.$ref.slice(2).split('/').reduce<any>((o, k) => o?.[k], spec) ?? v;
}

/** OpenAPI parameter -> JSON Schema property (examples and descriptions kept for the model). */
function paramProp(spec: Json | null, p: Json): JsonSchema {
  const schema = { ...(deref(spec, p.schema ?? {}) as Json) };
  delete schema.example;
  const prop: JsonSchema = { ...schema };
  if (p.description) prop.description = p.description;
  if (p.example !== undefined) prop.examples = [p.example];
  return prop;
}

function params(spec: Json | null, op: Op | undefined, where: 'query' | 'path'): Json[] {
  return ((op?.op.parameters ?? []) as Json[]).map(p => deref(spec, p)).filter(p => p.in === where);
}

export function marketsFrom(spec: Json | null): string[] {
  for (const o of operations(spec)) {
    const m = params(spec, o, 'path').find(p => p.name === 'market');
    const e = deref(spec, m?.schema ?? {})?.enum;
    if (Array.isArray(e) && e.length && o.path.includes('/entity/')) return e.map(String);
  }
  return FALLBACK_MARKETS;
}

/** Requests always go to the configured base URL (REGISTRYHOUND_BASE_URL), so staging/self-hosted servers work. */
const serverUrl = (_spec: Json | null, s: Settings) => s.baseUrl;

const fill = (path: string, vals: Record<string, string>) =>
  path.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(vals[k] ?? ''));

const qs = (args: Json, names: string[]) => {
  const u = new URLSearchParams();
  for (const n of names) {
    const v = args[n];
    if (v === undefined || v === null || v === '') continue;
    u.set(n, Array.isArray(v) ? v.join(',') : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
};

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

/** Compact JSON bodies (fewer tokens); pass Markdown / CSV / text through. */
function bodyText(r: CallResult): string {
  if (r.contentType.includes('json')) { try { return JSON.stringify(JSON.parse(r.body)); } catch { /* fall through */ } }
  return r.body;
}

const PAYMENT_PROPS: JsonSchema = {
  payment_signature: { type: 'string', description: 'x402 v2 keyless payment: base64 JSON PaymentPayload signed for one of the offers returned in a previous payment_required result. Sent as the PAYMENT-SIGNATURE header. Not needed with an API key.' },
  idempotency_key: { type: 'string', description: 'Optional Idempotency-Key so a retried paid call is served from the receipt cache instead of charging again.' },
};

/** Format a paid-endpoint response, surfacing x402 offers and receipts. */
export function paidResult(s: Settings, r: CallResult): ToolResult {
  if (r.status === 402) {
    const pr = r.paymentRequired as Json | undefined;
    const how = s.apiKey
      ? 'The API key was not accepted for this call.'
      : `No API key was sent (REGISTRYHOUND_API_KEY locally, or Authorization: Bearer <key> on the hosted endpoint ${s.baseUrl}/mcp). Either get one (plans: ${s.baseUrl}/pricing) or pay per request with x402 (USDC): sign one of the "accepts" offers below with an x402 v2 wallet and call this tool again with payment_signature set to the base64 PAYMENT-SIGNATURE value.`;
    return {
      content: [{ type: 'text', text: `Payment required (HTTP 402, x402 v2). ${how}\nPAYMENT-REQUIRED: ${JSON.stringify(pr ?? null)}` }],
      structuredContent: { payment_required: pr ?? null, discovery: `${s.baseUrl}/.well-known/x402.json` },
      isError: true,
    };
  }
  if (!r.ok) {
    const hint = r.status === 401 ? (s.apiKey ? ' The API key is invalid or inactive.' : ` Set REGISTRYHOUND_API_KEY (plans: ${s.baseUrl}/pricing).`)
      : r.status === 403 ? ' This key\'s plan does not cover this request (Single Scope keys cover one registry and no cross-registry calls).'
      : r.status === 429 ? ' Rate limited; retry after the reset.' : '';
    return text(`HTTP ${r.status}.${hint}\n${bodyText(r)}`, true);
  }
  const meta: string[] = [];
  if (r.nextCursor) meta.push(`next_cursor: ${r.nextCursor}`);
  if (r.paymentResponse !== undefined) meta.push(`PAYMENT-RESPONSE: ${JSON.stringify(r.paymentResponse)}`);
  if (r.rateLimit?.remaining !== undefined) meta.push(`rate limit remaining: ${r.rateLimit.remaining}/${r.rateLimit.limit}`);
  return text(bodyText(r) + (meta.length ? `\n\n${meta.join('\n')}` : ''));
}

function freeResult(r: CallResult): ToolResult {
  if (r.ok) return text(bodyText(r));
  return text(`HTTP ${r.status}${r.status === 404 ? ' (not found)' : r.status === 429 ? ' (rate limited, retry in a minute)' : ''}.\n${bodyText(r)}`, true);
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export function buildTools(spec: Json | null, s: Settings, fetchImpl: typeof fetch = fetch): Tool[] {
  const markets = marketsFrom(spec);
  const server = serverUrl(spec, s);
  const marketProp = { type: 'string', enum: markets, description: `Registry slug, one of: ${markets.join(', ')}.` };
  const tools: Tool[] = [];

  // --- search_registries (free) ---
  const searchOp = byId(spec, 'searchRegistries');
  const searchParams = params(spec, searchOp, 'query');
  const searchProps: Json = searchParams.length
    ? Object.fromEntries(searchParams.map(p => [p.name, paramProp(spec, p)]))
    : { q: { type: 'string', minLength: 2, description: 'Entity name or registry id' }, market: { type: 'string', enum: ['all', ...markets] }, limit: { type: 'integer', minimum: 1 } };
  const searchRequired = searchParams.length ? searchParams.filter(p => p.required).map(p => p.name) : ['q'];
  tools.push({
    name: 'search_registries',
    title: 'Search public registries',
    description: `Search RegistryHound's U.S. public registries (${markets.join(', ')}) by entity name or registry id. Returns market, id, name, city, state and the entity URL for each match; exact id matches come first. Free. Follow up with get_entity.`,
    inputSchema: { type: 'object', properties: searchProps, required: searchRequired, additionalProperties: false },
    annotations: { title: 'Search public registries', ...READ_ONLY },
    run: async a => freeResult(await call(s, `${server}${searchOp?.path ?? '/search.json'}${qs(a, Object.keys(searchProps))}`, {}, fetchImpl)),
  });

  // --- get_entity (free Markdown / JSON, or metered live API) ---
  const mdOp = byId(spec, 'getEntityMarkdown');
  const jsonOp = byId(spec, 'getEntityPublic');
  const paidEntity = byId(spec, 'getEntity');
  const idParam = params(spec, jsonOp ?? paidEntity, 'path').find(p => p.name === 'id');
  tools.push({
    name: 'get_entity',
    title: 'Get registry entity dossier',
    description: 'Fetch one registry record. format "markdown" (default) returns a token-efficient dossier: title, canonical URL, official source verification link, key fields table, recent change triggers and the non-FCRA disclaimer. format "json" returns structured fields. Free and CDN-cached; set live=true for the metered, uncached /api/v1 lookup (API key or x402). Data is republished from public government registries: not a consumer report under the FCRA; verify with the primary source.',
    inputSchema: {
      type: 'object',
      properties: {
        market: marketProp,
        id: { type: 'string', minLength: 1, maxLength: 128, description: idParam?.description ?? 'Registry id (USDOT, N-number, CIK, NPI, OSHA activity number, USAspending award id, ...)' },
        format: { type: 'string', enum: ['markdown', 'json'], default: 'markdown', description: 'markdown (fewest tokens) or json' },
        live: { type: 'boolean', default: false, description: 'Use the paid, uncached API (JSON only). Requires REGISTRYHOUND_API_KEY or x402 payment_signature.' },
        ...PAYMENT_PROPS,
      },
      required: ['market', 'id'],
      additionalProperties: false,
    },
    annotations: { title: 'Get registry entity dossier', ...READ_ONLY },
    run: async a => {
      const vals = { market: String(a.market ?? ''), id: String(a.id ?? '').trim() };
      if (a.live) {
        const path = paidEntity?.path ?? '/api/v1/{market}/entity/{id}';
        return paidResult(s, await call(s, server + fill(path, vals), { auth: true, paymentSignature: a.payment_signature, idempotencyKey: a.idempotency_key }, fetchImpl));
      }
      const md = a.format !== 'json';
      const path = md ? (mdOp?.path ?? '/{market}/entity/{id}.md') : (jsonOp?.path ?? '/{market}/entity/{id}.json');
      return freeResult(await call(s, server + fill(path, vals), { accept: md ? 'text/markdown' : 'application/json' }, fetchImpl));
    },
  });

  // --- get_triggers (paid) ---
  const trigOp = byId(spec, 'listTriggers');
  const trigParams = params(spec, trigOp, 'query').filter(p => p.name !== 'format');
  const trigProps: Json = trigParams.length
    ? Object.fromEntries(trigParams.map(p => [p.name, paramProp(spec, p)]))
    : { since: { type: 'string' }, until: { type: 'string' }, type: { type: 'string' }, state: { type: 'string' }, limit: { type: 'integer', minimum: 1 }, cursor: { type: 'integer' } };
  const price = trigOp?.op['x-x402']?.priceUsd;
  tools.push({
    name: 'get_triggers',
    title: 'Get change-detection triggers',
    description: `Page through change-detection triggers for one registry (new registrations, ownership transfers, status changes, filings, penalties, award changes), newest cursor last. Paid: uses REGISTRYHOUND_API_KEY, or returns an x402 payment offer${price ? ` ($${price} USDC per page)` : ''} when no key is set. Pass next_cursor back as cursor for the next page.`,
    inputSchema: { type: 'object', properties: { market: marketProp, ...trigProps, ...PAYMENT_PROPS }, required: ['market'], additionalProperties: false },
    annotations: { title: 'Get change-detection triggers', ...READ_ONLY, idempotentHint: false },
    run: async a => {
      const path = fill(trigOp?.path ?? '/api/v1/{market}/triggers', { market: String(a.market ?? '') });
      return paidResult(s, await call(s, `${server}${path}${qs(a, Object.keys(trigProps))}`, { auth: true, paymentSignature: a.payment_signature, idempotencyKey: a.idempotency_key }, fetchImpl));
    },
  });

  // --- resolve_entity (paid; Full API or bundle plan key, or x402) ---
  const resolveOp = byId(spec, 'resolveEntity') ?? operations(spec).find(o => o.method === 'get' && /\/resolve$/.test(o.path));
  const resolveParams = params(spec, resolveOp, 'query');
  const resolveProps: Json = resolveParams.length
    ? Object.fromEntries(resolveParams.map(p => [p.name, paramProp(spec, p)]))
    : {
      q: { type: 'string', description: 'Company or entity name' },
      ein: { type: 'string' }, uei: { type: 'string', description: 'SAM.gov UEI' }, cik: { type: 'string', description: 'SEC CIK' },
      usdot: { type: 'string', description: 'FMCSA USDOT number' }, frn: { type: 'string', description: 'FCC Registration Number' },
      state: { type: 'string', description: '2-letter state' }, markets: { type: 'string', description: `Comma list of registries (${markets.join(',')})` },
    };
  const rPrice = resolveOp?.op['x-x402']?.priceUsd;
  tools.push({
    name: 'resolve_entity',
    title: 'Resolve an entity across registries',
    description: `Link one company across every registry: exact identifier matches (UEI, CIK, USDOT, FRN, ...) first, then normalized legal name + state. Returns matched records grouped by registry with canonical links and recent trigger counts. Paid: a Full API plan key (all registries) or a bundle plan key (its own registries; Single Scope keys cannot resolve), or an x402 offer${rPrice ? ` ($${rPrice} USDC)` : ''} when no key is set. Give at least q or one identifier.`,
    inputSchema: { type: 'object', properties: { ...resolveProps, ...PAYMENT_PROPS }, additionalProperties: false },
    annotations: { title: 'Resolve an entity across registries', ...READ_ONLY },
    run: async a => {
      const path = resolveOp?.path ?? '/api/v1/resolve';
      return paidResult(s, await call(s, `${server}${path}${qs(a, Object.keys(resolveProps))}`, { auth: true, paymentSignature: a.payment_signature, idempotencyKey: a.idempotency_key }, fetchImpl));
    },
  });

  // --- screen_entities (paid; API key's included rows or x402 per row) ---
  tools.push(screenTool(spec, s, server, fetchImpl));

  return tools;
}

/** Batch screening tool (POST /api/v1/screen). Exported so a host can add it to an older tool list. */
export function screenTool(spec: Json | null, s: Settings, server: string = s.baseUrl, fetchImpl: typeof fetch = fetch): Tool {
  const op = byId(spec, 'screenEntities');
  const max = op?.op.requestBody?.content?.['application/json']?.schema?.properties?.rows?.maxItems;
  const price = op?.op['x-x402']?.priceUsd;
  return {
    name: 'screen_entities',
    title: 'Batch-screen companies for risk flags',
    description: `Screen a list of companies${max ? ` (up to ${max} per call)` : ''} across every registry: each row is matched by name (+ state/city) and identifiers (EIN, UEI, CIK, USDOT, FRN) and returned with its registry matches and risk flags (excluded, sanctioned, recent_recall, bankruptcy, failed, revoked, inactive, ...) and a risk_level. Paid: an API key spends its plan's included monthly rows; without a key the call returns an x402 offer${price ? ` ($${price} USDC per row)` : ''}. Name matches are probabilistic; verify hits with the linked source.`,
    inputSchema: {
      type: 'object',
      properties: {
        rows: { type: 'array', minItems: 1, ...(max ? { maxItems: max } : {}), description: 'Companies to screen; each needs name or an identifier.', items: { type: 'object', properties: {
          name: { type: 'string' }, state: { type: 'string', description: '2-letter state' }, city: { type: 'string' }, ref: { type: 'string', description: 'Your own id, echoed back' },
          ein: { type: 'string' }, uei: { type: 'string' }, cik: { type: 'string' }, usdot: { type: 'string' }, frn: { type: 'string' } }, additionalProperties: false } },
        markets: { type: 'string', description: 'Optional comma list of registries to limit the search' },
        ...PAYMENT_PROPS,
      },
      required: ['rows'],
      additionalProperties: false,
    },
    annotations: { title: 'Batch-screen companies for risk flags', ...READ_ONLY, idempotentHint: false },
    run: async a => paidResult(s, await call(s, `${server}${op?.path ?? '/api/v1/screen'}`,
      { auth: true, paymentSignature: a.payment_signature, idempotencyKey: a.idempotency_key, json: { rows: a.rows, ...(a.markets ? { markets: a.markets } : {}) } }, fetchImpl)),
  };
}

/** Fetch the OpenAPI document; null on any failure (tools fall back to built-in schemas). */
export async function loadSpec(s: Settings, fetchImpl: typeof fetch = fetch): Promise<Json | null> {
  try {
    const r = await call(s, s.openapiUrl, {}, fetchImpl);
    if (!r.ok) return null;
    const j = JSON.parse(r.body);
    return j && typeof j === 'object' && j.paths ? j : null;
  } catch {
    return null;
  }
}
