// Tool schema generation from the RegistryHound OpenAPI document, x402 surfacing, JSON-RPC over stdio and HTTP.
// Run: npm run build && npm test   (test/openapi.fixture.json = the server's openApi() output)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { buildTools, loadSettings, RegistryHoundMcp, runStdio, startHttp, marketsFrom } from '../dist/index.js';

const spec = JSON.parse(readFileSync(new URL('./openapi.fixture.json', import.meta.url)));
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64');

/** Fake fetch: records requests, answers from a route table. */
function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    for (const [re, fn] of routes) if (re.test(String(url))) return fn(String(url), init);
    return new Response('{"error":"not_found"}', { status: 404, headers: { 'content-type': 'application/json' } });
  };
  f.calls = calls;
  return f;
}

const offer = { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '50000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0xabc' }] };
const routes = [
  [/openapi\.json$/, () => Response.json(spec)],
  [/\/search\.json\?/, () => Response.json({ query: 'acme', count: 1, results: [{ market: 'fmcsa', id: '1', name: 'ACME' }] })],
  [/\/fmcsa\/entity\/1\.md$/, () => new Response('# ACME\n', { headers: { 'content-type': 'text/markdown; charset=utf-8' } })],
  [/\/fmcsa\/entity\/1\.json$/, () => Response.json({ id: '1' })],
  [/\/api\/v1\/fmcsa\/triggers/, (_u, init) => init.headers['x-api-key'] || init.headers['payment-signature']
    ? new Response('{"count":0,"data":[]}', { headers: { 'content-type': 'application/json', 'x-next-cursor': '99', ...(init.headers['payment-signature'] ? { 'payment-response': b64({ success: true, transaction: '0xtx' }) } : {}) } })
    : new Response(JSON.stringify(offer), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': b64(offer) } })],
  [/\/api\/v1\/resolve/, () => new Response(JSON.stringify(offer), { status: 402, headers: { 'payment-required': b64(offer) } })],
];

test('tools are generated from the OpenAPI document', () => {
  const tools = buildTools(spec, loadSettings({}), fakeFetch([]));
  assert.deepEqual(tools.map(t => t.name), ['search_registries', 'get_entity', 'get_triggers', 'resolve_entity', 'screen_entities']);
  const markets = marketsFrom(spec);
  assert.ok(markets.includes('fmcsa') && markets.includes('grants'));
  const byName = Object.fromEntries(tools.map(t => [t.name, t]));
  assert.deepEqual(byName.search_registries.inputSchema.required, ['q']);
  assert.deepEqual(byName.search_registries.inputSchema.properties.market.enum, ['all', ...markets]);
  assert.deepEqual(byName.get_entity.inputSchema.properties.market.enum, markets);
  assert.deepEqual(byName.get_entity.inputSchema.required, ['market', 'id']);
  const tp = byName.get_triggers.inputSchema.properties;
  for (const k of ['market', 'since', 'until', 'type', 'state', 'limit', 'cursor', 'payment_signature']) assert.ok(tp[k], `get_triggers.${k}`);
  assert.equal(tp.format, undefined);
  assert.equal(tp.limit.maximum, spec.paths['/api/v1/{market}/triggers'].get.parameters.find(p => p.name === 'limit').schema.maximum);
  assert.match(byName.get_triggers.description, /\$0\.05 USDC/);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.annotations.readOnlyHint, true);
    JSON.stringify(t.inputSchema); // serializable
  }
});

test('resolve_entity picks up /api/v1/resolve parameters when the spec documents them', () => {
  const s2 = structuredClone(spec);
  s2.paths['/api/v1/resolve'] = { get: { operationId: 'resolveEntity', 'x-x402': { priceUsd: '0.025' }, parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }, { name: 'uei', in: 'query', schema: { type: 'string' } }] } };
  const t = buildTools(s2, loadSettings({}), fakeFetch([])).find(x => x.name === 'resolve_entity');
  assert.deepEqual(Object.keys(t.inputSchema.properties), ['q', 'uei', 'payment_signature', 'idempotency_key']);
  assert.match(t.description, /\$0\.025/);
});

test('fallback schemas when openapi.json is unreachable', async () => {
  const mcp = new RegistryHoundMcp(loadSettings({}), fakeFetch([]));
  const r = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(r.result.tools.length, 5);
  assert.ok(r.result.tools.find(t => t.name === 'get_entity').inputSchema.properties.market.enum.includes('fmcsa'));
});

test('get_entity defaults to the free Markdown dossier and never sends the API key there', async () => {
  const f = fakeFetch(routes);
  const mcp = new RegistryHoundMcp(loadSettings({ REGISTRYHOUND_API_KEY: 'rh_live_x' }), f);
  const r = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_entity', arguments: { market: 'fmcsa', id: '1' } } });
  assert.equal(r.result.content[0].text, '# ACME\n');
  const c = f.calls.find(x => x.url.endsWith('/fmcsa/entity/1.md'));
  assert.equal(c.headers['x-api-key'], undefined);
  assert.equal(c.headers.accept, 'text/markdown');
});

