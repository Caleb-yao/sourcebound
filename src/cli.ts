import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { SourceboundError } from './core/errors.js';
import { Store } from './core/store.js';
import { type RecalledEvidence, type RecalledFact, SOURCE_KINDS, type SourceKind, type Via } from './core/types.js';
import { serveHttp } from './server/http.js';
import { createServer } from './server/server.js';

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  readStdin: () => Promise<string>;
  env: Record<string, string | undefined>;
}

const USER: Via = { by: 'user', transport: 'cli' };

const USAGE = `sourcebound: an MCP memory where every fact must quote its source.

Usage: sourcebound <command> [options]

Commands:
  serve                      Run the MCP server over stdio (Claude Desktop, Claude Code, Codex)
  serve --http               Run it over Streamable HTTP instead
                             [--host 127.0.0.1] [--port 8787] [--path /mcp] [--token <secret>]
  capture [file]             Save an original from a file, or from stdin, as yourself
                             [--kind email] [--title <text>] [--origin <text>] [--occurred-at 2026-03-01]
  recall <words...>          Search facts and originals [--subject <key>] [--history] [--limit 5]
  show <src_N|fact_N>        Show an original, or a fact with its evidence
  list                       List current facts [--history] [--sources]
  audit                      Check the ledger chain and every original (exit code 1 on problems)
  forget <src_N> --reason <why> --yes
                             Remove an original for privacy. People only: no MCP tool can do this.

Options:
  --home <dir>               Store location (default: $SOURCEBOUND_HOME, else ~/.sourcebound)
  --json                     Print JSON
  -h, --help                 Show this help
  -v, --version              Show the version
`;

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function describeEvidence(e: RecalledEvidence): string {
  const where = e.source
    ? [e.source.kind, e.source.origin, e.source.title].filter(Boolean).join(', ') + `, saved ${e.source.captured_at.slice(0, 10)}`
    : 'unknown source';
  const quote = e.quote === null ? `[quote unavailable: original ${e.integrity}]` : `"${oneLine(e.quote, 200)}"`;
  return `${quote}  (${e.source_id}: ${where})`;
}

function describeFact(fact: RecalledFact): string[] {
  const lines = [`${fact.fact_id}  ${fact.statement}  [${fact.status}${fact.superseded_by ? ` by ${fact.superseded_by}` : ''}]`];
  if (fact.retracted_reason) lines.push(`        retracted: ${fact.retracted_reason}`);
  for (const e of fact.evidence) lines.push(`        ${describeEvidence(e)}`);
  return lines;
}

