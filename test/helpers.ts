import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/** Overwrites a saved original on disk, as a person or another tool editing the file would. */
export function alterOriginal(dir: string, sha256: string, text: string): void {
  const path = join(dir, 'blobs', 'sha256', sha256.slice(0, 2), sha256);
  chmodSync(path, 0o644);
  writeFileSync(path, text);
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
