import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { BlobStore, sha256 } from './blobs.js';
import { type EvidenceProblem, SourceboundError } from './errors.js';
import { GENESIS, Ledger, type LedgerRecord, recordHash } from './ledger.js';
import { withLock } from './lock.js';
import { Bm25, queryTerms } from './search.js';
import {
  type Canonical,
  canonicalize,
  canonicalQuote,
  closestSentence,
  codePointLength,
  findQuote,
  sliceCodePoints,
  splitPassages,
  tokenize,
  wordWeight,
} from './text.js';
import {
  type AuditProblem,
  type AuditReport,
  type CaptureInput,
  type CaptureResult,
  type EvidenceInput,
  type FactInfo,
  type FactStatus,
  type ForgetResult,
  type ReadSourceInput,
  type ReadSourceResult,
  type RecallInput,
  type RecalledEvidence,
  type RecalledFact,
  type RecalledPassage,
  type RecallResult,
  type RememberInput,
  type RememberResult,
  type RetractInput,
  type RetractResult,
  SOURCE_KINDS,
  type SourceInfo,
  type SourceKind,
  type SourceSummary,
  type VerifiedEvidence,
  type Via,
} from './types.js';

export interface StoreOptions {
  /** Fewest words a quote may have (each Han or kana character counts as a word). Default 3. */
  minQuoteWords?: number;
  /** Most code points a quote may have. Default 600. */
  maxQuoteChars?: number;
  /** Most code points an original may have. Default 200,000. */
  maxSourceChars?: number;
  /** Most code points `read_source` returns at once. Default 20,000. */
  maxReadChars?: number;
  /** How long a write waits for another process's lock. Default 5 s. */
  lockTimeoutMs?: number;
  /** Clock, for tests. */
  now?: () => Date;
}

const LIBRARY: Via = { by: 'user', transport: 'library' };
const DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

type TextLookup = { ok: true; text: string } | { ok: false; integrity: 'missing' | 'altered' };
type ReadText = (source: SourceInfo) => TextLookup;

interface PassageDoc {
  source_id: string;
  start: number;
  end: number;
  text: string;
}

interface Index {
  version: number;
  facts: Bm25<FactInfo>;
  passages: Bm25<PassageDoc>;
}

function invalid(message: string): SourceboundError {
  return new SourceboundError('INVALID_INPUT', message);
}

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  if (!value.isWellFormed()) throw invalid(`${field} contains broken Unicode (a lone surrogate).`);
  if (value.trim().length === 0) throw invalid(`${field} is empty.`);
  if (codePointLength(value) > max) throw invalid(`${field} is longer than ${max} characters.`);
  return value;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return requireString(value, field, max).trim();
}

function captureKey(source: Pick<SourceInfo, 'sha256' | 'kind' | 'title' | 'origin' | 'occurred_at'>): string {
  return JSON.stringify([source.sha256, source.kind, source.title ?? null, source.origin ?? null, source.occurred_at ?? null]);
}

/**
 * A memory store on disk. Every fact must cite verbatim passages of saved
 * originals; originals are never changed. All state lives in an append-only
 * ledger plus content-addressed originals, so this object can always be
 * rebuilt from disk, and several processes can share one store.
 */
export class Store {
  readonly dir: string;
  private readonly ledger: Ledger;
  private readonly blobs: BlobStore;
  private readonly lockPath: string;
  private readonly minQuoteWords: number;
  private readonly maxQuoteChars: number;
  private readonly maxSourceChars: number;
  private readonly maxReadChars: number;
  private readonly lockTimeoutMs: number;
  private readonly clock: () => Date;

  private offset = 0;
  private last: LedgerRecord | undefined;
  private sourceCount = 0;
  private factCount = 0;
  private version = 0;
  private readonly sources = new Map<string, SourceInfo>();
  private readonly facts = new Map<string, FactInfo>();
  private readonly captureKeys = new Map<string, string>();
  private readonly texts = new Map<string, string>();
  private readonly canonicals = new Map<string, Canonical>();
  private index: Index | undefined;

