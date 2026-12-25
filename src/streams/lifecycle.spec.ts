import { execFile, spawn } from 'child_process';
import { EventEmitter } from 'events';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { loggerStub } from '../../test/support/logger';
import { FfmpegEngineService } from './ffmpeg.engine.service';
import { ProcessService } from './process.engine.service';
import { StreamsService } from './streams.service';
import { AnalyserService } from './analyser.service';

function fakeChild(pid: number) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdio: [null, null, null, new EventEmitter()],
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: jest.fn<boolean, [string]>(() => {
      queueMicrotask(() => child.emit('close', 0));
      return true;
    }),
  });
  return child;
}

describe('FFmpeg lifecycle', () => {
  let children: ReturnType<typeof fakeChild>[];
  let eventPipe: EventEmitter;
  const tick = (ms = 0) => jest.advanceTimersByTimeAsync(ms);
  const engine = (stream = streamFixture()) =>
    new FfmpegEngineService(loggerStub(), stream, profileFixture(), eventPipe, {
      isFfmpegLogParse: false,
      ffmpegLogParseInterval: 100,
    });
  const service = () => {
    const memory = memoryDatabase({
      streams: [streamFixture()],
      profiles: [profileFixture()],
    });
    const streams = new StreamsService(loggerStub(), memory.db, { eventPipe });
    return { memory, streams };
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    children = [];
    eventPipe = new EventEmitter();
    jest.spyOn(ProcessService.prototype, 'collect').mockResolvedValue('');
    (spawn as jest.Mock).mockImplementation(() => {
      const child = fakeChild(children.length + 100);
      children.push(child);
      return child;
    });
  });

  afterEach(() => {
    (spawn as jest.Mock).mockReset();
  });

  it('trials a recovered input without changing saved priorities and respects concurrent stop', async () => {
    const config = streamFixture();
    config.inputs[1].isBroken = true;
    const stream = engine(config);
    await tick();
    children[0].stdio[3].emit('data', 'frame=1\nprogress=continue\n');
    const session = stream.session;
    expect(await stream.tryInput(config.inputs[1].uri)).toBe(true);
    expect(stream.session).not.toBe(session);
    expect(stream.uri).toBe(config.inputs[1].uri);
    expect(config.inputs[1].priority).toBe(2);
    children[1].stdio[3].emit('data', 'frame=1\nprogress=continue\n');
    const switching = stream.tryInput(config.inputs[0].uri);
    await stream.stop();
    expect(await switching).toBe(false);
    expect(children).toHaveLength(2);
  });
  it('falls back to the working input when a recovered primary exits before progress', async () => {
    const config = streamFixture();
    config.inputs[0].isBroken = true;
    const stream = engine(config);
    await tick();
    children[0].stdio[3].emit('data', 'frame=1\nprogress=continue\n');
    config.inputs[0].isBroken = false;
    expect(await stream.tryInput(config.inputs[0].uri)).toBe(true);
    children[1].emit('close', 1);
    await tick(1000);
    expect(stream.uri).toBe(config.inputs[1].uri);
    await stream.stop();
  });
  it('cancels a pending output check and ignores its late success', async () => {
    let finish: (value: string) => void;
    const collect = jest.mocked(ProcessService.prototype.collect);
    collect.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const stream = engine();
    await stream.stop();
    expect(collect.mock.calls[0][1].aborted).toBe(true);
    finish('');
    await tick(60000);
    expect(children).toHaveLength(0);
    expect(stream.stats.state).toBe('stopped');
  });

  it('coalesces overlapping starts and restarts and ignores late events', async () => {
    const stream = engine();
    await Promise.all([stream.start(), stream.start()]);
    expect(children).toHaveLength(1);
    const old = children[0];
    old.kill.mockReturnValue(true);
    const restarts = [stream.restart(), stream.restart()];
    expect(old.kill).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(1);
    old.emit('close', 8);
    await Promise.all(restarts);
    old.stderr.emit('data', 'late');
    old.emit('close', 1);
    expect(stream.stats).toMatchObject({
      state: 'starting',
      pid: 101,
      desiredRunning: true,
    });
    expect(children).toHaveLength(2);
    children[1].stderr.emit('data', 'ready\n');
    expect(stream.stats.state).toBe('starting');
    children[1].stdio[3].emit('data', 'frame=1\nprogress=continue\n');
    expect(stream.stats.state).toBe('running');
    await stream.dispose();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stop overrides an unfinished restart', async () => {
    const stream = engine();
    await tick();
    await Promise.all([stream.restart(), stream.stop(), stream.stop()]);
    await tick(90000);
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(1);
    expect(stream.stats.desiredRunning).toBe(false);
  });

  it('ignores stderr, incomplete records, zero and repeated progress; detects a stall', async () => {
    const stream = engine();
    await tick();
    const child = children[0];
    expect(jest.mocked(spawn).mock.calls.at(-1)[1]).toEqual(
      expect.arrayContaining(['-progress', 'pipe:3']),
    );
    const progress = child.stdio[3];
    child.stderr.emit('data', 'frame=99\nprogress=continue\n');
    progress.emit('data', 'frame=0\nout_time=N/A\nprogress=continue\nfra');
    expect(stream.stats).toMatchObject({
      processAlive: true,
      isRunning: false,
    });
    await tick(20000);
    progress.emit('data', 'me=12\r\nprogr');
    expect(stream.stats.isRunning).toBe(false);
    progress.emit('data', 'ess=continue\r\n');
    expect(stream.stats).toMatchObject({ isRunning: true, frame: 12 });
    await tick(29999);
    progress.emit(
      'data',
      'frame=12\nprogress=continue\nframe=9\nprogress=continue\n',
    );
    child.stderr.emit('data', 'frame=999');
    expect(child.kill).not.toHaveBeenCalled();
    await tick(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(stream.stats).toMatchObject({
      isAlerted: true,
      isRunning: false,
      errorCount: 1,
    });
    await tick(1000);
    expect(stream.stats.errorCount).toBe(1);
    children[1].stdio[3].emit(
      'data',
      'out_time=00:00:00.123456\nprogress=continue\n',
    );
    expect(stream.stats).toMatchObject({
      outTimeUs: 123456,
      isAlerted: false,
      errorCount: 0,
      isRunning: true,
    });
    expect(stream.stats.lastError).toBeUndefined();
    await tick(25000);
    children[1].stdio[3].emit(
      'data',
      'out_time_us=200000\nprogress=continue\n',
    );
    await tick(10000);
    expect(stream.stats.isRunning).toBe(true);
    await stream.dispose();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not confirm startup with stderr and reclaims the output on spawn failure', async () => {
    const stream = engine();
    await tick();
    children[0].stderr.emit('data', 'Error opening input\n');
    await tick(30000);
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
    await tick(1000);
    children[1].emit('error', new Error('stream error'));
    children[1].emit('close', -2);
    await tick(2000);
    expect(children).toHaveLength(3);
    expect(stream.stats.isRunning).toBe(false);
    await stream.dispose();
  });

  it('handles a missing executable without treating the input as broken', async () => {
    const config = streamFixture();
    const missing = Object.assign(new EventEmitter(), { pid: undefined });
    (spawn as jest.Mock).mockReturnValueOnce(missing);
    const stream = engine(config);
    await tick();
    missing.emit('error', new Error('ENOENT'));
    missing.emit('close', -2);
    expect(stream.stats).toMatchObject({
      state: 'error',
      processAlive: false,
      isRunning: false,
    });
    expect(config.inputs[0].isBroken).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
    await stream.restart();
    expect(children).toHaveLength(1);
    await stream.dispose();
  });

  it('retries a stalled sole input and cancels the watchdog on stop', async () => {
    const config = streamFixture();
    config.inputs[1].isActive = false;
    const stream = engine(config);
    await tick(31000);
    expect(children).toHaveLength(2);
    expect(stream.inputNumber).toBe(1);
    children[1].stdio[3].emit('data', 'out_time_us=1000\nprogress=continue\n');
    await stream.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects concurrent ownership of the same output even if both ps checks see it free', async () => {
    const { memory, streams } = service();
    await memory.storage.push('/streams[]', {
      ...streamFixture(2),
      output: streamFixture().output,
    });
    await Promise.all([
      streams.startStreamButton(1),
      streams.startStreamButton(2),
    ]);
    expect(children).toHaveLength(1);
    expect(streams.findRunningStream(2).stats.state).toBe('error');
    await streams.stopStream(1);
    await streams.restartRunningStream(2);
    expect(children).toHaveLength(2);
    await streams.onModuleDestroy();
  });

  it('escalates to SIGKILL after three seconds even before the first stderr', async () => {
    const stream = engine();
    await tick();
    const child = children[0];
    child.kill.mockReturnValueOnce(true);
    const stopped = stream.stop();
    await tick(2999);
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    await tick(1);
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    await expect(stopped).resolves.toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('fails closed on signal errors without losing the live handle', async () => {
    const stream = engine();
    await tick();
    children[0].kill.mockImplementation(() => {
      throw new Error('EPERM');
    });
    const stopped = stream.stop();
    await tick(4000);
    await expect(stopped).resolves.toBe(false);
    expect(stream.stats).toMatchObject({ state: 'error', pid: 100 });
    const restart = stream.restart();
    await tick(4000);
    await restart;
    expect(children).toHaveLength(1);
    children[0].emit('close', 0);
    await tick(60000);
    expect(children).toHaveLength(1);
    await stream.dispose();
  });

  it('cancels source waiting without launching a process', async () => {
    const config = streamFixture();
    config.inputs.forEach((i) => {
      i.isBroken = true;
    });
    const stream = engine(config);
    expect(stream.stats.state).toBe('waiting');
    await stream.stop();
    config.inputs[0].isBroken = false;
    await tick(120000);
    expect(children).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('times out a silent startup and tries the next source once', async () => {
    const stream = engine();
    await tick(31000);
    expect(children).toHaveLength(2);
    expect(stream.inputNumber).toBe(2);
    children[1].emit('close', 1);
    await stream.dispose();
    await tick(90000);
    expect(children).toHaveLength(2);
    expect(eventPipe.listenerCount('cycleRestart')).toBe(0);
  });

  it('bounds exponential retries and allows an explicit restart', async () => {
    const stream = engine();
    await tick();
    for (let i = 0; i < 6; i++) {
      children[i].emit('close', 1);
      await tick(1000 * 2 ** i - 1);
      expect(children).toHaveLength(i + 1);
      await tick(1);
    }
    children[6].emit('close', 1);
    await tick(120000);
    expect(children).toHaveLength(7);
    expect(stream.stats.state).toBe('error');
    await stream.restart();
    expect(children).toHaveLength(8);
    await stream.dispose();
  });

  it('serializes creation and deletion of a starting stream', async () => {
    const { streams } = service();
    await Promise.all([
      streams.startStreamButton(1),
      streams.startStreamButton(1),
    ]);
    const active = streams.findRunningStream(1);
    expect(children).toHaveLength(1);
    expect(active.stats.isRunning).toBe(false);
    await streams.deteleStream(1);
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
    expect(active.logPipe.eventNames()).toEqual([]);
    expect(streams.findRunningStream(1)).toBeUndefined();
    await streams.onModuleDestroy();
    expect(eventPipe.listenerCount('cycleRestart')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps stop authoritative across a delayed probe and repeated start/stop requests', async () => {
    const { streams, memory } = service();
    await streams.startStreamButton(1);
    children[0].emit('close', 1);
    await Promise.all([streams.stopStream(1), streams.stopStream(1)]);
    await streams.recordProbes(
      1,
      new Map([[streamFixture().inputs[0].uri, { isSuccess: true, data: [] }]]),
      new AbortController().signal,
    );
    await tick(61000);
    expect(memory.saved().streams[0].isActive).toBe(false);
    expect(children).toHaveLength(1);
    await Promise.all([
      streams.startStreamButton(1),
      streams.stopStream(1),
      streams.startStreamButton(1),
    ]);
    expect(await streams.findAllOnlineStreams()).toHaveLength(1);
    expect(memory.saved().streams[0].isActive).toBe(true);
    await streams.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('switches to a backup on a burst of short-lived launches', async () => {
    const { streams } = service();
    const analyser = new AnalyserService(loggerStub(), streams, { eventPipe });
    await streams.startStreamButton(1);
    for (let i = 0; i < 3; i++) {
      children[i].emit('close', 1);
      await tick(1000 * 2 ** i);
    }
    expect(streams.findRunningStream(1).inputNumber).toBe(2);
    analyser.onModuleDestroy();
    await streams.onModuleDestroy();
  });

  it('rejects invalid replacement arguments before interrupting the running process', async () => {
    const { streams, memory } = service();
    await streams.startStreamButton(1);
    await memory.storage.push('/profiles[0]/params', ['-version']);
    await expect(streams.restartRunningStream(1)).rejects.toThrow();
    expect(children[0].kill).not.toHaveBeenCalled();
    await streams.onModuleDestroy();
  });

  it('uses saved profile and output only after manual restart; shutdown preserves autostart', async () => {
    const { streams, memory } = service();
    await streams.startStreamButton(1);
    const output = 'udp://239.1.1.1:1234';
    await streams.updateStream({ ...streamFixture(), output });
    await memory.storage.push('/profiles[0]/params', [
      '-re',
      ...profileFixture().params,
    ]);
    children[0].emit('close', 1);
    await tick(1000);
    expect(jest.mocked(spawn).mock.calls.at(-1)[1]).toContain(
      streamFixture().output,
    );
    await streams.restartRunningStream(1);
    expect(jest.mocked(spawn).mock.calls.at(-1)[1]).toEqual(
      expect.arrayContaining(['-re', output]),
    );
    await streams.onModuleDestroy();
    expect(memory.saved().streams[0].isActive).toBe(true);
    expect(eventPipe.eventNames()).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('aborts in-flight FFprobe work on removal without writing stale results', async () => {
    const { streams, memory } = service();
    const analyser = new AnalyserService(loggerStub(), streams, { eventPipe });
    const probe = execFile as unknown as jest.Mock;
    probe.mockImplementationOnce((_cmd, _args, options, callback) => {
      options.signal.addEventListener('abort', () =>
        callback(new Error('abort')),
      );
    });
    const pending = analyser.checkStream(streamFixture());
    await tick();
    await streams.deteleStream(1);
    await pending;
    expect(probe.mock.calls.at(-1)[2].signal.aborted).toBe(true);
    expect(memory.saved().streams).toEqual([]);
    analyser.onModuleDestroy();
    await streams.onModuleDestroy();
    expect(eventPipe.eventNames()).toEqual([]);
  });
});
