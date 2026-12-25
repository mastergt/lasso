import { EventsService } from '../events/events.service';
import { streamFixture } from '../../test/support/fixtures';
import { InputDiagnostics, diagnosticId } from './input-diagnostics';
import { MediaMonitor, ChannelQuality } from './media-monitor';
import { AnalyserService } from './analyser.service';

describe('isolated input checks', () => {
  const events = new EventsService();
  let checks: InputDiagnostics;
  const close = jest.fn();
  const open = jest.fn(() => ({ close, connected: () => true }));
  const inspectUri = jest.fn();
  const stream = streamFixture();
  stream.inputs[0].uri = 'udp://239.1.1.1:5555';
  stream.inputs[1].uri = 'https://example.invalid/live.m3u8?token=hidden';
  const [udp, hls] = stream.inputs.map((i) => diagnosticId(1, i));
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    checks = new InputDiagnostics(
      { open, overview: () => ({ online: true }) } as unknown as MediaMonitor,
      { inspectUri } as unknown as AnalyserService,
      events,
    );
  });
  afterEach(() => {
    checks.onModuleDestroy();
    jest.useRealTimers();
  });
  it('collects independent input errors, closes and expires samples', () => {
    checks.start(stream, udp);
    const receive = (
      open.mock.calls[0] as unknown as [
        number,
        string,
        (q: ChannelQuality) => void,
      ]
    )[2];
    const report = {
      state: 'Ошибки MPEG-TS',
      current: {
        cc: 2,
        tei: 1,
        pes: 0,
        psi: 0,
        pcrErrors: 1,
        syncBytes: 0,
        bps: 2e6,
        pids: [{ pid: 256, type: 'video', codec: 'H.264' }],
      },
    } as ChannelQuality;
    receive(report);
    receive(report);
    expect(checks.list(1)[0]).toMatchObject({
      samples: 2,
      errors: { cc: 4, tei: 2, pcr: 2 },
      tracks: ['256: H.264'],
    });
    expect(() => checks.start(stream, udp)).toThrow('уже проверяется');
    jest.advanceTimersByTime(30000);
    expect(close).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(300000);
    expect(checks.list(1)).toEqual([]);
  });
  it('uses the existing probe queue for HLS without changing source health', async () => {
    const before = structuredClone(stream);
    inspectUri.mockResolvedValue({ isSuccess: true, data: ['audio: aac'] });
    checks.start(stream, hls);
    await Promise.resolve();
    expect(checks.list(1)[0].tracks).toEqual(['audio: aac']);
    expect(JSON.stringify(checks.list(1))).not.toContain('hidden');
    expect(open).not.toHaveBeenCalled();
    expect(stream).toEqual(before);
  });
  it('cancels checks on edit, rejects stale ids and caps concurrent connections', () => {
    inspectUri.mockReturnValue(new Promise(() => {}));
    checks.start(stream, udp);
    checks.start(stream, hls);
    const other = streamFixture(2);
    expect(() => checks.start(other, diagnosticId(2, other.inputs[0]))).toThrow(
      'две проверки',
    );
    const edited = structuredClone(stream);
    edited.inputs[0].uri = 'udp://239.1.1.2:5555';
    events.eventPipe.emit('updateStream', edited);
    expect(close).toHaveBeenCalled();
    expect(() => checks.start(edited, udp)).toThrow('изменился');
    events.eventPipe.emit('configurationReplaced');
    expect(checks.list(1)).toEqual([]);
    expect(inspectUri.mock.calls[0][1].aborted).toBe(true);
  });
});
