import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { sha256 } from './blobs.js';
import { SourceboundError } from './errors.js';

export const GENESIS = '0'.repeat(64);

export interface LedgerRecord {
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
  /** Hash of the previous record (GENESIS for the first). */
  prev: string;
  /** SHA-256 over the previous hash and this record's content. */
  hash: string;
}

export function recordHash(prev: string, seq: number, at: string, type: string, data: unknown): string {
  return sha256(`${prev}\n${JSON.stringify({ seq, at, type, data })}`);
}

export interface ReadResult {
  records: LedgerRecord[];
  /** Byte offset just past the last complete line. */
  offset: number;
}

/**
 * The append-only event log, one JSON record per line. Each record carries
 * the hash of the one before it, so editing, removing or reordering a line
 * in the middle breaks the chain where it happened.
 */
export class Ledger {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /** Reads the complete lines after `offset`. A torn last line (no newline yet) is left for later. */
  readFrom(offset: number): ReadResult {
    if (!existsSync(this.file)) return { records: [], offset: 0 };
    const fd = openSync(this.file, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return { records: [], offset };
      const buffer = Buffer.alloc(size - offset);
      let read = 0;
      while (read < buffer.length) {
        const n = readSync(fd, buffer, read, buffer.length - read, offset + read);
        if (n === 0) break;
        read += n;
      }
      const records: LedgerRecord[] = [];
      let lineStart = 0;
      for (;;) {
        const newline = buffer.indexOf(0x0a, lineStart);
        if (newline < 0 || newline >= read) break;
        const line = buffer.toString('utf8', lineStart, newline).trim();
        if (line.length > 0) records.push(parseRecord(line, offset + lineStart));
        lineStart = newline + 1;
      }
      return { records, offset: offset + lineStart };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Appends one record. The caller must hold the store lock and pass the
   * last record it knows of, which must be the last record in the file.
   */
  append(last: LedgerRecord | undefined, type: string, data: Record<string, unknown>, at: string): LedgerRecord {
    const seq = (last?.seq ?? 0) + 1;
    const prev = last?.hash ?? GENESIS;
    const record: LedgerRecord = { seq, at, type, data, prev, hash: recordHash(prev, seq, at, type, data) };
    if (!existsSync(this.file)) writeFileSync(this.file, '');
    // 'r+' rather than 'a': Windows refuses to truncate a file opened for appending.
    const fd = openSync(this.file, 'r+');
    try {
      const end = dropTornTail(fd);
      writeSync(fd, `${JSON.stringify(record)}\n`, end, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return record;
  }
}

function parseRecord(line: string, byteOffset: number): LedgerRecord {
  try {
    const value = JSON.parse(line) as LedgerRecord;
    if (typeof value.seq !== 'number' || typeof value.type !== 'string' || typeof value.hash !== 'string') {
      throw new Error('missing fields');
    }
    return value;
  } catch (error) {
    throw new SourceboundError('STORE_CORRUPT', `The ledger has an unreadable line at byte ${byteOffset}.`, {
      cause: String(error),
    });
  }
}

/**
 * A crash mid-write can leave a line without its newline; it was never
 * committed, so cut it off. Returns the file size afterwards.
 */
function dropTornTail(fd: number): number {
  const size = fstatSync(fd).size;
  if (size === 0) return 0;
  const last = Buffer.alloc(1);
  readSync(fd, last, 0, 1, size - 1);
  if (last[0] === 0x0a) return size;
  const chunk = Buffer.alloc(Math.min(size, 1 << 20));
  readSync(fd, chunk, 0, chunk.length, size - chunk.length);
  const newline = chunk.lastIndexOf(0x0a);
  const end = newline < 0 ? size - chunk.length : size - chunk.length + newline + 1;
  ftruncateSync(fd, end);
  return end;
}