test('paid tool without a key surfaces the x402 offer; payment_signature is forwarded and the receipt returned', async () => {
  const f = fakeFetch(routes);
  const mcp = new RegistryHoundMcp(loadSettings({}), f);
  let r = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_triggers', arguments: { market: 'fmcsa', type: 'new_registration', limit: 5 } } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Payment required \(HTTP 402, x402 v2\)/);
  assert.deepEqual(r.result.structuredContent.payment_required, offer);
  assert.match(f.calls.at(-1).url, /\/api\/v1\/fmcsa\/triggers\?type=new_registration&limit=5$/);
  r = await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_triggers', arguments: { market: 'fmcsa', payment_signature: 'c2ln' } } });
  assert.equal(f.calls.at(-1).headers['payment-signature'], 'c2ln');
  assert.ok(!r.result.isError);
  assert.match(r.result.content[0].text, /next_cursor: 99/);
  assert.match(r.result.content[0].text, /PAYMENT-RESPONSE: \{"success":true,"transaction":"0xtx"\}/);
});

test('paid tool with REGISTRYHOUND_API_KEY sends x-api-key', async () => {
  const f = fakeFetch(routes);
  const mcp = new RegistryHoundMcp(loadSettings({ REGISTRYHOUND_API_KEY: 'rh_live_k' }), f);
  const r = await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_triggers', arguments: { market: 'fmcsa' } } });
  assert.ok(!r.result.isError);
  assert.equal(f.calls.at(-1).headers['x-api-key'], 'rh_live_k');
});

test('JSON-RPC basics: initialize, unknown method, missing argument, notifications', async () => {
  const mcp = new RegistryHoundMcp(loadSettings({}), fakeFetch(routes));
  const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'registryhound');
  assert.ok(init.result.capabilities.tools);
  assert.equal(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'nope' })).error.code, -32601);
  const miss = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_entity', arguments: { market: 'fmcsa' } } });
  assert.equal(miss.result.isError, true);
  assert.equal((await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'zzz' } })).error.code, -32602);
});

test('stdio transport: newline-delimited JSON-RPC', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const lines = [];
  output.on('data', d => lines.push(...String(d).split('\n').filter(Boolean)));
  const done = runStdio(new RegistryHoundMcp(loadSettings({}), fakeFetch(routes)), input, output);
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\nnot json\n');
  input.end('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_registries","arguments":{"q":"acme"}}}\n');
  await done;
  const msgs = lines.map(l => JSON.parse(l));
  assert.equal(msgs.length, 3);
  assert.equal(msgs.find(m => m.id === 1).result.protocolVersion, '2025-06-18');
  assert.equal(msgs.find(m => m.error)?.error.code, -32700);
  assert.match(msgs.find(m => m.id === 2).result.content[0].text, /"ACME"/);
});

test('HTTP transport: SSE endpoint event + message, and POST /mcp', async () => {
  const server = await startHttp(new RegistryHoundMcp(loadSettings({}), fakeFetch(routes)), { host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":7,"method":"tools/list"}' });
    assert.equal((await r.json()).result.tools.length, 5);
    assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
    const ctrl = new AbortController();
    const sse = await fetch(`${base}/sse`, { signal: ctrl.signal });
    const reader = sse.body.getReader();
    let buf = '';
    const until = async re => { while (!re.test(buf)) buf += new TextDecoder().decode((await reader.read()).value); return buf.match(re); };
    const ep = (await until(/event: endpoint\ndata: (\S+)\n/))[1];
    const p = await fetch(base + ep, { method: 'POST', body: '{"jsonrpc":"2.0","id":9,"method":"ping"}' });
    assert.equal(p.status, 202);
    const m = await until(/event: message\ndata: (.+)\n/);
    assert.deepEqual(JSON.parse(m[1]), { jsonrpc: '2.0', id: 9, result: {} });
    ctrl.abort();
  } finally { server.closeAllConnections?.(); server.close(); }
});

test('screen_entities POSTs the rows as JSON with the API key', async () => {
  let seen;
  const f = fakeFetch([[/\/api\/v1\/screen$/, (_u, init) => { seen = init; return new Response('{"summary":{"rows":1}}', { headers: { 'content-type': 'application/json' } }); }]]);
  const tool = buildTools(spec, loadSettings({ REGISTRYHOUND_API_KEY: 'rh_live_test' }), f).find(t => t.name === 'screen_entities');
  const r = await tool.run({ rows: [{ name: 'Acme LLC', state: 'TX' }], markets: 'ofac' });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers['x-api-key'], 'rh_live_test');
  assert.deepEqual(JSON.parse(seen.body), { rows: [{ name: 'Acme LLC', state: 'TX' }], markets: 'ofac' });
  assert.match(r.content[0].text, /"rows":1/);
});

test('package.json, package-lock.json, server.json and VERSION agree; registry description fits', async () => {
  const { VERSION } = await import('../dist/index.js');
  const read = f => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url)));
  const pkg = read('package.json'), lock = read('package-lock.json'), server = read('server.json');
  assert.equal(VERSION, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.name, pkg.mcpName);
  assert.ok(server.description.length <= 100, `server.json description is ${server.description.length} chars; the MCP Registry allows 100`);
});
