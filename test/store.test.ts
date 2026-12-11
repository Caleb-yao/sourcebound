import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SourceboundError } from '../src/core/errors.js';
import { Store } from '../src/core/store.js';
import { alterOriginal, cleanup, fakeClock, LANDLORD, tempDir } from './helpers.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = tempDir();
  store = Store.open(dir, { now: fakeClock() });
});

afterEach(() => cleanup(dir));

const ledgerPath = () => join(dir, 'ledger.jsonl');
const ledgerSize = () => statSync(ledgerPath()).size;

function errorOf(fn: () => unknown): SourceboundError {
  try {
    fn();
  } catch (error) {
    if (error instanceof SourceboundError) return error;
    throw error;
  }
  throw new Error('expected a SourceboundError');
}

function saveLandlord() {
  return store.captureSource({ text: LANDLORD, kind: 'message', origin: 'Morgan (landlord), SMS', occurred_at: '2026-12-10' });
}

describe('rule 1: originals are saved first, verbatim, with a stable id', () => {
  it('stores the exact bytes and hands out sequential ids', () => {
    const first = saveLandlord();
    const second = store.captureSource({ text: '  another note\nwith a trailing space ' });
    expect(first).toMatchObject({ source_id: 'src_1', duplicate: false, chars: [...LANDLORD].length });
    expect(second.source_id).toBe('src_2');
    expect(store.readSource({ source_id: 'src_2' }).text).toBe('  another note\nwith a trailing space ');
  });

  it('returns the same id when the same original is saved again (safe retries)', () => {
    const first = saveLandlord();
    const again = saveLandlord();
    expect(again).toMatchObject({ source_id: first.source_id, duplicate: true });
    expect(store.listSources()).toHaveLength(1);
  });

  it('keeps identical text from different senders as different sources, stored once', () => {
    const a = store.captureSource({ text: 'OK, confirmed for Tuesday.', origin: 'Alex' });
    const b = store.captureSource({ text: 'OK, confirmed for Tuesday.', origin: 'Blair' });
    expect(a.source_id).not.toBe(b.source_id);
    expect(a.sha256).toBe(b.sha256);
  });

  it('rejects empty text, broken Unicode and bad dates', () => {
    expect(errorOf(() => store.captureSource({ text: '   ' })).code).toBe('INVALID_INPUT');
    expect(errorOf(() => store.captureSource({ text: 'bad \uD800 surrogate' })).code).toBe('INVALID_INPUT');
    expect(errorOf(() => store.captureSource({ text: 'x', occurred_at: 'last Tuesday' })).code).toBe('INVALID_INPUT');
  });

  it('records who handed the original over', () => {
    store.captureSource({ text: LANDLORD }, { by: 'assistant', client: 'claude-desktop/1.0', transport: 'stdio' });
    expect(store.getSource('src_1')?.captured_via).toEqual({ by: 'assistant', client: 'claude-desktop/1.0', transport: 'stdio' });
  });
});

describe('rule 2: a fact needs a verbatim quote, checked by the store', () => {
  it('stores a fact whose quote is in the source, keeping the source wording', () => {
    saveLandlord();
    const fact = store.remember({
      statement: 'Rent rises to $620 a week from 1 March.',
      subject: 'Home:Lease',
      evidence: [{ source_id: 'src_1', quote: '"Rent goes up to $620 a week from 1 March."' }],
    });
    expect(fact).toMatchObject({ fact_id: 'fact_1', subject: 'home:lease' });
    expect(fact.evidence[0]).toMatchObject({ quote: 'rent goes up to $620 a week from 1 March', occurrences: 1 });
  });

  it('refuses a quote that is not in the source and writes nothing', () => {
    saveLandlord();
    const before = ledgerSize();
    const error = errorOf(() =>
      store.remember({ statement: 'Pets are allowed.', evidence: [{ source_id: 'src_1', quote: 'pets are fine with me' }] }),
    );
    expect(error.code).toBe('EVIDENCE_REJECTED');
    expect(error.details?.problems).toEqual([expect.objectContaining({ code: 'QUOTE_NOT_FOUND', index: 0 })]);
    expect(ledgerSize()).toBe(before);
    expect(store.listFacts()).toHaveLength(0);
  });

  it('offers the closest real passage when a quote is near but wrong', () => {
    saveLandlord();
    const error = errorOf(() =>
      store.remember({ statement: 'Rent rises.', evidence: [{ source_id: 'src_1', quote: 'rent goes up to $640 a week from 1 March' }] }),
    );
    const [problem] = error.details?.problems as Array<{ closest_passage?: string }>;
    expect(problem?.closest_passage).toContain('rent goes up to $620 a week from 1 March');
  });

  it('refuses the whole fact when any one evidence item fails', () => {
    saveLandlord();
    const error = errorOf(() =>
      store.remember({
        statement: 'Rent rises and pets are allowed.',
        evidence: [
          { source_id: 'src_1', quote: 'rent goes up to $620 a week' },
          { source_id: 'src_1', quote: 'pets are fine with me' },
        ],
      }),
    );
    expect(error.details?.problems).toHaveLength(1);
    expect(store.listFacts()).toHaveLength(0);
  });

  it('refuses unknown sources, too-short quotes and too-long quotes', () => {
    saveLandlord();
    const codes = (quote: string, source_id = 'src_1') =>
      (errorOf(() => store.remember({ statement: 'x', evidence: [{ source_id, quote }] })).details?.problems as Array<{ code: string }>)[0]?.code;
    expect(codes('rent goes up', 'src_9')).toBe('SOURCE_NOT_FOUND');
    expect(codes('$620 a')).toBe('QUOTE_TOO_SHORT');
    const long = Store.open(dir, { maxQuoteChars: 20 });
    expect(
      (errorOf(() => long.remember({ statement: 'x', evidence: [{ source_id: 'src_1', quote: LANDLORD }] })).details?.problems as Array<{ code: string }>)[0]?.code,
    ).toBe('QUOTE_TOO_LONG');
  });

  it('refuses to cite an original that was altered on disk', () => {
    const saved = saveLandlord();
    const path = join(dir, 'blobs', 'sha256', saved.sha256.slice(0, 2), saved.sha256);
    chmodSync(path, 0o644);
    writeFileSync(path, LANDLORD.replace('$620', '$520'));
    const fresh = Store.open(dir);
    const error = errorOf(() =>
      fresh.remember({ statement: 'Rent is $520.', evidence: [{ source_id: 'src_1', quote: 'rent goes up to $520 a week' }] }),
    );
    expect((error.details?.problems as Array<{ code: string }>)[0]?.code).toBe('SOURCE_INTEGRITY');
  });
});

