import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import * as fs from 'fs/promises';
import { EventEmitter } from 'events';
import { loggerStub } from '../../test/support/logger';
import { DbService } from './db.service';
import { MutationQueue } from './mutation-queue';
import { StreamsService } from '../streams/streams.service';
import { OptionsService } from '../options/options.service';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { MediaPolicy } from '../streams/media-policy';
import { defaults } from '../streams/http-settings';
import { MAX_IMPORT, readConfiguration } from './configuration';
import { JsonStore } from './json-store';

const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));
const config = () => ({
  profiles: [profileFixture()],
  streams: [streamFixture()],
  users: [
    { username: 'operator', password: 'fixture', role: 'admin' as const },
  ],
  settings: {},
});
const policy = new MediaPolicy();

describe('isolated JSON storage', () => {
  it('only publishes validated reserve settings for existing channels', async () => {
    await writeFile(file, bytes(config()));
    await store.initialize();
    const events = { eventPipe: new EventEmitter() };
    const applied = jest.fn();
    events.eventPipe.on('reserveQuality', applied);
    const options = new OptionsService(
      loggerStub(),
      { storage: store, mutations: new MutationQueue() } as DbService,
      events,
    );
    const plan = {
      enabled: true,
      channels: [1],
      interval: 15,
      seconds: 10,
      minKbps: 1000,
      maxCc: 1,
      maxPes: 0,
    };
    await expect(
      options.setReserveQuality({ ...plan, channels: [4] }),
    ).rejects.toThrow('несуществующий');
    await expect(
      options.setReserveQuality({ ...plan, interval: 0 }),
    ).rejects.toThrow('параметры FFprobe');
    expect(applied).not.toHaveBeenCalled();
    await options.setReserveQuality(plan);
    expect(applied).toHaveBeenCalledWith(plan);
    await expect(
      store.replace(
        bytes({
          ...config(),
          settings: { reserveQuality: { ...plan, maxCc: -1 } },
        }),
      ),
    ).rejects.toThrow('резервов');
    expect(await store.getData('/settings/reserveQuality')).toEqual(plan);
    const profile = {
      name: 'Регион',
      channels: [1],
      mode: 'return' as const,
      seconds: 12,
      minKbps: 3000,
      maxCc: 0,
      maxPes: 0,
    };
    const grouped = { ...plan, profiles: [profile] };
    await options.setReserveQuality(grouped);
    expect(await store.getData('/settings/reserveQuality')).toEqual(grouped);
    await expect(
      store.replace(
        bytes({
          ...config(),
          settings: {
            reserveQuality: { ...grouped, profiles: [profile, profile] },
          },
        }),
      ),
    ).rejects.toThrow('резервов');
    expect(await store.getData('/settings/reserveQuality')).toEqual(grouped);
  });
  it('imports HTTP-only channels and rejects invalid server settings before publication', async () => {
    await store.initialize();
    const snapshot = {
      ...config(),
      settings: { httpServer: defaults },
      streams: [{ ...streamFixture(), httpEnabled: true, output: '' }],
    };
    await store.replace(bytes(snapshot));
    expect(await store.getData('/settings/httpServer')).toEqual(defaults);
    expect(await store.getData('/streams[0]/output')).toBe('');
    snapshot.settings.httpServer = { ...defaults, port: 65536 };
    await expect(store.replace(bytes(snapshot))).rejects.toThrow(/port/);
    expect(await store.getData('/settings/httpServer')).toEqual(defaults);
  });
  let directory: string;
  let file: string;
  let store: JsonStore;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lasso-test-'));
    file = join(directory, 'fixture.json');
    store = new JsonStore(file, policy, true);
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  it('creates missing sections and distinguishes invalid JSON and filesystem errors', async () => {
    await store.initialize();
    expect(await store.getData('/')).toEqual({
      users: [],
      settings: {},
      profiles: [],
      streams: [],
    });
    await writeFile(file, '{"users":[');
    await expect(store.initialize()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(await readFile(file, 'utf8')).toBe('{"users":[');
    await expect(
      new JsonStore(directory, policy, true).initialize(),
    ).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('keeps disk and memory consistent after replacement, later edits, restore and reopen', async () => {
    const original = config();
    await writeFile(file, bytes(original));
    await store.initialize();
    const replacement = config();
    replacement.streams = [streamFixture(3)];
    await store.replace(bytes(replacement));
    const backup = (await readdir(directory)).find((name) =>
      name.endsWith('.bak'),
    );
    const path = join(directory, backup);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path)).toEqual(bytes(original));
    await store.push('/settings/isAutostartStream', true);
    const saved = await store.getData('/');
    expect(saved.streams).toEqual(replacement.streams);
    expect(saved.settings.isAutostartStream).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(saved);
    await store.replace(await readFile(path));
    const reopened = new JsonStore(file, policy, true);
    await reopened.initialize();
    expect(await reopened.getData('/')).toEqual(original);
    expect(await store.getData('/')).toEqual(original);
    expect(
      (await readdir(directory)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('never exposes a failed write or a mutable reference', async () => {
    await writeFile(file, bytes(config()));
    await store.initialize();
    const streams = await store.getData('/streams');
    streams[0].name = 'unsaved';
    await expect(store.delete('/profiles[0]')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(await store.getData('/')).toEqual(config());
    expect(await readFile(file)).toEqual(bytes(config()));
    await store.delete('/streams[0]');
    expect(await store.getData('/streams')).toEqual([]);
  });

  it('queues settings and stream edits around an import without overwriting the new snapshot', async () => {
    await writeFile(file, bytes(config()));
    await store.initialize();
    const db = {
      storage: store,
      isDbReady: new EventEmitter(),
      mutations: new MutationQueue(),
    } as DbService;
    const events = { eventPipe: new EventEmitter() };
    const service = new StreamsService(loggerStub(), db, events);
    const options = new OptionsService(loggerStub(), db, events);
    const starter = jest.spyOn(service, 'starter').mockResolvedValue(undefined);
    const replaced = jest.fn();
    events.eventPipe.on('configurationReplaced', replaced);
    const replacement = { ...config(), streams: [streamFixture(4)] };
    await Promise.all([
      service.updateStream({ ...streamFixture(), name: 'Before import' }),
      service.importConfiguration(bytes(replacement)),
      options.setIsAutostartStream(true),
    ]);
    expect(await store.getData('/streams')).toEqual(replacement.streams);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      ...replacement,
      settings: { isAutostartStream: true },
    });
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(starter).toHaveBeenCalledTimes(1);
    Object.assign(service, { runningStreams: [{}] });
    await expect(service.importConfiguration(bytes(config()))).rejects.toThrow(
      'Остановите',
    );
    expect(
      (await readdir(directory)).filter((name) => name.endsWith('.bak')),
    ).toHaveLength(1);
    expect(await store.getData('/streams')).toEqual(replacement.streams);
  });

  it('leaves the published snapshot intact if rename fails', async () => {
    await writeFile(file, bytes(config()));
    await store.initialize();
    jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(
      store.replace(bytes({ ...config(), streams: [] })),
    ).rejects.toThrow('rename failed');
    expect(store.saveErrors).toBe(1);
    expect(await store.ready()).toBe(false);
    expect(await store.getData('/')).toEqual(config());
    expect(await readFile(file)).toEqual(bytes(config()));
    await store.push('/settings/isAutostartStream', true);
    expect(await store.ready()).toBe(true);
    expect(store.saveErrors).toBe(1);
    expect(
      (await readdir(directory)).some((name) => name.endsWith('.tmp')),
    ).toBe(false);
  });

  it('rejects invalid imports before writing a backup or publishing changes', async () => {
    await writeFile(file, bytes(config()));
    await store.initialize();
    const invalid = [
      {},
      { ...config(), settings: { isFfmpegLogParse: 'false' } },
      {
        ...config(),
        settings: { refreshStreams: { enabled: true, interval: 0 } },
      },
      { ...config(), profiles: [] },
      { ...config(), users: [] },
      { ...config(), users: [{ username: 'viewer', password: 'pass' }] },
      {
        ...config(),
        users: [
          ...config().users,
          { username: 'x', role: 'owner', zitadel_id: '10' },
        ],
      },
      {
        ...config(),
        users: [
          ...config().users,
          { username: 'x', zitadel_id: '10' },
          { username: 'y', zitadel_id: '10' },
        ],
      },
      {
        ...config(),
        users: [...config().users, { username: 'x', zitadel_id: 123 }],
      },
      { ...config(), streams: [streamFixture(), streamFixture()] },
      {
        ...config(),
        streams: [{ ...streamFixture(), output: 'file:///local' }],
      },
      { ...config(), profiles: [{ ...profileFixture(), command: 'sh' }] },
      {
        ...config(),
        streams: [
          {
            ...streamFixture(),
            inputs: [
              { ...streamFixture().inputs[0], scheduled: { at: '13:00' } },
            ],
          },
        ],
      },
    ];
    for (const data of invalid) {
      await expect(store.replace(bytes(data))).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    await expect(
      store.replace(Buffer.alloc(MAX_IMPORT + 1)),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(await readdir(directory)).toEqual(['fixture.json']);
    expect(await store.getData('/')).toEqual(config());
    expect(await readFile(file)).toEqual(bytes(config()));
  });

  it('normalizes legacy form flags and numbers without interpreting false as enabled', () => {
    const data = config();
    Object.assign(data.streams[0], { number: '1' });
    Object.assign(data.streams[0].inputs[0], { isActive: 'false' });
    const parsed = readConfiguration(bytes(data), policy, true);
    expect(parsed.streams[0].number).toBe(1);
    expect(parsed.streams[0].inputs[0].isActive).toBe(false);
    expect(() => readConfiguration(bytes(data), policy, true, false)).toThrow();
  });
});
