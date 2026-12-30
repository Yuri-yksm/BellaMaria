import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Files {
  put(name: string, data: Buffer): Promise<void>;
  get(name: string): Promise<Buffer | null>;
  del(name: string): Promise<void>;
}

export class DiskFiles implements Files {
  #dir: string;
  constructor(dir: string) { this.#dir = dir; }
  put(name: string, data: Buffer) { return writeFile(join(this.#dir, name), data); }
  get(name: string) { return readFile(join(this.#dir, name)).catch(() => null); }
  del(name: string) { return rm(join(this.#dir, name), { force: true }); }
}