describe('rule 3: recall returns the quotes, or says there is nothing', () => {
  beforeEach(() => {
    saveLandlord();
    store.remember({
      statement: 'Rent rises to $620 a week from 1 March.',
      subject: 'home:lease',
      evidence: [{ source_id: 'src_1', quote: 'rent goes up to $620 a week from 1 March' }],
    });
  });

  it('returns the fact with its verbatim quote and where it came from', () => {
    const result = store.recall({ query: 'How much is the rent from March?' });
    expect(result.found).toBe(true);
    expect(result.facts[0]).toMatchObject({ fact_id: 'fact_1', status: 'current' });
    expect(result.facts[0]?.evidence[0]).toMatchObject({
      quote: 'rent goes up to $620 a week from 1 March',
      integrity: 'ok',
      source: { source_id: 'src_1', origin: 'Morgan (landlord), SMS', occurred_at: '2026-12-10', captured_by: 'user' },
    });
  });

  it('says so when nothing matches', () => {
    const result = store.recall({ query: 'pets' });
    expect(result).toMatchObject({ found: false, facts: [], passages: [], missing_terms: ['pets'] });
    expect(result.note).toMatch(/no record/);
    expect(result.searched).toEqual({ facts: 1, sources: 1 });
  });

  it('finds passages of originals that no fact covers yet', () => {
    const result = store.recall({ query: 'bond' });
    expect(result.facts).toHaveLength(0);
    expect(result.passages[0]?.text).toContain('The bond stays the same.');
  });

  it('searches Chinese text', () => {
    store.captureSource({ text: '房东说三月起房租涨到每周620澳元，押金不变。', kind: 'message' });
    store.remember({ statement: '押金不变。', evidence: [{ source_id: 'src_2', quote: '押金不变' }] });
    const result = store.recall({ query: '押金' });
    expect(result.facts[0]?.evidence[0]?.quote).toBe('押金不变');
  });

  it('notices an original changed on disk while the store stays open', () => {
    expect(store.recall({ query: 'rent March' }).facts[0]?.evidence[0]?.integrity).toBe('ok');
    expect(store.recall({ query: 'bond' }).passages).toHaveLength(1);

    alterOriginal(dir, store.getSource('src_1')!.sha256, LANDLORD.replace('$620', '$520'));

    expect(store.recall({ query: 'rent March' }).facts[0]?.evidence[0]).toMatchObject({ quote: null, integrity: 'altered' });
    expect(store.getFact('fact_1')?.evidence[0]?.integrity).toBe('altered');
    expect(store.recall({ query: 'bond' }).passages).toEqual([]);
    expect(errorOf(() => store.readSource({ source_id: 'src_1' })).code).toBe('SOURCE_INTEGRITY');
    const refused = errorOf(() =>
      store.remember({ statement: 'Rent is $520.', evidence: [{ source_id: 'src_1', quote: 'rent goes up to $520 a week' }] }),
    );
    expect((refused.details?.problems as Array<{ code: string }>)[0]?.code).toBe('SOURCE_INTEGRITY');
  });
});

