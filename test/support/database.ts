import { EventEmitter } from 'events';
import { ConfigWithAdapter, JsonDB } from 'node-json-db';
import { DbService } from '../../src/db/db.service';
import { Stream } from '../../src/streams/stream.interface';
import { Profile } from '../../src/profiles/profiles.interface';
import { MutationQueue } from '../../src/db/mutation-queue';

interface TestData {
  settings?: import('../../src/options/options.interface').Settings['settings'];
  streams: Stream[];
  profiles: Profile[];
  users?: import('../../src/auth/auth.interface').User[];
}

export function memoryDatabase(initial: TestData) {
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  let saved = clone(initial);
  const adapter = {
    readAsync: jest.fn(async () => clone(saved)),
    writeAsync: jest.fn(async (value: TestData) => {
      saved = clone(value);
    }),
  };
  const storage = new JsonDB(new ConfigWithAdapter(adapter, true, '/'));
  const db = {
    storage,
    isDbReady: new EventEmitter(),
    mutations: new MutationQueue(),
  } as unknown as DbService;
  return { db, storage, adapter, saved: () => clone(saved) };
}
