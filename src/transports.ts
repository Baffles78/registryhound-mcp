// stdio (newline-delimited JSON-RPC) and HTTP transports: legacy HTTP+SSE (GET /sse + POST /messages)
// and Streamable HTTP in JSON-response mode (POST /mcp). Only node: built-ins.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { RegistryHoundMcp, RpcMessage } from './server.js';

const PARSE_ERROR = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };

export function runStdio(mcp: RegistryHoundMcp, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let buf = '';
  const write = (m: unknown) => output.write(JSON.stringify(m) + '\n');
  const pending = new Set<Promise<void>>();
  const onLine = (line: string) => {
    if (!line.trim()) return;
    let msg: RpcMessage;
    try { msg = JSON.parse(line); } catch { write(PARSE_ERROR); return; }
    const p = mcp.handle(msg).then(r => { if (r) write(r); }).finally(() => pending.delete(p));
    pending.add(p);
  };
  input.setEncoding?.('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
  });
  return new Promise(resolve => input.on('end', async () => { if (buf) onLine(buf); await Promise.all(pending); resolve(); }));
}

export interface HttpOptions { host: string; port: number; token?: string; allowedOrigins?: string[] }

const readBody = (req: IncomingMessage, max = 1_000_000) => new Promise<string>((resolve, reject) => {
  let size = 0; const parts: Buffer[] = [];
  req.on('data', (c: Buffer) => { size += c.length; if (size > max) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  req.on('error', reject);
});

export function startHttp(mcp: RegistryHoundMcp, o: HttpOptions): Promise<Server> {
  const sessions = new Map<string, ServerResponse>();
  const local = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    // DNS-rebinding guard: browsers send Origin; only localhost (or listed origins) may call.
    const origin = req.headers.origin;
    if (origin && !local(origin) && !(o.allowedOrigins ?? []).includes(origin)) return json(403, { error: 'origin_not_allowed' });
    if (o.token && req.headers.authorization !== `Bearer ${o.token}`) return json(401, { error: 'unauthorized' });

    if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true });

    // Legacy HTTP+SSE: the stream announces where to POST, responses come back as "message" events.
    if (req.method === 'GET' && url.pathname === '/sse') {
      const id = randomUUID();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: endpoint\ndata: /messages?sessionId=${id}\n\n`);
      sessions.set(id, res);
      const ka = setInterval(() => res.write(': keep-alive\n\n'), 25_000);
      req.on('close', () => { clearInterval(ka); sessions.delete(id); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const stream = sessions.get(url.searchParams.get('sessionId') ?? '');
      if (!stream) return json(404, { error: 'unknown_session' });
      let msg: RpcMessage;
      try { msg = JSON.parse(await readBody(req)); } catch { return json(400, PARSE_ERROR); }
      res.writeHead(202).end('Accepted');
      const out = await mcp.handle(msg);
      if (out) stream.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      return;
    }

    // Streamable HTTP (stateless, JSON responses).
    if (url.pathname === '/mcp') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      let msg: RpcMessage | RpcMessage[];
      try { msg = JSON.parse(await readBody(req)); } catch { return json(400, PARSE_ERROR); }
      const out = await mcp.handle(msg);
      if (!out) { res.writeHead(202).end(); return; }
      return json(200, out);
    }
    json(404, { error: 'not_found', endpoints: ['GET /sse', 'POST /messages?sessionId=', 'POST /mcp', 'GET /health'] });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => resolve(server));
  });
}
