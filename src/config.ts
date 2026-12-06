// Runtime settings, all from the environment (or CLI flags that override them).
export const VERSION = '0.1.2';

export interface Settings {
  /** Public site, e.g. https://registryhound.com (no trailing slash) */
  baseUrl: string;
  /** OpenAPI document the tools are generated from */
  openapiUrl: string;
  /** x-api-key for the paid API; empty = keyless (x402 offers are surfaced instead) */
  apiKey: string;
  timeoutMs: number;
  userAgent: string;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env, over: Partial<Settings> = {}): Settings {
  const baseUrl = (over.baseUrl ?? env.REGISTRYHOUND_BASE_URL ?? 'https://registryhound.com').replace(/\/+$/, '');
  return {
    baseUrl,
    openapiUrl: over.openapiUrl ?? env.REGISTRYHOUND_OPENAPI_URL ?? `${baseUrl}/openapi.json`,
    apiKey: (over.apiKey ?? env.REGISTRYHOUND_API_KEY ?? '').trim(),
    timeoutMs: over.timeoutMs ?? (Number(env.REGISTRYHOUND_TIMEOUT_MS) || 20_000),
    userAgent: over.userAgent ?? `registryhound-mcp/${VERSION} (+https://registryhound.com/docs)`,
  };
}
