import { EventEmitter } from 'node:events';
import { ConfigService } from '../config/config.service';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { MediaPolicy } from './media-policy';
import {
  CoreEngine,
  MediaCore,
  reservePolicy,
  calendarTasks,
} from './media-core';

describe('independent FFmpeg supervisor', () => {
  const config = (path: string, http = 'rust') =>
    ({
      get: (k: string) => (k === 'coreSocket' ? path : http),
    }) as unknown as ConfigService;
  const stream = streamFixture();
  const reserveQuality = {
    enabled: true,
    channels: [1],
    interval: 5,
    seconds: 10,
    minKbps: 1,
    maxCc: 0,
    maxPes: 0,
  };
  it('exports only pending UTC tasks, including priority changes on stopped streams', () => {
    const channel = streamFixture();
    const at = '2027-01-01T00:00:00.123Z';
    channel.inputs[0].scheduled = { at };
    channel.inputs[1].scheduled = { at, status: 'cancelled' };
    expect(calendarTasks([channel])).toEqual([
      {
        id: 1,
        uri: channel.inputs[0].uri,
        at: 1798761600123,
        active: false,
        available: true,
      },
    ]);
    channel.inputs[0].scheduled.at = '09:15';
    expect(calendarTasks([channel])).toEqual([]);
  });
  it('sends FFprobe policy and suppresses decisions while paused', () => {
    const channel = streamFixture();
    channel.httpEnabled = true;
    channel.automation = {
      failover: true,
      preferredUri: channel.inputs[1].uri,
      paused: false,
    };
    const policy = reservePolicy(channel, { reserveQuality }, true);
    expect(policy).toMatchObject({
      failover: true,
      timeout: 5,
      failures: 2,
      successes: 2,
    });
    expect(policy.preferred).toBeUndefined();
    channel.automation.paused = true;
    const paused = reservePolicy(channel, { reserveQuality }, true);
    expect(paused.failover).toBe(false);
    expect(paused.preferred).toBeUndefined();
    expect(paused.monitor).toBe(true);
  });
  it('only delegates preferred return with explicit permission and a live schedule', () => {
    const channel = streamFixture(1);
    const preferredUri = channel.inputs[0].uri;
    channel.automation = { paused: false, preferredUri, failover: true };
    expect(
      reservePolicy(channel, { reserveQuality })?.preferred,
    ).toBeUndefined();
    channel.automation.offlineReturn = true;
    channel.inputs[1].scheduled = { at: '2027-01-01T00:00:00.000Z' };
    expect(reservePolicy(channel, { reserveQuality })).toMatchObject({
      preferred: preferredUri,
      interval: 5,
      refresh: 5,
      scheduled: [1798761600],
    });
    expect(
      reservePolicy(channel, {
        reserveQuality: { ...reserveQuality, channels: [2] },
      }),
    ).toBeUndefined();
    expect(
      reservePolicy(channel, {
        reserveQuality: { ...reserveQuality, enabled: false },
      }),
    ).toBeUndefined();
    channel.automation.paused = true;
    const paused = reservePolicy(channel, {
      reserveQuality,
      refreshStreams: { enabled: true, interval: 2 },
    });
    expect(paused?.preferred).toBeUndefined();
    expect(paused?.refresh).toBe(5);
    channel.automation.paused = false;
    channel.inputs[0].isActive = false;
    expect(
      reservePolicy(channel, { reserveQuality })?.preferred,
    ).toBeUndefined();
  });
  it('sends a controller heartbeat and explicitly clears disabled policies', async () => {
    const { core, call, engine } = setup();
    core.settings = async () => ({});
    expect(core.inputOccupied('free')).toBe(true);
    call.mockResolvedValue({
      streams: [{ number: 42, pid: 123, currentUri: 'restored' }],
    });
    jest.spyOn(engine, 'missing').mockImplementation(() => undefined);
    await core.onApplicationBootstrap();
    expect(core.inputOccupied('restored')).toBe(true);
    expect(core.inputOccupied('free')).toBe(false);
    core.onModuleDestroy();
    expect(call).toHaveBeenCalledWith({
      op: 'status',
      controller: true,
      policies: { [engine.number]: null },
    });
  });
  function setup() {
    const core = new MediaCore(config('/private/core.sock'));
    const call = jest.spyOn(core, 'call').mockResolvedValue({
      number: 1,
      pid: 101,
      state: 'running',
      currentUri: stream.inputs[1].uri,
      inputNumber: 2,
      logs: [],
      broken: [],
      restartCount: 0,
    });
    const engine = new CoreEngine(
      core,
      structuredClone(stream),
      profileFixture(),
      new MediaPolicy(),
      new EventEmitter(),
    );
    return { core, call, engine };
  }
  it('requires an absolute private endpoint and the Rust HTTP implementation', () => {
    expect(() => new MediaCore(config('relative.sock'))).toThrow('coreSocket');
    expect(() => new MediaCore(config('/private/core.sock', 'node'))).toThrow(
      'httpEngine',
    );
  });
  it('reattaches to the actual input and disconnects without issuing stop', async () => {
    const { core, call, engine } = setup();
    await engine.start();
    expect(call.mock.calls[0][0]).toMatchObject({ op: 'ensure', id: 1 });
    expect(engine.stats).toMatchObject({
      pid: 101,
      inputNumber: 2,
      isRunning: true,
    });
    core.onModuleDestroy();
    expect(call).toHaveBeenCalledTimes(1);
    expect(core.engines.size).toBe(0);
  });
  it('refuses invalid replacements before sending a lifecycle command', async () => {
    const { call, engine } = setup();
    await engine.start();
    await expect(
      engine.restart(stream, {
        name: 'invalid',
        params: ['-progress', 'pipe:4'],
      }),
    ).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(1);
    expect(engine.stats.pid).toBe(101);
  });
  it('serializes stop after a pending restart, and never starts on disconnect', async () => {
    const { engine, call } = setup();
    await engine.start();
    let done: () => void;
    call.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = () => resolve({});
        }),
    );
    const restart = engine.restart();
    await Promise.resolve();
    const stop = engine.dispose();
    expect(call).toHaveBeenCalledTimes(2);
    done();
    await restart;
    expect(await stop).toBe(true);
    expect(call.mock.calls.map(([r]) => r.op)).toEqual([
      'ensure',
      'restart',
      'stop',
    ]);
    engine.missing();
    expect(call).toHaveBeenCalledTimes(3);
  });
  it('reports lost control and requires confirmation for an explicit stop', async () => {
    const { core, engine, call } = setup();
    await engine.start();
    engine.offline();
    expect(engine.stats.isRunning).toBe(false);
    call.mockRejectedValueOnce(new Error('offline'));
    expect(await engine.dispose()).toBe(false);
    expect(core.engines.get(1)).toBe(engine);
    expect(await engine.dispose()).toBe(true);
  });
});
