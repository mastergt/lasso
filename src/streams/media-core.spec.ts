import { EventEmitter } from 'node:events';
import { ConfigService } from '../config/config.service';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { MediaPolicy } from './media-policy';
import { CoreEngine, MediaCore } from './media-core';

describe('independent FFmpeg supervisor', () => {
  const config = (path: string, http = 'rust') =>
    ({
      get: (k: string) => (k === 'coreSocket' ? path : http),
    }) as unknown as ConfigService;
  const stream = streamFixture();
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
