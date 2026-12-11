import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Store } from '../core/store.js';
import { createServer } from './server.js';

export interface HttpOptions {
  host: string;
  port: number;
  /** URL path of the MCP endpoint. */
  path: string;
  /** When set, every request must carry `Authorization: Bearer <token>`. */
  token?: string;
  /** Browser origins allowed besides localhost. Requests without an Origin header (servers, CLIs) are allowed. */
  allowedOrigins?: string[];
  maxBodyBytes?: number;
}

export interface HttpHandle {
  url: string;
  close: () => Promise<void>;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function tokenMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (origin === undefined) return true;
  if (allowed.includes(origin)) return true;
  try {
    return LOOPBACK.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | 'too_large'> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) return 'too_large';
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Serves the store over MCP Streamable HTTP. It binds to 127.0.0.1 unless
 * told otherwise; put it behind a tunnel (with a token) to reach it from a
 * cloud client.
 */
export async function serveHttp(store: Store, options: HttpOptions): Promise<HttpHandle> {
  const handler = createMcpHandler(() => createServer(store, { transport: 'http' }), { legacy: 'stateless' });
  const allowed = options.allowedOrigins ?? [];
  const limit = options.maxBodyBytes ?? 4 * 1024 * 1024;

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== options.path) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found. The MCP endpoint is ' + options.path);
        return;
      }
      if (options.token !== undefined && !tokenMatches(req.headers.authorization, options.token)) {
        res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
        return;
      }
      if (!originAllowed(req.headers.origin, allowed)) {
        res.writeHead(403, { 'content-type': 'text/plain' }).end('Origin not allowed');
        return;
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE';
      const body = hasBody ? await readBody(req, limit) : undefined;
      if (body === 'too_large') {
        res.writeHead(413).end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const v of value) headers.append(name, v);
        else if (value !== undefined) headers.set(name, value);
      }
      const response = await handler.fetch(
        new Request(url, { method: req.method ?? 'GET', headers, ...(body !== undefined && { body }) }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        for await (const chunk of response.body) res.write(chunk);
      }
      res.end();
    } catch (error) {
      process.stderr.write(`sourcebound: HTTP request failed: ${String(error)}\n`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return {
    url: `http://${host}:${address.port}${options.path}`,
    close: async () => {
      await handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
