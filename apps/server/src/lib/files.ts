/**
 * Uploaded files on disk: <root>/<user id>/<kind>/<random 128-bit name>.<ext>.
 *
 * Rows keep the relative path only. Every read resolves the path and checks that it stays inside
 * the root, so a tampered row can never reach another file (path traversal). Names are random, so
 * the original file name never touches the file system. Files are written owner-only (0600).
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;

interface Log {
  warn(obj: object, msg: string): void;
}

export class FileStore {
  readonly root: string;
  private readonly log: Log;

  constructor(root: string, log: Log) {
    this.root = resolve(root);
    this.log = log;
  }


  async save(ownerId: string, kind: string, blob: Buffer, extension: string): Promise<string> {
    if (!SAFE_SEGMENT.test(ownerId) || !SAFE_SEGMENT.test(kind) || !/^\.[a-z0-9]{1,8}$/u.test(extension)) {
      throw new Error('Refusing to store a file under an unsafe path.');
    }
    const rel = `${ownerId}/${kind}/${randomBytes(16).toString('hex')}${extension}`;
    const target = resolve(this.root, rel);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, blob, { flag: 'wx', mode: 0o600 });
    return rel;
  }


  /** Absolute path of a stored file, or null when the path is missing, outside the root or not a file. */
  async path(rel: string | null | undefined): Promise<string | null> {
    if (!rel) {
      return null;
    }
    const target = resolve(this.root, rel);
    const inside = relative(this.root, target);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) {
      return null;
    }
    try {
      return (await stat(target)).isFile() ? target : null;
    } catch {
      return null;
    }
  }


  async open(rel: string | null | undefined): Promise<ReadStream | null> {
    const target = await this.path(rel);
    return target ? createReadStream(target) : null;
  }


  async read(rel: string | null | undefined): Promise<Buffer | null> {
    const target = await this.path(rel);
    return target ? readFile(target) : null;
  }


  async delete(...rels: (string | null | undefined)[]): Promise<void> {
    for (const rel of rels) {
      const target = await this.path(rel);
      if (!target) {
        continue;
      }
      try {
        await unlink(target);
      } catch (error) {
        this.log.warn({ err: error, path: rel }, 'file_delete_failed');
      }
    }
  }


  /** Remove every file stored for one owner (account deletion). */
  async deleteOwner(ownerId: string): Promise<void> {
    if (!SAFE_SEGMENT.test(ownerId)) {
      return;
    }
    const target = resolve(this.root, ownerId);
    if (dirname(target) === this.root) {
      await rm(target, { recursive: true, force: true });
    }
  }
}