  private constructor(dir: string, options: StoreOptions) {
    this.dir = dir;
    this.ledger = new Ledger(join(dir, 'ledger.jsonl'));
    this.blobs = new BlobStore(join(dir, 'blobs'));
    this.lockPath = join(dir, 'ledger.lock');
    this.minQuoteWords = options.minQuoteWords ?? 3;
    this.maxQuoteChars = options.maxQuoteChars ?? 600;
    this.maxSourceChars = options.maxSourceChars ?? 200_000;
    this.maxReadChars = options.maxReadChars ?? 20_000;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.clock = options.now ?? (() => new Date());
  }

  /** Opens (and creates, if needed) the store in `dir`. */
  static open(dir: string, options: StoreOptions = {}): Store {
    mkdirSync(dir, { recursive: true });
    const store = new Store(dir, options);
    store.refresh();
    return store;
  }

  // ---------------------------------------------------------------- writes

  /** Saves an original verbatim. Saving the same text with the same details again returns the first id. */
  captureSource(input: CaptureInput, via: Via = LIBRARY): CaptureResult {
    if (typeof input?.text !== 'string') throw invalid('text must be a string.');
    if (!input.text.isWellFormed()) throw invalid('text contains broken Unicode (a lone surrogate).');
    if (input.text.trim().length === 0) throw invalid('text is empty.');
    const chars = codePointLength(input.text);
    if (chars > this.maxSourceChars) {
      throw new SourceboundError(
        'SOURCE_TOO_LARGE',
        `The text has ${chars} characters; the limit is ${this.maxSourceChars}. Save it in parts.`,
      );
    }
    const kind: SourceKind = input.kind ?? 'other';
    if (!SOURCE_KINDS.includes(kind)) throw invalid(`kind must be one of: ${SOURCE_KINDS.join(', ')}.`);
    const title = optionalString(input.title, 'title', 200);
    const origin = optionalString(input.origin, 'origin', 200);
    const occurredAt = optionalString(input.occurred_at, 'occurred_at', 40);
    if (occurredAt !== undefined && (!DATE.test(occurredAt) || Number.isNaN(Date.parse(occurredAt)))) {
      throw invalid('occurred_at must be an ISO 8601 date or date-time, such as 2026-03-01 or 2026-03-01T09:30:00Z.');
    }
    const bytes = Buffer.from(input.text, 'utf8');
    const hash = sha256(bytes);

    return this.write(() => {
      const key = captureKey({ sha256: hash, kind, title, origin, occurred_at: occurredAt });
      const existing = this.captureKeys.get(key);
      if (existing !== undefined) {
        const source = this.sources.get(existing)!;
        return { source_id: source.source_id, sha256: hash, chars, captured_at: source.captured_at, duplicate: true };
      }
      this.blobs.write(bytes);
      const sourceId = `src_${this.sourceCount + 1}`;
      const at = this.now();
      const data: SourceInfo = {
        source_id: sourceId,
        sha256: hash,
        chars,
        kind,
        ...(title !== undefined && { title }),
        ...(origin !== undefined && { origin }),
        ...(occurredAt !== undefined && { occurred_at: occurredAt }),
        captured_at: at,
        captured_via: via,
      };
      this.append('source.captured', data, at);
      return { source_id: sourceId, sha256: hash, chars, captured_at: at, duplicate: false };
    });
  }

  /**
   * Stores a fact if, and only if, every quote is found verbatim in its
   * cited original. If any evidence item fails, nothing is written.
   */
  remember(input: RememberInput, via: Via = LIBRARY): RememberResult {
    const statement = requireString(input?.statement, 'statement', 1_000).trim();
    if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
      throw invalid('evidence must list at least one {source_id, quote}. Call capture_source first if the original is not saved.');
    }
    if (input.evidence.length > 8) throw invalid('evidence may list at most 8 items.');
    const evidence: EvidenceInput[] = input.evidence.map((item, i) => {
      if (typeof item !== 'object' || item === null) throw invalid(`evidence[${i}] must be an object {source_id, quote}.`);
      return {
        source_id: requireString(item.source_id, `evidence[${i}].source_id`, 64).trim(),
        // Only a sanity bound here; verifyEvidence reports QUOTE_TOO_LONG with advice.
        quote: requireString(item.quote, `evidence[${i}].quote`, Math.max(10_000, this.maxQuoteChars * 2)),
      };
    });
    const subject = optionalString(input.subject, 'subject', 100)?.toLowerCase();
    const supersedes = optionalString(input.supersedes, 'supersedes', 64);

