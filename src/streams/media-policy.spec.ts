import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { spawn, execFile } from 'child_process';
import { MediaPolicy, parseProfileParams } from './media-policy';
import { ConfigService } from '../config/config.service';
import { FfmpegEngineService } from './ffmpeg.engine.service';
import { FfprobeEngineService } from './ffprobe.engine.service';
import { ProcessService } from './process.engine.service';
import { ProfilesService } from '../profiles/profiles.service';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { loggerStub } from '../../test/support/logger';
import { memoryDatabase } from '../../test/support/database';

describe('Media command security', () => {
  const policy = new MediaPolicy();

  it('keeps ampersands and semicolons in URLs as a single data argument', () => {
    const uri = 'https://example.invalid/live;part?token=x&other=y';
    const args = policy.arguments(
      profileFixture(),
      uri,
      streamFixture().output,
    );
    expect(args[args.indexOf('-i') + 1]).toBe(uri);
    expect(args.filter((arg) => arg === uri)).toHaveLength(1);
  });

  it.each([
    'file:///etc/passwd',
    'concat:http://host|file:/secret',
    'pipe:0',
    '-version',
    'http://host/\ncommand',
  ])('rejects unsafe URI %s', (uri) => expect(() => policy.uri(uri)).toThrow());

  it.each(['sh', '/bin/sh', 'ffmpeg;id', 'ffmpeg -version'])(
    'rejects a non-allowlisted executable %s',
    (command) => expect(() => policy.command(command)).toThrow(),
  );

  it('allows only explicitly configured executable paths', () => {
    const configured = new MediaPolicy({
      get: () => 'ffmpeg,/opt/ffmpeg/bin/ffmpeg',
    } as unknown as ConfigService);
    expect(configured.command('/opt/ffmpeg/bin/ffmpeg')).toBe(
      '/opt/ffmpeg/bin/ffmpeg',
    );
    expect(() => configured.command('/bin/sh')).toThrow();
  });

  it.each(['|', '&&', ';', '>', '$(id)', '`id`', '-protocol_whitelist=ALL'])(
    'rejects shell syntax or protocol overrides %s',
    (param) => {
      expect(() =>
        policy.validateProfile({ ...profileFixture(), params: [param] }),
      ).toThrow();
    },
  );

  it('parses quoted arguments and round-trips profiles without evaluating shell syntax', () => {
    expect(
      parseProfileParams('-metadata "title=Test title" -vf \'scale=1280:720\''),
    ).toEqual(['-metadata', 'title=Test title', '-vf', 'scale=1280:720']);
    expect(() => parseProfileParams('"unterminated')).toThrow();
    const memory = memoryDatabase({ profiles: [], streams: [] });
    const service = new ProfilesService(loggerStub(), memory.db);
    const profile = {
      ...profileFixture(),
      params: ['-headers', 'X-Test: hello\r\n', "text='quote'", '', 'a\\b'],
    };
    expect(
      service.convertProfileF2B(service.convertProfileB2F(profile)),
    ).toEqual(profile);
  });

  it('maps placeholders by name instead of their order', () => {
    const profile = {
      ...profileFixture(),
      params: ['{{output}}', '-i', '{{input}}'],
    };
    const args = policy.arguments(
      profile,
      'http://example.invalid/input',
      streamFixture().output,
    );
    expect(args[args.indexOf('-i') + 1]).toBe('http://example.invalid/input');
    expect(() =>
      policy.arguments(
        { ...profile, params: ['{{unknown}}'] },
        'http://host/live',
        streamFixture().output,
      ),
    ).toThrow();
  });

  it('starts FFmpeg without shell, uses its actual PID and kills only that ChildProcess', async () => {
    jest.useFakeTimers();
    jest.spyOn(ProcessService.prototype, 'collect').mockResolvedValue('');
    const child = Object.assign(new EventEmitter(), {
      pid: 1234,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [null, null, null, new PassThrough()],
      kill: jest.fn(() => {
        queueMicrotask(() => child.emit('close', 0));
        return true;
      }),
    });
    const spawnMock = spawn as jest.Mock;
    spawnMock.mockReturnValueOnce(child);
    const processKill = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Unexpected PID kill');
    });
    const engine = new FfmpegEngineService(
      loggerStub(),
      streamFixture(),
      profileFixture(),
      new EventEmitter(),
      { isFfmpegLogParse: false, ffmpegLogParseInterval: 100 },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(spawnMock.mock.calls[spawnMock.mock.calls.length - 1][2].shell).toBe(
      false,
    );
    expect(engine.stats.pid).toBe(1234);
    child.stderr.emit('data', Buffer.from('ready\n'));
    const stopping = engine.stop();
    jest.runAllTicks();
    await stopping;
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(processKill).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('executes FFprobe directly with separate URL arguments and handles spawn failure', async () => {
    const uri = 'http://example.invalid/live?token=x&other=y';
    const execMock = execFile as unknown as jest.Mock;
    execMock.mockImplementationOnce((_command, _args, _options, callback) => {
      queueMicrotask(() =>
        callback(
          null,
          '{"streams":[{"codec_type":"video","codec_name":"h264"}]}',
          '',
        ),
      );
      return {};
    });
    const probe = new FfprobeEngineService(loggerStub(), uri);
    const result = await new Promise<{ isSuccess: boolean }>((resolve) =>
      probe.events.once('finish', resolve),
    );
    expect(result.isSuccess).toBe(true);
    const call = execMock.mock.calls[execMock.mock.calls.length - 1];
    expect(call[0]).toBe('ffprobe');
    expect(call[1]).toContain(uri);
    expect(call[2].shell).toBe(false);
    execMock.mockImplementationOnce(() => {
      throw new Error('ENOENT');
    });
    const failed = new FfprobeEngineService(loggerStub(), uri);
    await expect(
      new Promise((resolve) => failed.events.once('finish', resolve)),
    ).resolves.toEqual({ isSuccess: false, data: [], reason: 'system' });
  });
});
