import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Originals, stored once per distinct content under their SHA-256 and made
 * read-only. A file is written to a temporary name, flushed, then renamed,
 * so a crash never leaves a half-written original under a real name.
 */
export class BlobStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  pathFor(hash: string): string {
    return join(this.dir, 'sha256', hash.slice(0, 2), hash);
  }

  has(hash: string): boolean {
    return existsSync(this.pathFor(hash));
  }

  /** Stores the bytes if they are not stored yet; returns their SHA-256. */
  write(bytes: Uint8Array): string {
    const hash = sha256(bytes);
    const path = this.pathFor(hash);
    if (existsSync(path)) return hash;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const fd = openSync(tmp, 'wx');
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, path);
    } catch (error) {
      // Another process stored the same content first.
      if (existsSync(path)) unlinkSync(tmp);
      else throw error;
    }
    chmodSync(path, 0o444);
    return hash;
  }

  read(hash: string): Buffer | undefined {
    try {
      return readFileSync(this.pathFor(hash));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  remove(hash: string): void {
    const path = this.pathFor(hash);
    if (!existsSync(path)) return;
    chmodSync(path, 0o644);
    unlinkSync(path);
  }

  /** Every stored hash, for audits. Leftover temporary files are skipped. */
  list(): string[] {
    const root = join(this.dir, 'sha256');
    if (!existsSync(root)) return [];
    const hashes: string[] = [];
    for (const prefix of readdirSync(root)) {
      for (const name of readdirSync(join(root, prefix))) {
        if (/^[0-9a-f]{64}$/.test(name)) hashes.push(name);
      }
    }
    return hashes.sort();
  }
}