    return this.write(() => {
      if (supersedes !== undefined) this.requireCurrentFact(supersedes, 'supersede');
      const verified: VerifiedEvidence[] = [];
      const problems: EvidenceProblem[] = [];
      const read = this.freshReader();
      evidence.forEach((item, index) => {
        const result = this.verifyEvidence(item, index, read);
        if ('problem' in result) problems.push(result.problem);
        else verified.push(result.evidence);
      });
      if (problems.length > 0) {
        const lines = problems.map((p) => `evidence[${p.index}] (${p.source_id}): ${p.code}. ${p.message}`);
        throw new SourceboundError(
          'EVIDENCE_REJECTED',
          `Fact not saved: ${problems.length} of ${evidence.length} evidence item(s) failed.\n${lines.join('\n')}`,
          { problems },
        );
      }
      const factId = `fact_${this.factCount + 1}`;
      const at = this.now();
      const data: FactInfo = {
        fact_id: factId,
        statement,
        ...(subject !== undefined && { subject }),
        evidence: verified.map(({ source_id, start, end }) => ({ source_id, start, end })),
        ...(supersedes !== undefined && { supersedes }),
        asserted_at: at,
        asserted_via: via,
      };
      this.append('fact.asserted', data, at);
      return {
        fact_id: factId,
        statement,
        ...(subject !== undefined && { subject }),
        evidence: verified,
        ...(supersedes !== undefined && { supersedes }),
        asserted_at: at,
      };
    });
  }

  /** Marks a current fact as withdrawn. It stays in history. */
  retract(input: RetractInput, via: Via = LIBRARY): RetractResult {
    const factId = requireString(input?.fact_id, 'fact_id', 64).trim();
    const reason = requireString(input.reason, 'reason', 500).trim();
    return this.write(() => {
      this.requireCurrentFact(factId, 'retract');
      const at = this.now();
      this.append('fact.retracted', { fact_id: factId, reason, retracted_via: via }, at);
      return { fact_id: factId, status: 'retracted', retracted_at: at };
    });
  }

  /**
   * Removes an original for privacy. For people only: the MCP server does
   * not expose it. The ledger keeps a tombstone; facts keep their wording
   * but lose their quotes, and stop being current when no evidence is left.
   */
  forget(sourceId: string, reason: string, via: Via = LIBRARY): ForgetResult {
    const id = requireString(sourceId, 'source_id', 64).trim();
    const why = requireString(reason, 'reason', 500).trim();
    return this.write(() => {
      const source = this.sources.get(id);
      if (!source) throw new SourceboundError('SOURCE_NOT_FOUND', `No saved source has the id ${id}.`);
      if (source.forgotten) throw new SourceboundError('SOURCE_FORGOTTEN', `${id} was already forgotten.`);
      const at = this.now();
      this.append('source.forgotten', { source_id: id, reason: why, forgotten_via: via }, at);
      const stillUsed = [...this.sources.values()].some((s) => s.sha256 === source.sha256 && !s.forgotten);
      if (!stillUsed) {
        this.blobs.remove(source.sha256);
        this.texts.delete(source.sha256);
        this.canonicals.delete(source.sha256);
      }
      const affected = [...this.facts.values()]
        .filter((fact) => fact.evidence.some((e) => e.source_id === id))
        .map((fact) => fact.fact_id);
      return { source_id: id, removed_original: !stillUsed, affected_facts: affected };
    });
  }

  // ----------------------------------------------------------------- reads

  recall(input: RecallInput): RecallResult {
    const query = requireString(input?.query, 'query', 500);
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 5), 1), 20);
    const subject = optionalString(input.subject, 'subject', 100)?.toLowerCase();
    const includeHistory = input.include_history === true;
    this.refresh();
    const index = this.currentIndex();
    const terms = queryTerms(query);
    const liveSources = [...this.sources.values()].filter((s) => !s.forgotten).length;
    const consideredFacts = new Set(
      [...this.facts.values()].filter(
        (f) => (includeHistory || this.statusOf(f) === 'current') && (subject === undefined || f.subject === subject),
      ),
    );

    const read = this.freshReader();
    const facts: RecalledFact[] = index.facts
      .search(terms.all)
      .filter(({ item }) => consideredFacts.has(item))
      .slice(0, limit)
      .map(({ item, matched }) => this.describeFact(item, matched.filter((t) => terms.words.includes(t)), read));

    const covered = (doc: PassageDoc): boolean =>
      facts.some((fact) => fact.evidence.some((e) => e.source_id === doc.source_id && e.start >= doc.start && e.end <= doc.end));
    const passages: RecalledPassage[] = [];
    for (const { item, matched } of index.passages.search(terms.all)) {
      if (passages.length >= Math.min(3, limit)) break;
      const source = this.sources.get(item.source_id)!;
      // The index may hold text read before the file changed: show passages only of originals still intact on disk.
      if (covered(item) || !read(source).ok) continue;
      passages.push({
        source_id: item.source_id,
        start: item.start,
        end: item.end,
        text: item.text,
        source: this.summary(source),
        matched_terms: matched.filter((t) => terms.words.includes(t)),
      });
    }

    const missing = terms.words.filter((word) => !index.facts.has(word) && !index.passages.has(word));
    const found = facts.length > 0 || passages.length > 0;
    const notes: string[] = [];
    if (!found) notes.push('Nothing saved matches. Tell the user there is no record of this; do not guess.');
    else {
      if (missing.length > 0) notes.push(`No saved text contains: ${missing.join(', ')}.`);
      if (facts.length === 0) notes.push('Only passages of saved originals matched; no fact has been stored about this yet.');
    }
    const note = notes.length > 0 ? notes.join(' ') : undefined;

    return {
      found,
      query_terms: terms.words,
      missing_terms: missing,
      facts,
      passages,
      searched: { facts: consideredFacts.size, sources: liveSources },
      ...(note !== undefined && { note }),
    };
  }

  readSource(input: ReadSourceInput): ReadSourceResult {
    const id = requireString(input?.source_id, 'source_id', 64).trim();
    this.refresh();
    const source = this.sources.get(id);
    if (!source) throw new SourceboundError('SOURCE_NOT_FOUND', `No saved source has the id ${id}.`);
    if (source.forgotten) throw new SourceboundError('SOURCE_FORGOTTEN', `${id} was forgotten on ${source.forgotten.at}.`);
    const lookup = this.textOf(source, true);
    if (!lookup.ok) {
      throw new SourceboundError('SOURCE_INTEGRITY', `The original of ${id} is ${lookup.integrity} on disk. Run \`sourcebound audit\`.`);
    }
    const chars = source.chars;
    const start = Math.min(Math.max(Math.trunc(input.start ?? 0), 0), chars);
    const requestedEnd = Math.min(Math.max(Math.trunc(input.end ?? chars), start), chars);
    const end = Math.min(requestedEnd, start + this.maxReadChars);
    return {
      source_id: id,
      start,
      end,
      chars,
      truncated: end < requestedEnd,
      text: sliceCodePoints(lookup.text, start, end),
      source: this.summary(source),
    };
  }

  getSource(id: string): SourceInfo | undefined {
    this.refresh();
    const source = this.sources.get(id);
    return source && structuredClone(source);
  }

  getFact(id: string): (RecalledFact & { asserted_via: Via }) | undefined {
    this.refresh();
    const fact = this.facts.get(id);
    return fact && { ...this.describeFact(fact, [], this.freshReader()), asserted_via: fact.asserted_via };
  }

  listSources(): SourceInfo[] {
    this.refresh();
    return [...this.sources.values()].map((s) => structuredClone(s));
  }

  listFacts(options: { includeHistory?: boolean } = {}): RecalledFact[] {
    this.refresh();
    const read = this.freshReader();
    return [...this.facts.values()]
      .filter((f) => options.includeHistory === true || this.statusOf(f) === 'current')
      .map((f) => this.describeFact(f, [], read));
  }

  /** Checks the ledger chain and every original against the hashes recorded when it was saved. */
  audit(): AuditReport {
    const problems: AuditProblem[] = [];
    const warnings: string[] = [];
    const file = join(this.dir, 'ledger.jsonl');
    const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const lines = raw.split('\n');
    const tail = lines.pop() ?? '';
    if (tail.trim().length > 0) warnings.push('The last ledger line is incomplete (a write was interrupted). It will be dropped on the next write.');

    const sources = new Map<string, SourceInfo>();
    const facts = new Map<string, FactInfo>();
    let prev = GENESIS;
    let expectedSeq = 1;
    let head: AuditReport['head'] = null;
    let records = 0;

    lines.forEach((line, i) => {
      const lineNo = i + 1;
      if (line.trim().length === 0) return;
      let record: LedgerRecord;
      try {
        record = JSON.parse(line) as LedgerRecord;
      } catch {
        problems.push({ kind: 'unreadable_line', line: lineNo, message: `Line ${lineNo} is not valid JSON.` });
        return;
      }
      records++;
      if (record.seq !== expectedSeq) {
        problems.push({ kind: 'sequence_gap', line: lineNo, message: `Line ${lineNo} has seq ${record.seq}; expected ${expectedSeq}. A record was removed or reordered.` });
      }
      if (record.prev !== prev) {
        problems.push({ kind: 'broken_chain', line: lineNo, message: `Line ${lineNo} does not follow the record before it.` });
      }
      if (recordHash(record.prev, record.seq, record.at, record.type, record.data) !== record.hash) {
        problems.push({ kind: 'hash_mismatch', line: lineNo, message: `Line ${lineNo} was edited after it was written.` });
      }
      prev = record.hash;
      expectedSeq = record.seq + 1;
      head = { seq: record.seq, hash: record.hash };

      const data = record.data as Record<string, unknown>;
      if (record.type === 'source.captured') sources.set(String(data.source_id), structuredClone(data) as unknown as SourceInfo);
      else if (record.type === 'fact.asserted') facts.set(String(data.fact_id), structuredClone(data) as unknown as FactInfo);
      else if (record.type === 'source.forgotten') {
        const source = sources.get(String(data.source_id));
        if (source) source.forgotten = { at: record.at, reason: String(data.reason) };
      } else if (record.type !== 'fact.retracted') {
        warnings.push(`Line ${lineNo} has an unknown record type "${record.type}".`);
      }
    });

    const referenced = new Set<string>();
    for (const source of sources.values()) {
      if (source.forgotten) continue;
      referenced.add(source.sha256);
      const bytes = this.blobs.read(source.sha256);
      if (!bytes) {
        problems.push({ kind: 'original_missing', source_id: source.source_id, message: `The original of ${source.source_id} is missing.` });
      } else if (sha256(bytes) !== source.sha256) {
        problems.push({ kind: 'original_altered', source_id: source.source_id, message: `The original of ${source.source_id} was changed on disk.` });
      }
    }
    for (const fact of facts.values()) {
      for (const e of fact.evidence) {
        const source = sources.get(e.source_id);
        if (!source) {
          problems.push({ kind: 'unknown_reference', message: `${fact.fact_id} cites ${e.source_id}, which was never saved.` });
        } else if (e.start < 0 || e.end > source.chars || e.start >= e.end) {
          problems.push({ kind: 'evidence_out_of_range', source_id: e.source_id, message: `${fact.fact_id} cites a span outside ${e.source_id}.` });
        }
      }
    }
    for (const hash of this.blobs.list()) {
      if (!referenced.has(hash)) warnings.push(`Stored original ${hash.slice(0, 12)}… is not referenced by the ledger (left by an interrupted write, or forgotten).`);
    }

    return { ok: problems.length === 0, records, sources: sources.size, facts: facts.size, head, problems, warnings };
  }

  // -------------------------------------------------------------- internals

  private now(): string {
    return this.clock().toISOString();
  }

  private write<T>(fn: () => T): T {
    return withLock(
      this.lockPath,
      () => {
        this.refresh();
        return fn();
      },
      { timeoutMs: this.lockTimeoutMs },
    );
  }

  private append(type: string, data: object, at: string): void {
    this.ledger.append(this.last, type, data as Record<string, unknown>, at);
    this.refresh();
  }

  /** Applies records that other processes (or this one) appended since the last read. */
  private refresh(): void {
    const { records, offset } = this.ledger.readFrom(this.offset);
    for (const record of records) this.apply(record);
    this.offset = offset;
  }

  private apply(record: LedgerRecord): void {
    const data = record.data;
    switch (record.type) {
      case 'source.captured': {
        const source = structuredClone(data) as unknown as SourceInfo;
        this.sources.set(source.source_id, source);
        this.captureKeys.set(captureKey(source), source.source_id);
        this.sourceCount++;
        break;
      }
      case 'fact.asserted': {
        const fact = structuredClone(data) as unknown as FactInfo;
        this.facts.set(fact.fact_id, fact);
        this.factCount++;
        if (fact.supersedes !== undefined) {
          const old = this.facts.get(fact.supersedes);
          if (old) old.superseded_by = fact.fact_id;
        }
        break;
      }
      case 'fact.retracted': {
        const fact = this.facts.get(String(data.fact_id));
        if (fact) fact.retracted = { at: record.at, reason: String(data.reason) };
        break;
      }
      case 'source.forgotten': {
        const source = this.sources.get(String(data.source_id));
        if (source) {
          source.forgotten = { at: record.at, reason: String(data.reason) };
          this.captureKeys.delete(captureKey(source));
        }
        break;
      }
      default:
        // A record type from a newer version: keep it in the chain, ignore it here.
        break;
    }
    this.last = record;
    this.version++;
  }

  private requireCurrentFact(factId: string, action: string): FactInfo {
    const fact = this.facts.get(factId);
    if (!fact) throw new SourceboundError('FACT_NOT_FOUND', `No fact has the id ${factId}.`);
    const status = this.statusOf(fact);
    if (status !== 'current') {
      const hint = fact.superseded_by ? ` It was superseded by ${fact.superseded_by}; ${action} that one instead.` : '';
      throw new SourceboundError('FACT_NOT_CURRENT', `${factId} is ${status}, so it cannot be ${action}d.${hint}`, {
        status,
        ...(fact.superseded_by !== undefined && { superseded_by: fact.superseded_by }),
      });
    }
    return fact;
  }

  private statusOf(fact: FactInfo): FactStatus {
    if (fact.retracted) return 'retracted';
    if (fact.superseded_by !== undefined) return 'superseded';
    if (fact.evidence.every((e) => this.sources.get(e.source_id)?.forgotten)) return 'forgotten';
    return 'current';
  }

  private verifyEvidence(item: EvidenceInput, index: number, read: ReadText): { evidence: VerifiedEvidence } | { problem: EvidenceProblem } {
    const problem = (code: EvidenceProblem['code'], message: string, extra: Partial<EvidenceProblem> = {}) => ({
      problem: { index, source_id: item.source_id, code, message, ...extra },
    });
    const source = this.sources.get(item.source_id);
    if (!source) return problem('SOURCE_NOT_FOUND', 'No saved source has this id. Save the original with capture_source first.');
    if (source.forgotten) return problem('SOURCE_FORGOTTEN', 'This source was forgotten and can no longer be cited.');
    const lookup = read(source);
    if (!lookup.ok) return problem('SOURCE_INTEGRITY', `The original is ${lookup.integrity} on disk, so it cannot be checked.`);

    const quote = canonicalQuote(item.quote);
    const weight = wordWeight(quote);
    if (weight < this.minQuoteWords) {
      return problem('QUOTE_TOO_SHORT', `Quote at least ${this.minQuoteWords} words of the source (this one has ${weight}).`);
    }
    if (codePointLength(quote) > this.maxQuoteChars) {
      return problem('QUOTE_TOO_LONG', `Quote at most ${this.maxQuoteChars} characters: the words that state the fact, not the whole text.`);
    }
    const match = findQuote(lookup.text, this.canonicalOf(source, lookup.text), quote);
    if (!match) {
      const elided = quote.includes('...');
      const closest = closestSentence(lookup.text, quote);
      const message = elided
        ? 'The quote is not in the source. Quotes must be one unbroken passage: give each passage as its own evidence item instead of joining them with "...".'
        : closest
          ? 'The quote is not in the source. Copy the exact words from the closest passage below, if it states the fact.'
          : 'The quote is not in the source, and no passage of it resembles the quote. If someone said this elsewhere, save that original first.';
      return problem('QUOTE_NOT_FOUND', message, closest !== undefined ? { closest_passage: closest } : {});
    }
    return {
      evidence: { source_id: item.source_id, quote: match.text, start: match.start, end: match.end, occurrences: match.occurrences },
    };
  }

  /**
   * The text of a saved original, checked against the SHA-256 recorded when it
   * was saved. With `fresh`, the file is read and hashed again even if this
   * process has read it before, so a change on disk shows up as `altered` at
   * once. Everything that returns or checks an original's words reads fresh;
   * only the search index uses the copy kept in memory.
   */
  private textOf(source: SourceInfo, fresh = false): TextLookup {
    if (!fresh) {
      const cached = this.texts.get(source.sha256);
      if (cached !== undefined) return { ok: true, text: cached };
    }
    const bytes = this.blobs.read(source.sha256);
    if (!bytes) return { ok: false, integrity: 'missing' };
    if (sha256(bytes) !== source.sha256) return { ok: false, integrity: 'altered' };
    const text = bytes.toString('utf8');
    this.texts.set(source.sha256, text);
    return { ok: true, text };
  }

  /** Reads originals fresh from disk, each at most once for the call it was made for. */
  private freshReader(): ReadText {
    const seen = new Map<string, TextLookup>();
    return (source) => {
      let lookup = seen.get(source.sha256);
      if (lookup === undefined) {
        lookup = this.textOf(source, true);
        seen.set(source.sha256, lookup);
      }
      return lookup;
    };
  }

  private canonicalOf(source: SourceInfo, text: string): Canonical {
    let canonical = this.canonicals.get(source.sha256);
    if (!canonical) {
      canonical = canonicalize(text);
      this.canonicals.set(source.sha256, canonical);
    }
    return canonical;
  }

  private summary(source: SourceInfo): SourceSummary {
    return {
      source_id: source.source_id,
      kind: source.kind,
      ...(source.title !== undefined && { title: source.title }),
      ...(source.origin !== undefined && { origin: source.origin }),
      ...(source.occurred_at !== undefined && { occurred_at: source.occurred_at }),
      captured_at: source.captured_at,
      captured_by: source.captured_via.by,
      ...(source.captured_via.client !== undefined && { captured_with: source.captured_via.client }),
    };
  }

  private describeEvidence(ref: { source_id: string; start: number; end: number }, read: ReadText): RecalledEvidence {
    const source = this.sources.get(ref.source_id);
    if (!source) return { ...ref, quote: null, integrity: 'missing', source: null };
    if (source.forgotten) return { ...ref, quote: null, integrity: 'forgotten', source: this.summary(source) };
    const lookup = read(source);
    if (!lookup.ok) return { ...ref, quote: null, integrity: lookup.integrity, source: this.summary(source) };
    return { ...ref, quote: sliceCodePoints(lookup.text, ref.start, ref.end), integrity: 'ok', source: this.summary(source) };
  }

  private describeFact(fact: FactInfo, matched: string[], read: ReadText): RecalledFact {
    return {
      fact_id: fact.fact_id,
      statement: fact.statement,
      ...(fact.subject !== undefined && { subject: fact.subject }),
      status: this.statusOf(fact),
      asserted_at: fact.asserted_at,
      ...(fact.supersedes !== undefined && { supersedes: fact.supersedes }),
      ...(fact.superseded_by !== undefined && { superseded_by: fact.superseded_by }),
      ...(fact.retracted !== undefined && { retracted_reason: fact.retracted.reason }),
      evidence: fact.evidence.map((e) => this.describeEvidence(e, read)),
      matched_terms: [...new Set(matched)],
    };
  }

  /** The search index, rebuilt when the ledger has moved on since it was built. */
  private currentIndex(): Index {
    if (this.index && this.index.version === this.version) return this.index;
    const inMemory: ReadText = (source) => this.textOf(source);
    const facts = new Bm25<FactInfo>();
    for (const fact of this.facts.values()) {
      const quotes = fact.evidence.map((e) => this.describeEvidence(e, inMemory).quote ?? '').join(' ');
      facts.add(fact, tokenize(`${fact.statement} ${fact.subject ?? ''} ${quotes}`));
    }
    const passages = new Bm25<PassageDoc>();
    for (const source of this.sources.values()) {
      if (source.forgotten) continue;
      const lookup = this.textOf(source);
      if (!lookup.ok) continue;
      for (const passage of splitPassages(lookup.text)) {
        passages.add({ source_id: source.source_id, ...passage }, tokenize(passage.text));
      }
    }
    this.index = { version: this.version, facts, passages };
    return this.index;
  }
}