/** Runs one CLI command and resolves with its exit code. `serve` resolves only when it fails to start. */
export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        home: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        http: { type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
        path: { type: 'string' },
        token: { type: 'string' },
        kind: { type: 'string' },
        title: { type: 'string' },
        origin: { type: 'string' },
        'occurred-at': { type: 'string' },
        subject: { type: 'string' },
        history: { type: 'boolean' },
        limit: { type: 'string' },
        sources: { type: 'boolean' },
        reason: { type: 'string' },
        yes: { type: 'boolean' },
      },
    });
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;

  if (values.version) {
    io.out(`${version()}\n`);
    return 0;
  }
  if (values.help || command === undefined || command === 'help') {
    io.out(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  const home = resolve(values.home ?? io.env.SOURCEBOUND_HOME ?? join(homedir(), '.sourcebound'));
  const print = (value: unknown, human: () => string[]): void => {
    io.out(values.json ? `${JSON.stringify(value, null, 2)}\n` : `${human().join('\n')}\n`);
  };

  try {
    const store = Store.open(home);
    switch (command) {
      case 'serve': {
        if (values.http) {
          const port = Number.parseInt(values.port ?? '8787', 10);
          const handle = await serveHttp(store, {
            host: values.host ?? '127.0.0.1',
            port,
            path: values.path ?? '/mcp',
            ...(values.token !== undefined && { token: values.token }),
          });
          io.err(`sourcebound ${version()}: serving ${home} at ${handle.url}${values.token ? ' (token required)' : ''}\n`);
          if (!values.token && (values.host ?? '127.0.0.1') !== '127.0.0.1') {
            io.err('warning: listening beyond this computer without --token. Anyone who can reach it can read your memory.\n');
          }
        } else {
          serveStdio(() => createServer(store, { transport: 'stdio' }));
          io.err(`sourcebound ${version()}: serving ${home} over stdio\n`);
        }
        return await new Promise<number>(() => {});
      }

      case 'capture': {
        const file = rest[0];
        const raw = file === undefined || file === '-' ? await io.readStdin() : readFileSync(file, 'utf8');
        const kind = (values.kind ?? (file?.toLowerCase().endsWith('.eml') ? 'email' : 'other')) as SourceKind;
        if (!SOURCE_KINDS.includes(kind)) throw new SourceboundError('INVALID_INPUT', `--kind must be one of: ${SOURCE_KINDS.join(', ')}.`);
        const result = store.captureSource(
          {
            text: stripBom(raw),
            kind,
            ...(values.title !== undefined && { title: values.title }),
            ...(values.origin !== undefined && { origin: values.origin }),
            ...(values['occurred-at'] !== undefined && { occurred_at: values['occurred-at'] }),
          },
          USER,
        );
        print(result, () => [
          result.duplicate
            ? `Already saved as ${result.source_id}.`
            : `Saved ${result.source_id} (${result.chars} characters, sha256 ${result.sha256.slice(0, 12)}…).`,
        ]);
        return 0;
      }

      case 'recall': {
        if (rest.length === 0) throw new SourceboundError('INVALID_INPUT', 'Give the words to search for.');
        const result = store.recall({
          query: rest.join(' '),
          ...(values.subject !== undefined && { subject: values.subject }),
          include_history: values.history === true,
          ...(values.limit !== undefined && { limit: Number.parseInt(values.limit, 10) }),
        });
        print(result, () => {
          const lines: string[] = [];
          for (const fact of result.facts) lines.push(...describeFact(fact));
          for (const p of result.passages) lines.push(`passage ${p.source_id} [${p.start}-${p.end}]  "${oneLine(p.text, 200)}"`);
          if (result.note) lines.push(result.note);
          lines.push(`(searched ${result.searched.facts} facts and ${result.searched.sources} originals)`);
          return lines;
        });
        return 0;
      }

      case 'show': {
        const id = rest[0];
        if (id === undefined) throw new SourceboundError('INVALID_INPUT', 'Give a source or fact id.');
        if (id.startsWith('fact_')) {
          const fact = store.getFact(id);
          if (!fact) throw new SourceboundError('FACT_NOT_FOUND', `No fact has the id ${id}.`);
          print(fact, () => [...describeFact(fact), `        asserted ${fact.asserted_at} by ${fact.asserted_via.by}${fact.asserted_via.client ? ` (${fact.asserted_via.client})` : ''}`]);
        } else {
          const info = store.getSource(id);
          if (!info) throw new SourceboundError('SOURCE_NOT_FOUND', `No saved source has the id ${id}.`);
          if (info.forgotten) {
            print(info, () => [`${id} was forgotten on ${info.forgotten!.at}: ${info.forgotten!.reason}`]);
          } else {
            const read = store.readSource({ source_id: id });
            print({ ...info, text: read.text, truncated: read.truncated }, () => [
              `${id}  ${[info.kind, info.origin, info.title].filter(Boolean).join(', ')}`,
              `saved ${info.captured_at} by ${info.captured_via.by}${info.captured_via.client ? ` (${info.captured_via.client})` : ''}` +
                (info.occurred_at ? `; written ${info.occurred_at}` : ''),
              `sha256 ${info.sha256}`,
              '',
              read.text,
              ...(read.truncated ? ['', `[truncated; use --json with read_source offsets for the rest]`] : []),
            ]);
          }
        }
        return 0;
      }

      case 'list': {
        if (values.sources) {
          const sources = store.listSources();
          print(sources, () =>
            sources.length === 0
              ? ['No originals saved yet.']
              : sources.map(
                  (s) =>
                    `${s.source_id}  ${s.forgotten ? '[forgotten] ' : ''}${[s.kind, s.origin, s.title].filter(Boolean).join(', ')}  (${s.chars} chars, ${s.captured_at.slice(0, 10)})`,
                ),
          );
        } else {
          const facts = store.listFacts({ includeHistory: values.history === true });
          print(facts, () => (facts.length === 0 ? ['No facts stored yet.'] : facts.flatMap(describeFact)));
        }
        return 0;
      }

      case 'audit': {
        const report = store.audit();
        print(report, () => [
          report.ok ? 'OK' : `PROBLEMS FOUND (${report.problems.length})`,
          `${report.records} records, ${report.sources} originals, ${report.facts} facts.`,
          report.head ? `Head: seq ${report.head.seq}, ${report.head.hash}` : 'The ledger is empty.',
          ...report.problems.map((p) => `problem: ${p.message}`),
          ...report.warnings.map((w) => `warning: ${w}`),
        ]);
        return report.ok ? 0 : 1;
      }

      case 'forget': {
        const id = rest[0];
        if (id === undefined || values.reason === undefined) {
          throw new SourceboundError('INVALID_INPUT', 'Usage: sourcebound forget <src_N> --reason <why> --yes');
        }
        if (!values.yes) {
          io.err(`This removes the original of ${id} from disk for good; facts citing it lose their quotes. Add --yes to go ahead.\n`);
          return 1;
        }
        const result = store.forget(id, values.reason, USER);
        print(result, () => [
          `Forgot ${result.source_id}.${result.removed_original ? ' Its original was deleted.' : ' Another saved source has the same text, so the file stays.'}`,
          ...(result.affected_facts.length > 0 ? [`Facts citing it: ${result.affected_facts.join(', ')}`] : []),
        ]);
        return 0;
      }

      default:
        io.err(`Unknown command "${command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof SourceboundError) {
      io.err(`error: ${error.code}: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
