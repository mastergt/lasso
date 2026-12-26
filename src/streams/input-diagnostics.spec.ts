import { EventEmitter } from 'node:events';
import { streamFixture } from '../../test/support/fixtures';
import { InputDiagnostics, diagnosticId, inputRows } from './input-diagnostics';

describe('reserve FFprobe', () => {
  const stream = streamFixture(),
    input = stream.inputs[0],
    id = diagnosticId(stream.number, input);
  const events = { eventPipe: new EventEmitter() };
  const inspectUri = jest.fn(),
    recordProbes = jest.fn(),
    inputOccupied = jest.fn();
  const service = { inputOccupied, recordProbes, findRunningStream: jest.fn() };
  let checks: InputDiagnostics;
  beforeEach(() => {
    jest.resetAllMocks();
    checks = new InputDiagnostics(
      service as never,
      { inspectUri } as never,
      events,
    );
  });
  afterEach(() => checks.onModuleDestroy());
  it('rejects a stale command or any URI in use before starting FFprobe', () => {
    expect(() => checks.start(stream, 'stale')).toThrow();
    inputOccupied.mockReturnValue(true);
    expect(() => checks.start(stream, id)).toThrow();
    expect(inspectUri).not.toHaveBeenCalled();
  });
  it('moves the check button on source change', () => {
    for (const selected of stream.inputs) {
      service.findRunningStream.mockReturnValue({
        uri: selected.uri,
        stats: { processAlive: true, isRunning: true },
      });
      expect(
        inputRows(stream, service as never)
          .filter((i) => i.canCheck)
          .map((i) => i.uri),
      ).not.toContain(selected.uri);
    }
  });
  it('saves the tracks and uses the configured deadline', async () => {
    const data = ['video: h264', 'audio: aac'];
    inspectUri.mockResolvedValue({ isSuccess: true, data });
    await checks.start(stream, id, {
      enabled: true,
      channels: [1],
      interval: 1,
      timeout: 3,
    });
    expect(inspectUri).toHaveBeenCalledWith(
      input.uri,
      expect.any(AbortSignal),
      3,
    );
    expect(recordProbes.mock.calls[0][1].get(input.uri).data).toEqual(data);
    expect(checks.list(stream.number)[0].eligible).toBe(true);
  });
  it.each(['invalid', 'system', 'cancelled'])(
    'ignores a %s diagnostic failure',
    async (reason) => {
      inspectUri.mockResolvedValue({ reason, isSuccess: false, data: [] });
      await checks.start(stream, id);
      expect(recordProbes).not.toHaveBeenCalled();
    },
  );
  it('preempts manual probes on launch and ignores late replies', async () => {
    inspectUri.mockResolvedValue({ isSuccess: true, data: ['audio: aac'] });
    const pending = checks.start(stream, id);
    expect(() => checks.start(stream, id)).toThrow();
    events.eventPipe.emit('beforeInputLaunch', input.uri);
    await pending;
    expect(inspectUri.mock.calls[0][1].aborted).toBe(true);
    expect(recordProbes).not.toHaveBeenCalled();
  });
});
