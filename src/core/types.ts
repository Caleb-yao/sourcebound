export const SOURCE_KINDS = ['message', 'email', 'note', 'transcript', 'document', 'other'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * Who handed an original or a fact to the store. It comes from the
 * connection (the MCP client, or the CLI), never from tool arguments.
 */
export interface Via {
  /** `assistant`: through an MCP tool call. `user`: typed or piped in by a person. */
  by: 'assistant' | 'user';
  /** Client name and version as the client reported them, when known. */
  client?: string;
  transport: 'stdio' | 'http' | 'cli' | 'library';
}

export interface SourceInfo {
  source_id: string;
  sha256: string;
  /** Length in Unicode code points. */
  chars: number;
  kind: SourceKind;
  title?: string;
  /** Who wrote it or where it came from, as the caller described it. */
  origin?: string;
  /** When the original was written or sent, as the caller stated it. */
  occurred_at?: string;
  /** When the store saved it (store clock). */
  captured_at: string;
  captured_via: Via;
  forgotten?: { at: string; reason: string };
}

/** A span of a source, in code points. The quoted words are read from the original, never stored twice. */
export interface EvidenceRef {
  source_id: string;
  start: number;
  end: number;
}

export interface FactInfo {
  fact_id: string;
  statement: string;
  subject?: string;
  evidence: EvidenceRef[];
  supersedes?: string;
  asserted_at: string;
  asserted_via: Via;
  superseded_by?: string;
  retracted?: { at: string; reason: string };
}

export type FactStatus = 'current' | 'superseded' | 'retracted' | 'forgotten';

export interface CaptureInput {
  text: string;
  kind?: SourceKind;
  title?: string;
  origin?: string;
  occurred_at?: string;
}

export interface CaptureResult {
  source_id: string;
  sha256: string;
  chars: number;
  captured_at: string;
  /** True when the same text with the same details was saved before; the earlier id is returned. */
  duplicate: boolean;
}

export interface EvidenceInput {
  source_id: string;
  quote: string;
}

export interface RememberInput {
  statement: string;
  evidence: EvidenceInput[];
  subject?: string;
  supersedes?: string;
}

export interface VerifiedEvidence {
  source_id: string;
  /** The passage exactly as written in the source (which may differ from the submitted quote in spacing, case or quote marks). */
  quote: string;
  start: number;
  end: number;
  occurrences: number;
}

export interface RememberResult {
  fact_id: string;
  statement: string;
  subject?: string;
  evidence: VerifiedEvidence[];
  supersedes?: string;
  asserted_at: string;
}

export interface RetractInput {
  fact_id: string;
  reason: string;
}

export interface RetractResult {
  fact_id: string;
  status: 'retracted';
  retracted_at: string;
}

export interface RecallInput {
  query: string;
  subject?: string;
  include_history?: boolean;
  limit?: number;
}

export interface SourceSummary {
  source_id: string;
  kind: SourceKind;
  title?: string;
  origin?: string;
  occurred_at?: string;
  captured_at: string;
  captured_by: Via['by'];
  captured_with?: string;
}

export interface RecalledEvidence {
  source_id: string;
  /** The quoted words, read from the original now. Null when the original is gone or altered. */
  quote: string | null;
  start: number;
  end: number;
  integrity: 'ok' | 'forgotten' | 'missing' | 'altered';
  source: SourceSummary | null;
}

export interface RecalledFact {
  fact_id: string;
  statement: string;
  subject?: string;
  status: FactStatus;
  asserted_at: string;
  supersedes?: string;
  superseded_by?: string;
  retracted_reason?: string;
  evidence: RecalledEvidence[];
  matched_terms: string[];
}

export interface RecalledPassage {
  source_id: string;
  start: number;
  end: number;
  text: string;
  source: SourceSummary;
  matched_terms: string[];
}

export interface RecallResult {
  /** False means nothing saved matches: there is no record. */
  found: boolean;
  query_terms: string[];
  /** Query words that appear in no saved fact or source at all. */
  missing_terms: string[];
  facts: RecalledFact[];
  /** Passages of saved originals that match but are not (yet) evidence of a returned fact. */
  passages: RecalledPassage[];
  searched: { facts: number; sources: number };
  note?: string;
}

export interface ReadSourceInput {
  source_id: string;
  start?: number;
  end?: number;
}

export interface ReadSourceResult {
  source_id: string;
  start: number;
  end: number;
  chars: number;
  truncated: boolean;
  text: string;
  source: SourceSummary;
}

export interface ForgetResult {
  source_id: string;
  removed_original: boolean;
  /** Facts that cite this source; those citing nothing else are no longer current. */
  affected_facts: string[];
}

export interface AuditProblem {
  kind:
    | 'unreadable_line'
    | 'sequence_gap'
    | 'broken_chain'
    | 'hash_mismatch'
    | 'original_missing'
    | 'original_altered'
    | 'evidence_out_of_range'
    | 'unknown_reference';
  message: string;
  line?: number;
  source_id?: string;
}

export interface AuditReport {
  ok: boolean;
  records: number;
  sources: number;
  facts: number;
  /** Hash of the last record. Note it somewhere else if you want to detect a truncated ledger later. */
  head: { seq: number; hash: string } | null;
  problems: AuditProblem[];
  warnings: string[];
}
