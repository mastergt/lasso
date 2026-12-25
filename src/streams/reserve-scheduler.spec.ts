import { EventsService } from '../events/events.service';
import { streamFixture } from '../../test/support/fixtures';
import { OptionsService } from '../options/options.service';
import { validReserveQuality } from '../options/options.interface';
import { StreamsService } from './streams.service';
import { InputDiagnostics, diagnosticId } from './input-diagnostics';
import { ReserveScheduler } from './reserve-scheduler';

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
  const engine = {
    stats: { processAlive: true, isRunning: true },
    uri: channel.inputs[0].uri,
  };
  const online = jest.fn();
  beforeEach(async () => {
    jest.useFakeTimers();
    start.mockReset();
    online.mockResolvedValue([engine]);
    events = new EventsService();
    scheduler = new ReserveScheduler(
      {
        findAllStreams: async () => [channel, second],
        findStream: async () => channel,
        findAllOnlineStreams: online,
        findRunningStream: () => engine,
      } as unknown as StreamsService,
      { start, cancelAutomatic: jest.fn() } as unknown as InputDiagnostics,
      { getOptions: async () => ({}) } as OptionsService,
      events,
    );
    await scheduler.onApplicationBootstrap();
  });
  afterEach(() => {
    scheduler.onModuleDestroy();
    jest.useRealTimers();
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
      plan,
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
      { maxCc: -1 },
      { maxPes: 0.2 },
      { minKbps: '0' },
    ])
      expect(validReserveQuality({ ...plan, ...bad } as typeof plan)).toBe(
        false,
      );
  });
});
