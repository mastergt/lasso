import { forwardRef, Inject, Injectable, Optional } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { Stream, StreamStat, FfprobeResult } from './stream.interface';
import * as moment from 'moment';
import { StreamsService } from './streams.service';
import { FfprobeEngineService } from './ffprobe.engine.service';
import { EventsService } from '../events/events.service';
import { MediaPolicy } from './media-policy';
import { ProbeQueue } from './probe-queue';

/**
 * Задача сервиса - анализировать работу процессов ffmpeg:
 * - вычислять качество входного потока (по соотношению количества рестартов в единицу времени)
 * - вычислять циклические рестарты (много рестартов в малый объем времени). Возможно, останавливать такой поток.
 * - позже - принимать решение о смене источника.
 * - еще позже - возможно, анализатор ffprobe для определения состояния резервных потоков.
 * Пока анализатор лишь замедляет скорость рестартов.
 */

@Injectable()
export class AnalyserService {
  private readonly prefix = '[AnalyserService]';
  private readonly streamStats: StreamStat[] = [];
  private readonly checks = new Map<AbortController, number>();
  private readonly probes = new ProbeQueue((uri, signal) =>
    this.checkUri(uri, signal),
  );
  private closing = false;
  private readonly diagnosticUris = new Map<string, () => void>();
  reserveDiagnostic(uri: string, cancel: () => void) {
    if (this.probes.has(uri) || this.diagnosticUris.has(uri)) return false;
    this.diagnosticUris.set(uri, cancel);
    return true;
  }
  releaseDiagnostic(uri: string) {
    this.diagnosticUris.delete(uri);
  }
  get metrics() {
    const since = Math.floor(Date.now() / 1000) - 60;
    const restartsLastMinute = this.streamStats.reduce(
      (total, stat) =>
        total + stat.timestamps.filter((ts) => ts > since).length,
      0,
    );
    return { probes: this.probes.metrics, restartsLastMinute };
  }
  constructor(
    private readonly logger: LoggerService,
    @Inject(forwardRef(() => StreamsService))
    private readonly service: StreamsService,
    private readonly eventService: EventsService,
    @Optional() private readonly mediaPolicy: MediaPolicy = new MediaPolicy(),
  ) {
    this.eventService.eventPipe.on('restart', this.onRestart);
    this.eventService.eventPipe.on('streamDeleted', this.deleted);
    this.eventService.eventPipe.on('configurationReplaced', this.reset);
  }
  private readonly reset = () => {
    for (const check of this.checks.keys()) check.abort();
    this.streamStats.length = 0;
  };
  private readonly deleted = (number: number) => {
    for (const [check, id] of this.checks) if (id === number) check.abort();
    const index = this.streamStats.findIndex((stat) => stat.number === number);
    if (index >= 0) this.streamStats.splice(index, 1);
  };
  onModuleDestroy() {
    this.closing = true;
    this.eventService.eventPipe.off('restart', this.onRestart);
    this.eventService.eventPipe.off('streamDeleted', this.deleted);
    this.eventService.eventPipe.off('configurationReplaced', this.reset);
    for (const check of this.checks.keys()) check.abort();
  }
  private readonly onRestart = (data: { stream: number }) => {
    this.logger.debug(
      `restart stream detected`,
      this.prefix,
      '[eventListener]',
    );
    this.logger.trace(data, this.prefix, '[AnalyserService]');
    let streamStat = this.streamStats.find((st) => st.number == data.stream);
    if (!streamStat) {
      this.logger.debug(
        `stats for stream ${data.stream} not found. Create one`,
        this.prefix,
        '[eventListener]',
      );
      streamStat = { number: data.stream, timestamps: [moment().unix()] };
      this.streamStats.push(streamStat);
    } else {
      this.logger.debug(
        `stats for stream ${data.stream} found.`,
        this.prefix,
        '[eventListener]',
      );
      streamStat.timestamps.push(moment().unix());
      if (streamStat.timestamps.length > 1000) {
        this.logger.warn(
          `too many restart count on stream ${streamStat.number}!`,
          this.prefix,
          '[eventListener]',
        );
        streamStat.timestamps.shift();
      }
      if (streamStat.timestamps[0] < moment().subtract(1, 'days').unix()) {
        this.logger.debug(
          `remove record older then 1 day ${streamStat.number}.`,
          this.prefix,
          '[eventListener]',
        );
        streamStat.timestamps.shift();
      }
      // анализатор циклических рестартов.
      const isCycleRestart = this.cycleRestartDetector(
        streamStat.timestamps,
        streamStat.number,
      );
      if (isCycleRestart)
        this.eventService.eventPipe.emit('cycleRestart', {
          stream: streamStat.number,
        });
      this.logger.trace(streamStat, this.prefix, '[eventListener]');
    }
  };
  private cycleRestartDetector(
    timestamps: Array<number>,
    stream: number,
  ): boolean {
    const now = moment().unix();
    const tenSecsAgo = moment().subtract(10, 'second').unix();
    this.logger.debug(`NOW: ${now}`, this.prefix, '[cycleRestartDetector]');
    this.logger.debug(
      `ten secs ago ${tenSecsAgo}`,
      this.prefix,
      '[cycleRestartDetector]',
    );
    let restartsTenSecs = 0;

    timestamps.forEach((el) => {
      if (el > tenSecsAgo) restartsTenSecs++;
    });
    // При задержках 1, 2, 4, 8... за десять секунд помещаются три повтора.
    if (restartsTenSecs >= 3) {
      this.logger.warn(
        `CYCLE restart count detected on stream ${stream}`,
        this.prefix,
        '[cycleRestartDetector]',
      );
      return true;
    } else return false;
  }
  private async checkUri(
    uri: string,
    signal: AbortSignal,
  ): Promise<FfprobeResult> {
    return new Promise((resolve) => {
      const obj = new FfprobeEngineService(
        this.logger,
        uri,
        this.mediaPolicy,
        signal,
      );
      obj.events.once('finish', resolve);
    });
  }
  inspectUri(uri: string, signal: AbortSignal) {
    return this.probes.check(uri, signal);
  }
  public async checkStream(stream: Stream) {
    if (this.closing) return;
    const check = new AbortController();
    this.checks.set(check, Number(stream.number));
    try {
      const results = new Map<string, FfprobeResult>();
      for (const input of stream.inputs) {
        if (!input.isActive || results.has(input.uri)) continue;
        const online = this.service.findRunningStream(stream.number);
        if (online?.stats.processAlive && input.uri === online.uri) continue;
        this.diagnosticUris.get(input.uri)?.();
        const result = await this.probes.check(input.uri, check.signal);
        if (check.signal.aborted) return;
        if (['system', 'cancelled', 'invalid'].includes(result.reason))
          continue;
        results.set(input.uri, result);
      }
      if (results.size)
        await this.service.recordProbes(stream.number, results, check.signal);
    } finally {
      this.checks.delete(check);
    }
  }
}
