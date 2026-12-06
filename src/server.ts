// Transport-agnostic MCP (JSON-RPC 2.0) handler: initialize, ping, tools/list, tools/call.
import { VERSION, type Settings } from './config.js';
import { buildTools, loadSpec, type Tool } from './tools.js';

type Json = Record<string, any>;
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export interface RpcMessage { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: Json; result?: unknown; error?: unknown }

const INSTRUCTIONS = 'RegistryHound republishes U.S. public government registries (motor carriers, aircraft, SEC filers, NPI providers, OSHA inspections, federal awards and more) and detects changes in them. Typical flow: search_registries -> get_entity (Markdown dossier, free) -> get_triggers / resolve_entity / screen_entities (paid: API key or x402). Not a consumer reporting agency: never use results for FCRA purposes (credit, insurance, employment, housing); verify with the linked primary source.';

export class RegistryHoundMcp {
  private tools: Promise<Tool[]> | null = null;
  constructor(readonly settings: Settings, private readonly fetchImpl: typeof fetch = fetch, private readonly log: (m: string) => void = () => {}) {}

  /** Tools are generated once from /openapi.json (lazily, so start-up never blocks on the network). */
  getTools(): Promise<Tool[]> {
    if (!this.tools) {
      this.tools = loadSpec(this.settings, this.fetchImpl).then(spec => {
        this.log(spec ? `loaded ${this.settings.openapiUrl}` : `could not load ${this.settings.openapiUrl}; using built-in tool schemas`);
        return buildTools(spec, this.settings, this.fetchImpl);
      });
    }
    return this.tools;
  }

  /** Handle one message or a batch. Returns the response(s), or null for notifications / responses. */
  async handle(msg: RpcMessage | RpcMessage[]): Promise<RpcMessage | RpcMessage[] | null> {
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map(m => this.handleOne(m)))).filter((m): m is RpcMessage => m !== null);
      return out.length ? out : null;
    }
    return this.handleOne(msg);
  }

  private async handleOne(m: RpcMessage): Promise<RpcMessage | null> {
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    if (!m.method) return null; // a response to us (we never send requests)
    const isNotification = m.id === undefined;
    try {
      const result = await this.dispatch(m.method, m.params ?? {});
      return isNotification ? null : { jsonrpc: '2.0', id: m.id ?? null, result };
    } catch (e: any) {
      if (isNotification) return null;
      return { jsonrpc: '2.0', id: m.id ?? null, error: { code: e?.code ?? -32603, message: e?.message ?? 'Internal error' } };
    }
  }

  private async dispatch(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const asked = String(params.protocolVersion ?? '');
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'registryhound', title: 'RegistryHound', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping': return {};
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {};
      case 'tools/list': {
        const tools = await this.getTools();
        return { tools: tools.map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) };
      }
      case 'tools/call': {
        const tools = await this.getTools();
        const tool = tools.find(t => t.name === params.name);
        if (!tool) throw Object.assign(new Error(`Unknown tool: ${params.name}`), { code: -32602 });
        const args = (params.arguments ?? {}) as Json;
        for (const r of (tool.inputSchema.required ?? []) as string[])
          if (args[r] === undefined || args[r] === '') return { content: [{ type: 'text', text: `Missing required argument: ${r}` }], isError: true };
        try {
          return await tool.run(args);
        } catch (e: any) {
          const msg = e?.name === 'AbortError' ? `Timed out after ${this.settings.timeoutMs} ms` : String(e?.message ?? e);
          return { content: [{ type: 'text', text: `Request failed: ${msg}` }], isError: true };
        }
      }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  }
}
