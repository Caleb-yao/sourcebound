import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/core/store.js';
import { serveHttp } from '../src/server/http.js';
import { createServer } from '../src/server/server.js';
import { alterOriginal, cleanup, LANDLORD, tempDir } from './helpers.js';

let dir: string;
let store: Store;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = tempDir();
  store = Store.open(dir);
});

afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  cleanup(dir);
});

type Era = 'legacy' | 'modern';

/** Connects a real SDK client through the same entry point `sourcebound serve` uses. */
async function connect(era: Era): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createServer(store, { transport: 'stdio' }), { transport: serverSide });
  const client = new Client(
    { name: 'test-client', version: '1.2.3' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await client.connect(clientSide);
  closers.push(async () => {
    await client.close();
    await handle.close();
  });
  return client;
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n');
}

describe.each<Era>(['legacy', 'modern'])('MCP over stdio, %s protocol', (era) => {
  it('lists the five tools with their annotations and no tool that edits or deletes', async () => {
    const client = await connect(era);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['capture_source', 'read_source', 'recall', 'remember', 'retract']);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.recall?.annotations?.readOnlyHint).toBe(true);
    expect(byName.read_source?.annotations?.readOnlyHint).toBe(true);
    expect(byName.capture_source?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
  });

  it('runs the demo: save, remember, refuse an unsupported fact, recall with quotes, admit no record', async () => {
    const client = await connect(era);

    const saved = await client.callTool({
      name: 'capture_source',
      arguments: { text: LANDLORD, kind: 'message', origin: 'Morgan (landlord)' },
    });
    expect(saved.structuredContent).toMatchObject({ source_id: 'src_1', duplicate: false });

    const fact = await client.callTool({
      name: 'remember',
      arguments: {
        statement: 'Rent rises to $620 a week from 1 March.',
        evidence: [{ source_id: 'src_1', quote: 'rent goes up to $620 a week from 1 March' }],
      },
    });
    expect(fact.isError).toBeFalsy();
    expect(fact.structuredContent).toMatchObject({ fact_id: 'fact_1' });

    const refused = await client.callTool({
      name: 'remember',
      arguments: { statement: 'Pets are allowed.', evidence: [{ source_id: 'src_1', quote: 'pets are fine with me' }] },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('QUOTE_NOT_FOUND');

    const answer = await client.callTool({ name: 'recall', arguments: { query: 'rent March' } });
    expect(answer.structuredContent).toMatchObject({
      found: true,
      facts: [{ fact_id: 'fact_1', evidence: [{ quote: 'rent goes up to $620 a week from 1 March', integrity: 'ok' }] }],
    });

    const nothing = await client.callTool({ name: 'recall', arguments: { query: 'pets' } });
    expect(nothing.structuredContent).toMatchObject({ found: false });

    const context = await client.callTool({ name: 'read_source', arguments: { source_id: 'src_1', start: 0, end: 6 } });
    expect(context.structuredContent).toMatchObject({ text: 'Hi Sam' });
  });

  it('records the client that saved an original, from the protocol rather than the arguments', async () => {
    const client = await connect(era);
    await client.callTool({ name: 'capture_source', arguments: { text: LANDLORD } });
    expect(store.getSource('src_1')?.captured_via).toEqual({ by: 'assistant', client: 'test-client/1.2.3', transport: 'stdio' });
  });

  it('returns tool errors the model can act on, with the closest real passage', async () => {
    const client = await connect(era);
    await client.callTool({ name: 'capture_source', arguments: { text: LANDLORD } });
    const result = await client.callTool({
      name: 'remember',
      arguments: { statement: 'Rent is $640.', evidence: [{ source_id: 'src_1', quote: 'rent goes up to $640 a week from 1 March' }] },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Closest passage in src_1');
    expect(textOf(result)).toContain('$620');
  });

  it('reports an original changed on disk at the next recall, while the server keeps running', async () => {
    const client = await connect(era);
    await client.callTool({ name: 'capture_source', arguments: { text: LANDLORD } });
    await client.callTool({
      name: 'remember',
      arguments: {
        statement: 'Rent rises to $620 a week from 1 March.',
        evidence: [{ source_id: 'src_1', quote: 'rent goes up to $620 a week from 1 March' }],
      },
    });
    const before = await client.callTool({ name: 'recall', arguments: { query: 'rent March' } });
    expect(before.structuredContent).toMatchObject({ facts: [{ fact_id: 'fact_1', evidence: [{ integrity: 'ok' }] }] });

    alterOriginal(dir, store.getSource('src_1')!.sha256, LANDLORD.replace('$620', '$520'));

    const after = await client.callTool({ name: 'recall', arguments: { query: 'rent March' } });
    expect(after.structuredContent).toMatchObject({
      facts: [{ fact_id: 'fact_1', evidence: [{ quote: null, integrity: 'altered' }] }],
    });
  });
});

describe('MCP over HTTP', () => {
  async function start(token?: string) {
    const handle = await serveHttp(store, { host: '127.0.0.1', port: 0, path: '/mcp', ...(token !== undefined && { token }) });
    closers.push(handle.close);
    return handle;
  }

  it('serves the tools to a client that presents the token', async () => {
    const { url } = await start('s3cret');
    const client = new Client({ name: 'http-client', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: 'Bearer s3cret' } } }),
    );
    closers.push(() => client.close());
    await client.callTool({ name: 'capture_source', arguments: { text: LANDLORD } });
    const result = await client.callTool({ name: 'recall', arguments: { query: 'bond' } });
    expect(result.structuredContent).toMatchObject({ found: true });
    expect(store.getSource('src_1')?.captured_via.transport).toBe('http');
  });

  it('rejects requests without the token, from foreign browser origins, and to other paths', async () => {
    const { url } = await start('s3cret');
    const post = (headers: Record<string, string>, target = url) =>
      fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: 'Bearer s3cret', origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ authorization: 'Bearer s3cret' }, url.replace('/mcp', '/other'))).status).toBe(404);
  });
});
