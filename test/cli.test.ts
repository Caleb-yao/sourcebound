import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Io, main } from '../src/cli.js';
import { Store } from '../src/core/store.js';
import { cleanup, LANDLORD, tempDir } from './helpers.js';

let dir: string;
let home: string;

beforeEach(() => {
  dir = tempDir();
  home = join(dir, 'store');
});

afterEach(() => cleanup(dir));

async function run(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const io: Io = {
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    readStdin: async () => stdin,
    env: {},
  };
  const code = await main([...args, '--home', home], io);
  return { code, out, err };
}

describe('sourcebound CLI', () => {
  it('captures from a file, recalls, shows and lists', async () => {
    const file = join(dir, 'landlord.txt');
    writeFileSync(file, LANDLORD);
    expect(await run(['capture', file, '--kind', 'message', '--origin', 'Morgan'])).toMatchObject({ code: 0, out: expect.stringContaining('Saved src_1') });

    Store.open(home).remember({ statement: 'Bond unchanged.', evidence: [{ source_id: 'src_1', quote: 'The bond stays the same' }] });

    const recall = await run(['recall', 'bond']);
    expect(recall.out).toContain('fact_1  Bond unchanged.  [current]');
    expect(recall.out).toContain('"The bond stays the same"');

    expect((await run(['show', 'src_1'])).out).toContain(LANDLORD);
    expect((await run(['show', 'fact_1'])).out).toContain('asserted');
    expect((await run(['list'])).out).toContain('fact_1');
    expect((await run(['list', '--sources'])).out).toContain('src_1  message, Morgan');
  });

  it('captures from stdin as the user and drops a byte order mark', async () => {
    const result = await run(['capture', '--json'], '﻿Saved from a pipe.');
    expect(JSON.parse(result.out)).toMatchObject({ source_id: 'src_1', duplicate: false });
    expect(Store.open(home).readSource({ source_id: 'src_1' }).text).toBe('Saved from a pipe.');
    expect(Store.open(home).getSource('src_1')?.captured_via).toEqual({ by: 'user', transport: 'cli' });
  });

  it('audits, and exits 1 when an original was altered', async () => {
    await run(['capture', '-'], LANDLORD);
    expect((await run(['audit'])).code).toBe(0);
    const sha = Store.open(home).getSource('src_1')!.sha256;
    const path = join(home, 'blobs', 'sha256', sha.slice(0, 2), sha);
    chmodSync(path, 0o644);
    writeFileSync(path, 'tampered');
    const audit = await run(['audit']);
    expect(audit.code).toBe(1);
    expect(audit.out).toContain('was changed on disk');
  });

  it('forgets only with --reason and --yes', async () => {
    await run(['capture', '-'], LANDLORD);
    expect((await run(['forget', 'src_1', '--reason', 'privacy'])).code).toBe(1);
    const done = await run(['forget', 'src_1', '--reason', 'privacy', '--yes']);
    expect(done).toMatchObject({ code: 0, out: expect.stringContaining('Forgot src_1') });
    expect(Store.open(home).getSource('src_1')?.forgotten?.reason).toBe('privacy');
  });

  it('reports usage errors with exit code 2 and store errors with exit code 1', async () => {
    expect((await run(['frobnicate'])).code).toBe(2);
    expect(await run(['show', 'src_9'])).toMatchObject({ code: 1, err: expect.stringContaining('SOURCE_NOT_FOUND') });
  });
});

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const run$ = promisify(execFile);

describe.skipIf(!existsSync(bin))('the built server as a separate process', () => {
  it('prints its version', () => {
    expect(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' }).trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('keeps ids sequential and the chain intact when several processes write at once', async () => {
    const writer = join(dir, 'writer.mjs');
    writeFileSync(
      writer,
      `import { Store } from ${JSON.stringify(pathToFileURL(join(dirname(bin), 'index.js')).href)};\n` +
        `const store = Store.open(process.argv[2]);\n` +
        `for (let i = 0; i < 15; i++) store.captureSource({ text: 'process ' + process.argv[3] + ', note ' + i });\n`,
    );
    await Promise.all([0, 1, 2, 3].map((n) => run$(process.execPath, [writer, home, String(n)])));
    const store = Store.open(home);
    expect(store.audit()).toMatchObject({ ok: true, records: 60, sources: 60, problems: [] });
    const ids = store.listSources().map((s) => s.source_id);
    expect(ids).toEqual(Array.from({ length: 60 }, (_, i) => `src_${i + 1}`));
  });

  it('serves MCP over stdio, as Claude Desktop runs it', async () => {
    const client = new Client({ name: 'spawn-test', version: '0.0.1' });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bin, 'serve', '--home', home], stderr: 'pipe' }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(5);
      const saved = await client.callTool({ name: 'capture_source', arguments: { text: LANDLORD } });
      expect(saved.structuredContent).toMatchObject({ source_id: 'src_1' });
    } finally {
      await client.close();
    }
    expect(Store.open(home).getSource('src_1')?.captured_via).toMatchObject({ by: 'assistant', client: 'spawn-test/0.0.1' });
  });
});
