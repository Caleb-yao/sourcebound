import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { SourceboundError } from './errors.js';

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface LockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

/** What a lock file says: the holder's process id, when it was taken, and a random part that makes it unique. */
function newToken(): string {
  return `${process.pid} ${new Date().toISOString()} ${randomBytes(8).toString('hex')}\n`;
}

/**
 * Whether a failed exclusive create means the file is taken. Windows also
 * refuses, with EPERM or EACCES, to create a file whose previous copy was
 * deleted while another process still had it open, which happens when a
 * holder releases the lock while a contender is reading it.
 */
function isTaken(code: string | undefined): boolean {
  return code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'));
}

type Created = { ok: true } | { ok: false; error: NodeJS.ErrnoException };

/** Creates `path` only if it does not exist, and writes `token` into it. */
function create(path: string, token: string): Created {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if (isTaken((error as NodeJS.ErrnoException).code)) return { ok: false, error: error as NodeJS.ErrnoException };
    throw error;
  }
  try {
    writeSync(fd, token);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // Nothing more to undo.
    }
    throw error;
  }
  closeSync(fd);
  return { ok: true };
}

interface Holder {
  token: string;
  pid: number;
  ageMs: number;
}

/** Reads a lock file, or returns undefined if it is gone or cannot be read right now. */
function look(path: string): Holder | undefined {
  try {
    const token = readFileSync(path, 'utf8');
    const ageMs = Date.now() - statSync(path).mtimeMs;
    return { token, pid: Number.parseInt(token.split(' ')[0] ?? '', 10), ageMs };
  } catch {
    return undefined;
  }
}

function isStale(holder: Holder, staleMs: number): boolean {
  return (Number.isInteger(holder.pid) && holder.pid !== process.pid && !isAlive(holder.pid)) || holder.ageMs > staleMs;
}

/** Deletes `path` only if it still holds `token`, so a lock that has changed hands is left alone. */
function removeIfStill(path: string, token: string): void {
  let current: string;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  if (current !== token) return;
  try {
    unlinkSync(path);
  } catch {
    // Removed by someone else in the meantime.
  }
}

/**
 * Removes the lock at `path` if its holder died or it is older than
 * `staleMs`. Two processes can find the same dead lock; if one removes it and
 * takes a new lock before the other acts, the other must not delete the new
 * one. So the removal happens under a second, short-lived lock (`.break`), and
 * only if the file still holds the token that was read.
 */
function breakIfStale(path: string, staleMs: number): void {
  const seen = look(path);
  if (!seen || !isStale(seen, staleMs)) return;
  const guard = `${path}.break`;
  const guardToken = newToken();
  if (!create(guard, guardToken).ok) {
    // Another process is breaking the lock, or one died while doing so.
    const other = look(guard);
    if (other && isStale(other, staleMs)) removeIfStill(guard, other.token);
    return;
  }
  try {
    removeIfStill(path, seen.token);
  } finally {
    removeIfStill(guard, guardToken);
  }
}

/**
 * Runs `fn` while holding an exclusive lock file, so that several processes
 * (say Claude Desktop, Claude Code and the CLI) can share one store. A lock
 * left by a process that died, or older than `staleMs`, is taken over. Every
 * retry waits a little and counts against `timeoutMs`.
 */
export function withLock<T>(path: string, fn: () => T, options: LockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const token = newToken();

  for (;;) {
    const created = create(path, token);
    if (created.ok) {
      try {
        return fn();
      } finally {
        removeIfStill(path, token);
      }
    }
    breakIfStale(path, staleMs);
    if (Date.now() > deadline) {
      // On Windows a refusal that never ends is a permission problem, not another writer.
      if (created.error.code !== 'EEXIST') throw created.error;
      throw new SourceboundError('STORE_BUSY', 'Another process is writing to the store. Try again in a moment.');
    }
    sleep(25);
  }
}