describe('rule 4: originals are read-only; corrections keep history', () => {
  beforeEach(() => {
    saveLandlord();
    store.remember({
      statement: 'Rent rises to $620 a week from 1 March.',
      evidence: [{ source_id: 'src_1', quote: 'rent goes up to $620 a week from 1 March' }],
    });
  });

  it('supersedes a fact with a new one and keeps the old one in history', () => {
    store.captureSource({ text: 'Update: sorry, it is $640 a week from 1 April, not March. Morgan', kind: 'message' });
    store.remember({
      statement: 'Rent rises to $640 a week from 1 April.',
      supersedes: 'fact_1',
      evidence: [{ source_id: 'src_2', quote: 'it is $640 a week from 1 April' }],
    });
    const current = store.recall({ query: 'rent' });
    expect(current.facts.map((f) => f.fact_id)).toEqual(['fact_2']);
    const history = store.recall({ query: 'rent', include_history: true });
    expect(history.facts.find((f) => f.fact_id === 'fact_1')).toMatchObject({ status: 'superseded', superseded_by: 'fact_2' });
  });

  it('refuses to supersede a fact that is no longer current, and points to its successor', () => {
    store.remember({ statement: 'v2', supersedes: 'fact_1', evidence: [{ source_id: 'src_1', quote: 'The bond stays the same' }] });
    const error = errorOf(() =>
      store.remember({ statement: 'v3', supersedes: 'fact_1', evidence: [{ source_id: 'src_1', quote: 'The bond stays the same' }] }),
    );
    expect(error.code).toBe('FACT_NOT_CURRENT');
    expect(error.details).toMatchObject({ superseded_by: 'fact_2' });
  });

  it('retracts a fact without deleting it', () => {
    store.retract({ fact_id: 'fact_1', reason: 'Misread the date.' });
    expect(store.recall({ query: 'rent' }).facts).toHaveLength(0);
    expect(store.getFact('fact_1')).toMatchObject({ status: 'retracted', retracted_reason: 'Misread the date.' });
  });

  it('forgets an original for privacy: the text goes, a tombstone stays, the fact stops being current', () => {
    const result = store.forget('src_1', 'Asked by the user.');
    expect(result).toEqual({ source_id: 'src_1', removed_original: true, affected_facts: ['fact_1'] });
    expect(errorOf(() => store.readSource({ source_id: 'src_1' })).code).toBe('SOURCE_FORGOTTEN');
    expect(store.getFact('fact_1')?.status).toBe('forgotten');
    expect(store.getFact('fact_1')?.evidence[0]).toMatchObject({ quote: null, integrity: 'forgotten' });
    expect(store.audit().ok).toBe(true);
  });
});

describe('audit', () => {
  beforeEach(() => {
    saveLandlord();
    store.remember({ statement: 'Rent rises.', evidence: [{ source_id: 'src_1', quote: 'rent goes up to $620 a week' }] });
    store.captureSource({ text: 'A second note, saved later.' });
  });

  it('passes on an untouched store', () => {
    expect(store.audit()).toMatchObject({ ok: true, records: 3, sources: 2, facts: 1, problems: [] });
  });

  it('detects an edited ledger line', () => {
    const lines = readFileSync(ledgerPath(), 'utf8').split('\n');
    lines[1] = lines[1]!.replace('Rent rises.', 'Rent falls.');
    writeFileSync(ledgerPath(), lines.join('\n'));
    expect(Store.open(dir).audit().problems.map((p) => p.kind)).toContain('hash_mismatch');
  });

  it('detects a removed ledger line', () => {
    const lines = readFileSync(ledgerPath(), 'utf8').split('\n');
    lines.splice(1, 1);
    writeFileSync(ledgerPath(), lines.join('\n'));
    const kinds = Store.open(dir).audit().problems.map((p) => p.kind);
    expect(kinds).toEqual(expect.arrayContaining(['sequence_gap', 'broken_chain']));
  });

  it('detects an altered original', () => {
    const sha = store.getSource('src_1')!.sha256;
    const path = join(dir, 'blobs', 'sha256', sha.slice(0, 2), sha);
    chmodSync(path, 0o644);
    writeFileSync(path, 'something else');
    expect(store.audit().problems).toEqual([expect.objectContaining({ kind: 'original_altered', source_id: 'src_1' })]);
  });
});

describe('sharing a store', () => {
  it('sees records written by another process (another Store on the same directory)', () => {
    const other = Store.open(dir);
    saveLandlord();
    expect(other.recall({ query: 'bond' }).found).toBe(true);
    const fact = other.remember({ statement: 'Bond unchanged.', evidence: [{ source_id: 'src_1', quote: 'The bond stays the same' }] });
    expect(fact.fact_id).toBe('fact_1');
    expect(store.getFact('fact_1')?.statement).toBe('Bond unchanged.');
    expect(store.audit().ok).toBe(true);
  });

  it('recovers from a write that was cut off mid-line', () => {
    saveLandlord();
    writeFileSync(ledgerPath(), readFileSync(ledgerPath(), 'utf8') + '{"seq":2,"at":"2026-');
    const reopened = Store.open(dir);
    expect(reopened.audit().warnings[0]).toMatch(/incomplete/);
    reopened.captureSource({ text: 'After the crash.' });
    expect(reopened.audit()).toMatchObject({ ok: true, records: 2 });
  });
});
