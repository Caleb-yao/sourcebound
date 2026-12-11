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

/**
 * Runs `fn` while holding an exclusive lock file, so that several processes
 * (say Claude Desktop, Claude Code and the CLI) can share one store. A lock
 * left by a process that died, or older than `staleMs`, is taken over.
 */
export function withLock<T>(path: string, fn: () => T, options: LockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(path, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fd !== undefined) {
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        closeSync(fd);
      }
      try {
        return fn();
      } finally {
        try {
          unlinkSync(path);
        } catch {
          // Already removed by a takeover; nothing to release.
        }
      }
    }

    try {
      const holder = Number.parseInt(readFileSync(path, 'utf8').split(' ')[0] ?? '', 10);
      const age = Date.now() - statSync(path).mtimeMs;
      if ((Number.isInteger(holder) && holder !== process.pid && !isAlive(holder)) || age > staleMs) {
        unlinkSync(path);
        continue;
      }
    } catch {
      // The holder released the lock between our checks; try again.
      continue;
    }

    if (Date.now() > deadline) {
      throw new SourceboundError('STORE_BUSY', 'Another process is writing to the store. Try again in a moment.');
    }
    sleep(25);
  }
}
