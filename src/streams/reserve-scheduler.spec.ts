import { EventsService } from '../events/events.service';
import { streamFixture } from '../../test/support/fixtures';
import { OptionsService } from '../options/options.service';
import { validReserveQuality } from '../options/options.interface';
import { StreamsService } from './streams.service';
import { InputDiagnostics, diagnosticId } from './input-diagnostics';
import { ReserveScheduler, degraded } from './reserve-scheduler';
import { CommandJournal } from './command-journal';
import { MediaMonitor } from './media-monitor';
import { reservePolicy } from './media-core';
import type { ReserveProfile } from '../options/options.interface';

const plan = {
  enabled: true,
  channels: [1],
  interval: 1,
  seconds: 10,
  minKbps: 0,
  maxCc: 0,
  maxPes: 0,
};
describe('reserve quality schedule', () => {
  let events: EventsService, scheduler: ReserveScheduler;
  const channel = { ...streamFixture(), isActive: true };
  const second = { ...streamFixture(2), isActive: true };
  const start = jest.fn();
  const automaticSwitch = jest.fn();
  const snapshot = jest.fn();
  const target = channel.inputs[1].uri;
  const result = {
    id: diagnosticId(1, channel.inputs[1]),
    automatic: true,
    eligible: true,
    samples: 5,
    finished: 0,
  };
  const points = () =>
    Array.from({ length: 10 }, (_, i) => ({
      at: Date.now() - (9 - i) * 1000,
      bps: 1000,
      errors: 1,
      dropped: 0,
      state: 'Ошибки MPEG-TS',
    }));
  const engine = {
    session: Symbol(),
    stableFor: 120000,
    stats: { processAlive: true, isRunning: true },
    uri: channel.inputs[0].uri,
  };
  const online = jest.fn();
  beforeEach(async () => {
    jest.useFakeTimers();
    start.mockReset();
    delete channel.automation;
    result.eligible = true;
    engine.stableFor = 120000;
    start.mockImplementation(() => {
      result.finished = Date.now();
    });
    automaticSwitch.mockReset().mockResolvedValue(true);
    snapshot.mockReset();
    online.mockResolvedValue([engine]);
    events = new EventsService();
    scheduler = new ReserveScheduler(
      {
        findAllStreams: async () => [channel, second],
        findStream: async () => channel,
        findAllOnlineStreams: online,
        findRunningStream: () => engine,
        automaticSwitch,
      } as unknown as StreamsService,
      {
        start,
        list: () => [result],
        cancelAutomatic: jest.fn(),
      } as unknown as InputDiagnostics,
      { getOptions: async () => ({}) } as OptionsService,
      events,
      { snapshot } as unknown as MediaMonitor,
      { automatic: jest.fn() } as unknown as CommandJournal,
    );
    await scheduler.onApplicationBootstrap();
  });
  afterEach(() => {
    scheduler.onModuleDestroy();
    jest.useRealTimers();
  });
  const regional: ReserveProfile = {
    name: 'Регион',
    channels: [1],
    mode: 'return',
    timeout: 7,
    minKbps: 4200,
    maxCc: 2,
    maxPes: 1,
  };
  it('rejects overlapping assignments, bad limits and invalid profile names', () => {
    for (const profiles of [
      [regional, { ...regional, name: 'Другой' }],
      [{ ...regional, channels: [3] }],
      [{ ...regional, maxPes: -1 }],
      [{ ...regional, name: ' ' }],
      [regional, { ...regional, channels: [], name: 'регион' }],
    ]) {
      expect(validReserveQuality({ ...plan, profiles })).toBe(false);
    }
  });
  it('applies the same regional thresholds and permissions offline and online', async () => {
    channel.automation = {
      failover: true,
      paused: false,
      preferredUri: target,
    };
    const config = { ...plan, profiles: [regional] };
    const policy = reservePolicy(
      { ...channel, httpEnabled: true },
      { reserveQuality: config },
      true,
    );
    expect(policy).toMatchObject({
      timeout: 7,
      failures: 2,
      successes: 2,
      failover: false,
      target,
    });
    events.eventPipe.emit('reserveQuality', config);
    await jest.advanceTimersByTimeAsync(70000);
    expect(start.mock.calls[0][2]).toMatchObject({
      timeout: 7,
      failures: 2,
      successes: 2,
    });
    expect(automaticSwitch).toHaveBeenCalledTimes(1);
    expect(automaticSwitch.mock.calls[0][3]).toBe('return');
  });
  it('observation suppresses both return modes and quality switching', async () => {
    channel.automation = {
      failover: true,
      paused: false,
      preferredUri: target,
      offlineReturn: true,
    };
    const config = {
      ...plan,
      profiles: [{ ...regional, mode: 'observe' as const }],
    };
    const policy = reservePolicy(
      { ...channel, httpEnabled: true },
      { reserveQuality: config },
      true,
    );
    expect(policy.preferred).toBeUndefined();

    expect(policy.failover).toBe(false);
    events.eventPipe.emit('reserveQuality', config);
    await jest.advanceTimersByTimeAsync(70000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(automaticSwitch).not.toHaveBeenCalled();
  });
  it('requires consecutive successful checks on the same live session for return', async () => {
    channel.automation = {
      failover: false,
      preferredUri: target,
      paused: false,
    };
    events.eventPipe.emit('reserveQuality', plan);
    await jest.advanceTimersByTimeAsync(10000);
    result.eligible = false;
    await jest.advanceTimersByTimeAsync(60000);
    result.eligible = true;
    await jest.advanceTimersByTimeAsync(60000);
    engine.session = Symbol();
    await jest.advanceTimersByTimeAsync(60000);
    expect(automaticSwitch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60000);
    expect(automaticSwitch).toHaveBeenCalledTimes(1);
    expect(automaticSwitch.mock.calls[0].slice(0, 4)).toEqual([
      1,
      engine.session,
      target,
      'return',
    ]);
    expect(snapshot).not.toHaveBeenCalled();
  });
  it('respects manual pause, minimum dwell and settings changes', async () => {
    channel.automation = {
      failover: false,
      preferredUri: target,
      paused: true,
    };
    events.eventPipe.emit('reserveQuality', plan);
    await jest.advanceTimersByTimeAsync(130000);
    channel.automation.paused = false;
    engine.stableFor = 119999;
    await jest.advanceTimersByTimeAsync(120000);
    engine.stableFor = 120000;
    events.eventPipe.emit('automationChanged', 1);
    await jest.advanceTimersByTimeAsync(60000);
    expect(automaticSwitch).not.toHaveBeenCalled();
  });
  it('only uses a fresh uninterrupted degraded output for quality failover', async () => {
    channel.automation = { failover: true, paused: false };
    const recent = points();
    expect(degraded(recent, Date.now() + 3000)).toBe(false);
    recent[2].dropped = 1;
    expect(degraded(recent, Date.now())).toBe(false);
    snapshot.mockImplementation(() => ({
      online: false,
      current: {},
      points: points(),
    }));
    events.eventPipe.emit('reserveQuality', plan);
    await jest.advanceTimersByTimeAsync(10000);
    expect(automaticSwitch).not.toHaveBeenCalled();
    snapshot.mockImplementation(() => ({
      online: true,
      current: {},
      points: points(),
    }));
    await jest.advanceTimersByTimeAsync(60000);
    expect(automaticSwitch.mock.calls[0].slice(0, 4)).toEqual([
      1,
      engine.session,
      target,
      'quality',
    ]);
  });
  it('is opt-in, selects the reserve only and waits between completed sweeps', async () => {
    await jest.advanceTimersByTimeAsync(120000);
    expect(start).not.toHaveBeenCalled();
    let resolve: () => void;
    start.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)));
    events.eventPipe.emit('reserveQuality', plan);
    await jest.advanceTimersByTimeAsync(100000);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      channel,
      diagnosticId(1, channel.inputs[1]),
      { ...plan, timeout: 5, failures: 2, successes: 2 },
    );
    resolve();
    await jest.advanceTimersByTimeAsync(60001);
    expect(start).toHaveBeenCalledTimes(2);
    events.eventPipe.emit('reserveQuality', { ...plan, enabled: false });
    await jest.advanceTimersByTimeAsync(120000);
    expect(start).toHaveBeenCalledTimes(2);
  });
  it('skips an input in use on another channel', async () => {
    online.mockResolvedValue([
      engine,
      { ...engine, uri: channel.inputs[1].uri },
    ]);
    events.eventPipe.emit('reserveQuality', plan);
    await jest.advanceTimersByTimeAsync(11000);
    expect(start).not.toHaveBeenCalled();
  });
  it('rejects invalid limits and empty or duplicate channel selections', () => {
    for (const bad of [
      { channels: [] },
      { channels: [1, 1] },
      { interval: 0 },
      { seconds: 31 },
      { timeout: 16 },
      { successes: 0 },
      { failures: 11 },
      { maxCc: -1 },
      { maxPes: 0.2 },
      { minKbps: '0' },
    ])
      expect(validReserveQuality({ ...plan, ...bad } as typeof plan)).toBe(
        false,
      );
  });
});
