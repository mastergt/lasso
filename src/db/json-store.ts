import { randomUUID } from 'crypto';
import { access, open, readFile, rename, unlink } from 'fs/promises';
import { constants } from 'fs';
import { dirname } from 'path';
import { ConfigWithAdapter, JsonDB } from 'node-json-db';
import { MediaPolicy } from '../streams/media-policy';
import { Configuration, readConfiguration } from './configuration';

async function writeNew(path: string, bytes: Buffer) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Составные изменения выполняются под DbService.mutations. Читатели видят
// только опубликованный снимок, даже если JsonDB уже изменил черновик.
export class JsonStore {
  private current: JsonDB;
  saveErrors = 0;
  private failed = false;

  async ready(): Promise<boolean> {
    if (!this.current || this.failed) return false;
    try {
      await access(this.file, constants.R_OK);
      await access(dirname(this.file), constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  constructor(
    private readonly file: string,
    private readonly policy: MediaPolicy,
    private readonly legacy: boolean,
  ) {}

  async initialize() {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      bytes = Buffer.from('{}');
    }
    const data = readConfiguration(bytes, this.policy, false, this.legacy);
    await access(dirname(this.file), constants.W_OK | constants.X_OK);
    const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (
      ['profiles', 'streams', 'users', 'settings'].some((key) => !(key in raw))
    ) {
      await this.publish(data);
    } else {
      this.current = await this.snapshot(data);
    }
  }

  private async snapshot(data: Configuration) {
    const db = new JsonDB(
      new ConfigWithAdapter(
        {
          readAsync: async () => data,
          writeAsync: async () => {
            throw new Error('Снимок не допускает прямую запись');
          },
        },
        false,
        '/',
      ),
    );
    await db.getData('/');
    return db;
  }

  async getData(path: string) {
    return structuredClone(await this.current.getData(path));
  }

  async push(path: string, value: unknown, override = true) {
    const draft = await this.snapshot(await this.getData('/'));
    await draft.push(path, structuredClone(value), override);
    await this.publish(await draft.getData('/'));
  }

  async delete(path: string) {
    const draft = await this.snapshot(await this.getData('/'));
    await draft.delete(path);
    await this.publish(await draft.getData('/'));
  }

  private async publish(data: Configuration) {
    const validated = readConfiguration(
      Buffer.from(JSON.stringify(data)),
      this.policy,
      false,
      this.legacy,
    );
    const bytes = Buffer.from(JSON.stringify(validated, null, 2));
    const next = await this.snapshot(validated);
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeNew(tmp, bytes);
      await rename(tmp, this.file);
      this.current = next;
      this.failed = false;
    } catch (error) {
      this.failed = true;
      this.saveErrors++;
      throw error;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  async replace(bytes: Buffer) {
    const data = readConfiguration(bytes, this.policy, true, this.legacy);
    const backup = `${this.file}.${Date.now()}-${randomUUID()}.bak`;
    try {
      await writeNew(backup, await readFile(this.file));
    } catch (error) {
      this.failed = true;
      this.saveErrors++;
      throw error;
    }
    await this.publish(data);
    return data;
  }
}
