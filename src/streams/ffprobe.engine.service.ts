import { execFile } from 'child_process';
import { FfprobeResult } from './stream.interface';
import { LoggerService } from '../logger/logger.service';
import { EventEmitter } from 'stream';
import { MediaPolicy } from './media-policy';

function failed(reason: FfprobeResult['reason']): FfprobeResult {
  return { isSuccess: false, data: [], reason };
}

function parseProbe(stdout: string): FfprobeResult {
  try {
    const streams = JSON.parse(stdout)?.streams;
    if (!Array.isArray(streams)) return failed('invalid');
    const data: string[] = [];
    for (const stream of streams) {
      if (
        !['audio', 'video'].includes(stream?.codec_type) ||
        stream.disposition?.attached_pic
      )
        continue;
      if (
        typeof stream.codec_name !== 'string' ||
        !/^[a-z0-9_]+$/i.test(stream.codec_name) ||
        stream.codec_name === 'unknown'
      )
        continue;
      data.push(`${stream.codec_type}: ${stream.codec_name}`);
    }
    return data.length ? { isSuccess: true, data } : failed('no-media');
  } catch {
    return failed('invalid');
  }
}

export class FfprobeEngineService {
  public readonly events = new EventEmitter();

  constructor(
    private readonly logger: LoggerService,
    public readonly uri: string,
    private readonly mediaPolicy: MediaPolicy = new MediaPolicy(),
    private readonly signal?: AbortSignal,
    private readonly timeout = 5,
  ) {
    // Дать вызывающему коду установить finish-listener до синхронной ошибки.
    queueMicrotask(() => this.start());
  }

  public start(): void {
    if (this.signal?.aborted) {
      this.events.emit('finish', failed('cancelled'));
      return;
    }
    try {
      // При abort execFile может вызвать callback до закрытия процесса.
      // Слот очереди освобождаем только после close.
      let waitForClose = false;
      let pending: FfprobeResult;
      const child = execFile(
        'ffprobe',
        this.mediaPolicy.probeArguments(this.uri),
        {
          signal: this.signal,
          shell: false,
          timeout: this.timeout * 1000,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
        },
        (error, stdout) => {
          let result: FfprobeResult;
          if (this.signal?.aborted) result = failed('cancelled');
          else if (!error) result = parseProbe(stdout);
          else if (error.killed || error.signal === 'SIGKILL')
            result = failed('timeout');
          else
            result = failed(
              typeof error.code === 'number' ? 'unavailable' : 'system',
            );
          if (result.reason && result.reason !== 'cancelled')
            this.logger.warn(
              `FFprobe: ${result.reason}`,
              '[FfprobeEngineService]',
            );
          if (waitForClose) pending = result;
          else this.events.emit('finish', result);
        },
      );
      if (child?.pid) {
        waitForClose = true;
        child.once('close', () => {
          waitForClose = false;
          if (pending) this.events.emit('finish', pending);
        });
      }
    } catch {
      this.events.emit('finish', failed('system'));
    }
  }
}
