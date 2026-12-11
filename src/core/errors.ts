export type ErrorCode =
  | 'INVALID_INPUT'
  | 'SOURCE_TOO_LARGE'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_FORGOTTEN'
  | 'SOURCE_INTEGRITY'
  | 'EVIDENCE_REJECTED'
  | 'FACT_NOT_FOUND'
  | 'FACT_NOT_CURRENT'
  | 'STORE_BUSY'
  | 'STORE_CORRUPT';

/** Why one evidence item of a `remember` call was refused. */
export type EvidenceProblemCode =
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_FORGOTTEN'
  | 'SOURCE_INTEGRITY'
  | 'QUOTE_NOT_FOUND'
  | 'QUOTE_TOO_SHORT'
  | 'QUOTE_TOO_LONG';

export interface EvidenceProblem {
  /** Position of the evidence item in the request, counted from 0. */
  index: number;
  source_id: string;
  code: EvidenceProblemCode;
  message: string;
  /** For QUOTE_NOT_FOUND: the passage of the source that looks most like the quote, if any does. */
  closest_passage?: string;
}

export class SourceboundError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SourceboundError';
    this.code = code;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return { error: this.code, message: this.message, ...(this.details ?? {}) };
  }
}
