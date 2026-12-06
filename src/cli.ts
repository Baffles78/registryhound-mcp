#!/usr/bin/env node
// registryhound-mcp [--sse] [--port 3333] [--host 127.0.0.1] [--base-url URL] [--list-tools]
import { loadSettings, VERSION } from './config.js';
import { RegistryHoundMcp } from './server.js';
import { runStdio, startHttp } from './transports.js';

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const log = (m: string) => process.stderr.write(`[registryhound-mcp] ${m}\n`); // stdout is the protocol channel

if (flag('help') || flag('h')) {
  process.stdout.write(`registryhound-mcp ${VERSION}

Usage:
  registryhound-mcp                     stdio transport (default; for Claude Desktop, Claude Code, Cursor, ...)
  registryhound-mcp --sse [--port 3333] [--host 127.0.0.1]
                                        HTTP: GET /sse + POST /messages (SSE) and POST /mcp (Streamable HTTP)
  registryhound-mcp --list-tools        print the generated tool schemas and exit

Environment:
  REGISTRYHOUND_API_KEY      x-api-key for paid tools (without it, paid tools return x402 payment offers)
  REGISTRYHOUND_BASE_URL     default https://registryhound.com
  REGISTRYHOUND_OPENAPI_URL  default <base>/openapi.json
  REGISTRYHOUND_TIMEOUT_MS   default 20000
  MCP_HTTP_TOKEN             require "Authorization: Bearer <token>" on the HTTP transport
  MCP_ALLOWED_ORIGINS        comma list of extra browser origins allowed on the HTTP transport
`);
  process.exit(0);
}
if (flag('version')) { process.stdout.write(`${VERSION}\n`); process.exit(0); }

const settings = loadSettings(process.env, { ...(opt('base-url') ? { baseUrl: opt('base-url') } : {}) });
const mcp = new RegistryHoundMcp(settings, fetch, log);

if (flag('list-tools')) {
  const tools = await mcp.getTools();
  process.stdout.write(JSON.stringify(tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), null, 2) + '\n');
  process.exit(0);
}

if (flag('sse') || flag('http')) {
  const port = Number(opt('port') ?? process.env.PORT ?? 3333);
  const host = opt('host') ?? '127.0.0.1';
  await startHttp(mcp, {
    host, port,
    token: process.env.MCP_HTTP_TOKEN || undefined,
    allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean),
  });
  log(`listening on http://${host}:${port} (GET /sse, POST /mcp) for ${settings.baseUrl}${settings.apiKey ? ' with API key' : ' (keyless: x402 offers)'}`);
} else {
  log(`stdio ready for ${settings.baseUrl}${settings.apiKey ? ' with API key' : ' (keyless: x402 offers)'}`);
  await runStdio(mcp);
}
