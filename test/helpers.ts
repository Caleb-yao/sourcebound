import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fresh temporary directory, removed by `cleanup`. */
export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sourcebound-test-'));
}

function makeWritable(path: string): void {
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    if (statSync(child).isDirectory()) makeWritable(child);
    else chmodSync(child, 0o644);
  }
}

/** Removes a temporary directory, including read-only originals. */
export function cleanup(path: string): void {
  try {
    makeWritable(path);
  } catch {
    // Already gone.
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

/** A clock that advances one second per call, so records have distinct, predictable times. */
export function fakeClock(start = '2026-12-11T09:00:00.000Z'): () => Date {
  let t = Date.parse(start);
  return () => {
    const now = new Date(t);
    t += 1000;
    return now;
  };
}

export const LANDLORD =
  'Hi Sam — just a heads-up that rent goes up to $620 a week from 1 March. The bond stays the same. Cheers, Morgan';
