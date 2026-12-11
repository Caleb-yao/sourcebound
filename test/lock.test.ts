import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceboundError } from '../src/core/errors.js';
import { withLock } from '../src/core/lock.js';
import { cleanup, tempDir } from './helpers.js';

// The lock talks to the file system through these three calls; tests replace them to stage races.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) };
});

const real = await vi.importActual<typeof import('node:fs')>('node:fs');
const openSync = vi.mocked(fs.openSync);
const readFileSync = vi.mocked(fs.readFileSync);
const statSync = vi.mocked(fs.statSync);
const realPlatform = process.platform;

let dir: string;
let lock: string;

beforeEach(() => {
  dir = tempDir();
  lock = join(dir, 'ledger.lock');
});

afterEach(() => {
  openSync.mockImplementation(real.openSync);
  readFileSync.mockImplementation(real.readFileSync);
  statSync.mockImplementation(real.statSync);
  setPlatform(realPlatform);
  cleanup(dir);
});

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** Makes creating the lock file fail with `code` while `when` says so. */
function refuseCreate(code: string, when: () => boolean): void {
  openSync.mockImplementation(((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (path === lock && flags === 'wx' && when()) throw fsError(code);
    return real.openSync(path, flags ?? 'r', mode);
  }) as typeof fs.openSync);
}

function errorOf(fn: () => unknown): NodeJS.ErrnoException {
  try {
    fn();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  throw new Error('expected an error');
}

/** The id of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  return child.pid!;
}

const lockCreates = () => openSync.mock.calls.filter(([path, flags]) => path === lock && flags === 'wx').length;

describe('withLock', () => {
  it('runs the function while the lock file exists, then removes it', () => {
    expect(withLock(lock, () => real.existsSync(lock))).toBe(true);
    expect(real.existsSync(lock)).toBe(false);
  });

  it('takes over a lock whose holder has died', () => {
    real.writeFileSync(lock, `${deadPid()} 2026-12-11T00:00:00.000Z\n`);
    expect(withLock(lock, () => 'taken')).toBe('taken');
  });

  it('on Windows, waits out a create refused with EPERM and then takes the lock', () => {
    setPlatform('win32');
    let refusals = 3;
    refuseCreate('EPERM', () => refusals-- > 0);
    expect(withLock(lock, () => 'taken')).toBe('taken');
    expect(lockCreates()).toBe(4);
    expect(real.existsSync(lock)).toBe(false);
  });

  it('on Windows, reports a refusal that lasts past the deadline as itself, not as STORE_BUSY', () => {
    setPlatform('win32');
    refuseCreate('EPERM', () => true);
    const fn = vi.fn();
    const started = Date.now();
    const error = errorOf(() => withLock(lock, fn, { timeoutMs: 100 }));
    expect(error.code).toBe('EPERM');
    expect(error).not.toBeInstanceOf(SourceboundError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(fn).not.toHaveBeenCalled();
  });

  it('elsewhere, does not retry a permission error', () => {
    setPlatform('linux');
    refuseCreate('EACCES', () => true);
    expect(errorOf(() => withLock(lock, () => 'taken')).code).toBe('EACCES');
    expect(lockCreates()).toBe(1);
  });

  it('times out instead of spinning when the lock file cannot be read', () => {
    real.writeFileSync(lock, 'held\n');
    readFileSync.mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      if (path === lock) throw fsError('EACCES');
      return real.readFileSync(path, options as BufferEncoding);
    }) as typeof fs.readFileSync);
    // Stop a loop that retries without waiting, instead of letting it run forever.
    openSync.mockImplementation(((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
      if (path === lock && lockCreates() > 200) throw fsError('ESPIN');
      return real.openSync(path, flags ?? 'r', mode);
    }) as typeof fs.openSync);
    const error = errorOf(() => withLock(lock, () => 'taken', { timeoutMs: 100 }));
    expect(error.code).toBe('STORE_BUSY');
    expect(lockCreates()).toBeLessThan(20);
  });

  it('leaves alone a lock that another process took after this one saw the dead holder', () => {
    real.writeFileSync(lock, `${deadPid()} 2026-12-11T00:00:00.000Z\n`);
    const theirs = `${process.pid} 2026-12-11T00:00:01.000Z other-process\n`;
    let raced = false;
    // Right after this process reads the dead lock, another one removes it and takes its own.
    statSync.mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (path === lock && !raced) {
        raced = true;
        real.writeFileSync(lock, theirs);
      }
      return real.statSync(path, options);
    }) as typeof fs.statSync);
    const fn = vi.fn();
    expect(errorOf(() => withLock(lock, fn, { timeoutMs: 150 })).code).toBe('STORE_BUSY');
    expect(fn).not.toHaveBeenCalled();
    expect(real.readFileSync(lock, 'utf8')).toBe(theirs);
    expect(real.existsSync(`${lock}.break`)).toBe(false);
  });

  it('on release, does not delete a lock that has changed hands', () => {
    const theirs = `${process.pid} 2026-12-11T00:00:01.000Z other-process\n`;
    withLock(lock, () => real.writeFileSync(lock, theirs));
    expect(real.readFileSync(lock, 'utf8')).toBe(theirs);
  });

  it('clears the guard left by a process that died while taking over a lock', () => {
    const dead = deadPid();
    real.writeFileSync(lock, `${dead} 2026-12-11T00:00:00.000Z\n`);
    real.writeFileSync(`${lock}.break`, `${dead} 2026-12-11T00:00:00.000Z\n`);
    expect(withLock(lock, () => 'taken')).toBe('taken');
    expect(real.existsSync(`${lock}.break`)).toBe(false);
  });
});
