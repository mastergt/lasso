import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { loggerStub } from '../../test/support/logger';
import { SchedulerService } from '../scheduler/scheduler.service';
import { AnalyserService } from './analyser.service';
import { FfprobeEngineService } from './ffprobe.engine.service';
import { MediaPolicy } from './media-policy';
import { ProbeQueue } from './probe-queue';
import { ProcessService } from './process.engine.service';
import { FfprobeResult } from './stream.interface';
import { StreamsService } from './streams.service';

const exec = execFile as unknown as jest.Mock;
const audio = '{"streams":[{"codec_type":"audio","codec_name":"aac"}]}';
const ok = { isSuccess: true, data: ['audio: aac'] };
function environment() {
  const memory = memoryDatabase({
    streams: [streamFixture()],
    profiles: [profileFixture()],
  });
  const events = { eventPipe: new EventEmitter() };
  const logger = loggerStub();
  const service = new StreamsService(logger, memory.db, events);
  const analyser = new AnalyserService(logger, service, events);
  const scheduler = new SchedulerService(
    logger,
    service,
    memory.db,
    analyser,
    events,
  );
  return { memory, service, analyser, scheduler, events, logger };
}

describe('media monitoring', () => {
  it.each([
    [null, audio, undefined],
    [null, '{"streams":[]}', 'no-media'],
    [
      null,
      '{"streams":[{"codec_type":"subtitle","codec_name":"ass"}]}',
      'no-media',
    ],
    [
      null,
      '{"streams":[{"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}}]}',
      'no-media',
    ],
    [null, 'not JSON', 'invalid'],
    [{ code: 1 }, audio, 'unavailable'],
    [{ code: 'ENOENT' }, '', 'system'],
    [{ killed: true, signal: 'SIGKILL' }, audio, 'timeout'],
  ])(
    'evaluates FFprobe exit %j and stdout %s',
    async (error, stdout, reason) => {
      exec.mockImplementationOnce((_command, args, options, done) => {
        expect(args).toContain('json');
        expect(options).toMatchObject({
          shell: false,
          timeout: 5000,
          killSignal: 'SIGKILL',
        });
        done(error, stdout, 'Stream #0: Video');
      });
      const probe = new FfprobeEngineService(
        loggerStub(),
        streamFixture().inputs[0].uri,
      );
      const result = await new Promise<FfprobeResult>((resolve) =>
        probe.events.once('finish', resolve),
      );
      expect(result).toEqual(
        reason ? { isSuccess: false, data: [], reason } : ok,
      );
    },
  );

  it('handles ps errors without allowing a duplicate launch', async () => {
    exec.mockImplementationOnce((_cmd, _args, _options, done) =>
      done(new Error('ENOENT')),
    );
    await expect(
      new ProcessService().collect(
        'udp://example.invalid',
        new AbortController().signal,
      ),
    ).rejects.toThrow('проверить процессы');
  });

  it('keeps an aborted probe slot until the child actually closes', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 777 });
    const controller = new AbortController();
    exec.mockImplementationOnce((_cmd, _args, options, done) => {
      options.signal.addEventListener('abort', () => done(new Error('abort')));
      return child;
    });
    const probe = new FfprobeEngineService(
      loggerStub(),
      streamFixture().inputs[0].uri,
      new MediaPolicy(),
      controller.signal,
    );
    const finish = jest.fn();
    probe.events.on('finish', finish);
    await Promise.resolve();
    controller.abort();
    expect(finish).not.toHaveBeenCalled();
    child.emit('close', 1);
    expect(finish).toHaveBeenCalledWith({
      isSuccess: false,
      data: [],
      reason: 'cancelled',
    });
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it.each(['-progress', '"-progress"', '-stats_period', '-progress=pipe:2'])(
    'reserves %s for the supervisor',
    (arg) => {
      expect(() =>
        new MediaPolicy().validateProfile({
          ...profileFixture(),
          params: [arg],
        }),
      ).toThrow();
    },
  );

  it('shares probes by URI, holds the concurrency limit and drops cancelled work', async () => {
    const pending = new Map<string, () => void>();
    let peak = 0;
    const run = jest.fn(
      (uri: string) =>
        new Promise<FfprobeResult>((resolve) => {
          pending.set(uri, () => {
            pending.delete(uri);
            resolve(ok);
          });
          peak = Math.max(peak, pending.size);
        }),
    );
    const queue = new ProbeQueue(run);
    const checks = Array.from({ length: 40 }, () => new AbortController());
    const results = checks.map((c, i) => queue.check(String(i), c.signal));
    const shared = queue.check('0', new AbortController().signal);
    expect(run).toHaveBeenCalledTimes(4);
    checks[0].abort();
    checks[22].abort();
    while (pending.size) {
      for (const complete of [...pending.values()]) complete();
      await Promise.resolve();
    }
    expect(peak).toBe(4);
    expect(run).toHaveBeenCalledTimes(39);
    expect(await shared).toEqual(ok);
    expect(
      (await Promise.all(results)).filter((r) => r.reason === 'cancelled'),
    ).toHaveLength(2);
  });

  it('keeps administrative flags independent of availability and skips disabled inputs', async () => {
    const { memory, analyser, service } = environment();
    const config = streamFixture();
    config.inputs[0].isBroken = true;
    config.inputs[1].isActive = false;
    await memory.storage.push('/streams[0]', config);
    const calls = exec.mock.calls.length;
    exec.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done(null, audio),
    );
    await analyser.checkStream(config);
    expect(exec.mock.calls.length - calls).toBe(1);
    expect(memory.saved().streams[0].inputs[0].isBroken).toBe(true);
    exec.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done(null, audio),
    );
    await analyser.checkStream(config);
    expect(memory.saved().streams[0].inputs[0]).toMatchObject({
      isActive: true,
      isBroken: false,
      streams: ok.data,
    });
    expect(memory.saved().streams[0].inputs[1].isActive).toBe(false);
    exec.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done({ code: 1 }),
    );
    await analyser.checkStream(config);
    expect(memory.saved().streams[0].inputs[0].isBroken).toBe(false);
    exec.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done({ code: 1 }),
    );
    await analyser.checkStream(config);
    await service.updateStream({
      ...config,
      name: 'New name',
      inputs: streamFixture().inputs,
    });
    expect(memory.saved().streams[0].inputs[0]).toMatchObject({
      isActive: true,
      isBroken: true,
      streams: ok.data,
      lastSuccess: expect.any(Number),
    });
    exec.mockImplementationOnce((_cmd, _args, _opts, done) =>
      done({ code: 'ENOENT' }),
    );
    await analyser.checkStream(config);
    expect(memory.saved().streams[0].inputs[0].isBroken).toBe(true);
  });

  it('waits the configured minutes after all checks settle, including reconfiguration and failures', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const { service, analyser, scheduler, events, logger } = environment();
    jest
      .spyOn(service, 'findAllStreams')
      .mockResolvedValue([streamFixture(), streamFixture(2)]);
    let finish: () => void;
    const check = jest
      .spyOn(analyser, 'checkStream')
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error('failed'))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
    const set = (interval: number) =>
      events.eventPipe.emit('inputCheckFfprobe', { enabled: true, interval });
    set(90);
    await jest.advanceTimersByTimeAsync(90 * 60000 - 1);
    expect(check).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    set(1);
    await jest.advanceTimersByTimeAsync(120000);
    expect(check).toHaveBeenCalledTimes(2);
    finish();
    await jest.advanceTimersByTimeAsync(59999);
    expect(logger.error).toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(4);
    scheduler.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
