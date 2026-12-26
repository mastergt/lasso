import { EventEmitter } from 'events';
import { memoryDatabase } from '../../test/support/database';
import { loggerStub } from '../../test/support/logger';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { AnalyserService } from '../streams/analyser.service';
import { StreamsService } from '../streams/streams.service';
import { SchedulerService } from './scheduler.service';
import { SchedulerController } from './scheduler.controller';
import { MediaCore } from '../streams/media-core';

describe('one-shot source switches', () => {
  const uri = streamFixture().inputs[1].uri;
  const time = (ms: number) => new Date(Date.now() + ms).toISOString();
  const tick = (ms = 0) => jest.advanceTimersByTimeAsync(ms);
  let memory: ReturnType<typeof memoryDatabase>;
  let service: StreamsService;
  let scheduler: SchedulerService;
  let events: { eventPipe: EventEmitter };
  const create = () =>
    new SchedulerService(
      loggerStub(),
      service,
      memory.db,
      {} as AnalyserService,
      events,
    );
  const task = () =>
    memory.saved().streams[0].inputs.find((i) => i.uri === uri)?.scheduled;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    memory = memoryDatabase({
      streams: [streamFixture()],
      profiles: [profileFixture()],
    });
    events = { eventPipe: new EventEmitter() };
    service = new StreamsService(loggerStub(), memory.db, events);
    scheduler = create();
  });
  afterEach(() => scheduler.onModuleDestroy());

  it('moves a pending task by opaque ID and rejects stale cancellation', async () => {
    const api = new SchedulerController(service);
    const at = time(5000),
      next = time(12000);
    await service.scheduleSwitch(1, uri, at);
    const page = await api.page();
    expect(JSON.stringify(page)).not.toContain(uri);
    const id = page.pending[0].id;
    await api.change({ number: 1, id, at, time: next, action: 'move' });
    await expect(
      api.change({ number: 1, id, at, action: 'cancel' }),
    ).rejects.toThrow('изменено');
    await tick(6000);
    expect(task()).toEqual({ at: next });
    await api.change({ number: 1, id, at: next, action: 'cancel' });
    await tick(7000);
    expect(task().status).toBe('cancelled');
    expect((await api.page()).pending).toHaveLength(0);
  });

  it('reconciles an offline scheduled change once without a second FFmpeg command', async () => {
    scheduler.onModuleDestroy();
    const call = jest.fn().mockResolvedValue({ calendar: [] });
    const core = {
      path: '/private/core.sock',
      call,
      syncCalendar: jest.fn(),
    } as unknown as MediaCore;
    service = new StreamsService(
      loggerStub(),
      memory.db,
      events,
      undefined,
      undefined,
      undefined,
      core,
    );
    scheduler = create();
    const at = time(2000);
    await service.setAutomation(1, true, uri);
    await service.scheduleSwitch(1, uri, at);
    await tick(2100);
    expect(task().status).toBeUndefined();
    call.mockResolvedValue({
      calendar: [
        {
          id: 1,
          uri,
          at: Date.parse(at),
          finishedAt: Date.now(),
          status: 'started',
        },
      ],
    });
    await tick(1100);
    expect(task().status).toBe('started');
    expect(memory.saved().streams[0].automation.paused).toBe(true);
    expect(memory.saved().streams[0].inputs[0].uri).toBe(uri);
    await service.executeSwitch(1, uri, at, true);
    expect(call.mock.calls).toEqual([[{ op: 'status' }], [{ op: 'status' }]]);
  });

  it('restores a pending task and changes only priority for a stopped stream', async () => {
    const at = time(5000);
    await service.scheduleSwitch(1, uri, at);
    scheduler.onModuleDestroy();
    await memory.storage.reload();
    scheduler = create();
    await memory.storage.push('/settings', {});
    memory.db.isDbReady.emit('yes');
    await tick(4999);
    expect(task()).toEqual({ at });
    await tick(1);
    expect(task().status).toBe('priority');
    expect(memory.saved().streams[0].inputs[0].uri).toBe(uri);
    expect(memory.saved().streams[0].isActive).toBe(false);
    expect(service.findRunningStream(1)).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('skips overdue tasks on startup and does not change priorities', async () => {
    await memory.storage.push('/streams[0]/inputs[1]/scheduled', {
      at: time(-100),
    });
    await memory.storage.push('/settings', {});
    memory.db.isDbReady.emit('yes');
    await tick(200);
    expect(task().status).toBe('expired');
    expect(memory.saved().streams[0].inputs[1].uri).toBe(uri);
  });

  it('reschedules, cancels and removes timers for changed or deleted streams', async () => {
    await service.scheduleSwitch(1, uri, time(10));
    const at = time(1000);
    await service.scheduleSwitch(1, uri, at);
    await service.updateStream({ ...streamFixture(), name: 'Updated' });
    await tick(50);
    expect(task()).toEqual({ at });
    await service.scheduleSwitch(1, uri, at, true);
    expect(task().status).toBe('cancelled');
    expect(jest.getTimerCount()).toBe(0);
    await service.scheduleSwitch(1, uri, time(500));
    const stream = streamFixture();
    stream.inputs[1].isActive = false;
    await service.updateStream(stream);
    expect(task().status).toBe('cancelled');
    await service.updateStream(streamFixture());
    await service.scheduleSwitch(1, uri, time(500));
    await service.deteleStream(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('claims a job before restart and ignores duplicate handlers', async () => {
    const at = time(1000);
    await memory.storage.push('/streams[0]/isActive', true);
    const restart = jest.fn(async () => {
      expect(task().status).toBe('requested');
      engine.uri = uri;
    });
    const engine = {
      params: streamFixture(),
      restart,
      uri: 'old',
      stats: { desiredRunning: true, processAlive: true },
    };
    Object.assign(service, { runningStreams: [engine] });
    await service.scheduleSwitch(1, uri, at);
    jest.setSystemTime(Date.parse(at));
    await Promise.all([
      service.executeSwitch(1, uri, at, false),
      service.executeSwitch(1, uri, at, false),
    ]);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(task().status).toBe('started');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects invalid, past or conflicting dates, and skips unavailable targets', async () => {
    await expect(service.scheduleSwitch(1, uri, '12:00')).rejects.toThrow();
    await expect(service.scheduleSwitch(1, uri, time(-10))).rejects.toThrow();
    const at = time(1000);
    await service.scheduleSwitch(1, uri, at);
    await expect(
      service.scheduleSwitch(1, streamFixture().inputs[0].uri, at),
    ).rejects.toThrow();
    await memory.storage.push('/streams[0]/inputs[1]/isBroken', true);
    await tick(1000);
    expect(task().status).toBe('unavailable');
    expect(memory.saved().streams[0].inputs[1].uri).toBe(uri);
  });
});
