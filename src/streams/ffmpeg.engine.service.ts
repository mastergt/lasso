import { BadRequestException } from '@nestjs/common';
import { ChildProcess, spawn } from 'child_process';
import { ProgressReader, ErrorWindow, FrameWindow } from './progress';
import { EventEmitter } from 'events';
import { LoggerService } from '../logger/logger.service';
import { redact, SafeLogBuffer } from '../logger/redact';
import { Profile } from '../profiles/profiles.interface';
import { MediaPolicy } from './media-policy';
import { ProcessService } from './process.engine.service';
import type { HttpStreamer } from './http-streamer';
import type { MediaMonitor } from './media-monitor';
import { livePath } from './http-settings';
import { FfmpegStats, Stream, StreamOptions } from './stream.interface';

const RETRIES = [1000, 2000, 4000, 8000, 16000, 32000];
const STABLE_MS = 60000;
const PROGRESS_TIMEOUT = 30000;

export class FfmpegEngineService {
  readonly diagnostics = new ErrorWindow();
  readonly frames = new FrameWindow();
  readonly logPipe = new EventEmitter();
  readonly lastlog: string[] = [];
  readonly stats: FfmpegStats = {
    number: this.params.number,
    state: 'stopped',
    desiredRunning: false,
    isRunning: false,
    processAlive: false,
    status: 'Остановлен',
    currentUri: '',
    inputNumber: 0,
    restartCount: 0,
    frame: 0,
    errorCount: 0,
    isAlerted: false,
  };
  private readonly prefix = `[FFmpeg:${this.params.number}]`;
  private child?: ChildProcess;
  private check?: AbortController;
  private timer?: NodeJS.Timeout;
  private stopping?: Promise<boolean>;
  private generation = 0;
  private failures = 0;
  private runningSince?: number;
  private disposed = false;
  private config: Stream;

  constructor(
    private readonly logger: LoggerService,
    public readonly params: Stream,
    private profile: Profile,
    private readonly eventPipe: EventEmitter,
    public readonly streamOptions: StreamOptions,
    private readonly mediaPolicy: MediaPolicy = new MediaPolicy(),
    private readonly outputs = new Set<string>(),
    private readonly http?: HttpStreamer,
    private readonly monitor?: MediaMonitor,
  ) {
    this.logPipe.on('log', (log) => {
      if (this.lastlog.length >= 100) this.lastlog.shift();
      const safe = redact(log);
      this.lastlog.push(typeof safe === 'string' ? safe : JSON.stringify(safe));
    });
    void this.start();
  }

  get number() {
    return this.stats.number;
  }
  get uri() {
    return this.stats.currentUri;
  }
  private launched?: Stream;
  get outputUri() {
    return this.launched?.output;
  }
  get httpOutputPath() {
    return this.launched?.httpEnabled ? livePath(this.launched) : undefined;
  }
  get inputNumber() {
    return this.stats.inputNumber;
  }
  private launchToken = Symbol();
  get session() {
    return this.launchToken;
  }
  get stableFor() {
    return this.stats.isRunning && this.runningSince
      ? Date.now() - this.runningSince
      : 0;
  }

  private fallbackUri?: string;
  // Keep the last working input for one retry until the trial is stable.
  async tryInput(uri: string) {
    if (
      !this.stats.isRunning ||
      !this.stats.processAlive ||
      !this.stats.desiredRunning ||
      this.disposed ||
      this.stopping ||
      !this.child ||
      uri === this.uri ||
      !this.config.inputs.some((i) => i.uri === uri && i.isActive)
    )
      return false;
    this.mediaPolicy.arguments(
      this.profile,
      uri,
      this.config.output,
      this.config.httpEnabled,
    );
    if (this.httpOutputPath)
      this.http?.checkPath(this.number, this.httpOutputPath);
    this.cancel();
    this.fallbackUri = this.uri;
    const id = this.generation;
    if (!(await this.terminate()) || !this.active(id)) return false;
    await this.launch(id, uri);
    return this.active(id) && this.uri === uri && !!this.stats.processAlive;
  }

  // Настройки команды фиксируются до ручного рестарта. Доступность URI меняется независимо.
  private snapshot(stream: Stream, profile: Profile) {
    this.config = structuredClone(stream);
    this.profile = structuredClone(profile);
  }

  private state(state: FfmpegStats['state'], status: string) {
    Object.assign(this.stats, {
      state,
      status,
      isRunning: state === 'running',
    });
  }

  private cancel() {
    this.fallbackUri = undefined;
    this.generation++;
    clearTimeout(this.timer);
    this.check?.abort();
    this.check = undefined;
  }

  private active(id: number) {
    return (
      !this.disposed && this.stats.desiredRunning && id === this.generation
    );
  }

  onCycle() {
    if (!this.stats.desiredRunning || !this.uri) return;
    if (this.hasBackup()) this.markBroken();
  }

  private hasBackup() {
    return this.config.inputs.some(
      (i) => i.isActive && i.uri !== this.uri && !this.broken(i.uri),
    );
  }

  private broken(uri: string) {
    return (
      this.params.inputs.find((i) => i.uri === uri) ??
      this.config.inputs.find((i) => i.uri === uri)
    )?.isBroken;
  }

  private markBroken() {
    for (const input of [...this.config.inputs, ...this.params.inputs]) {
      if (input.uri === this.uri) input.isBroken = true;
    }
    this.eventPipe.emit('brokenStreamInput', {
      number: this.number,
      uri: this.uri,
    });
  }

  async start() {
    if (
      this.disposed ||
      (this.stats.desiredRunning && this.stats.state !== 'error')
    )
      return;
    await this.restart();
  }

  async restart(stream = this.params, profile = this.profile) {
    if (this.disposed) return;
    this.cancel();
    const id = this.generation;
    this.stats.desiredRunning = true;
    this.failures = this.stats.restartCount = 0;
    this.snapshot(stream, profile);
    // Параллельные команды ждут одного close. Продолжает только последняя.
    if (this.child || this.stopping) {
      if (!(await this.terminate()) || !this.active(id)) return;
    }
    await this.launch(id);
  }

  async stop(): Promise<boolean> {
    this.http?.remove(this.number);
    this.stats.desiredRunning = false;
    this.cancel();
    return this.terminate();
  }

  async dispose(): Promise<boolean> {
    this.disposed = true;
    this.logPipe.emit('dispose');
    this.logPipe.removeAllListeners();
    return this.stop();
  }

  private terminate(): Promise<boolean> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) {
      this.state('stopped', 'Остановлен');
      return Promise.resolve(true);
    }
    this.state('stopping', 'Останавливается');
    this.stopping = new Promise<boolean>((resolve) => {
      let timeout: NodeJS.Timeout;
      const closed = () => {
        clearTimeout(timeout);
        resolve(true);
      };
      child.once('close', closed);
      const send = (signal: NodeJS.Signals) => {
        try {
          if (!child.kill(signal))
            this.logger.warn(`Не отправлен ${signal}`, this.prefix);
        } catch (error) {
          this.logger.error(error, this.prefix);
        }
      };
      timeout = setTimeout(() => {
        timeout = setTimeout(() => {
          child.off('close', closed);
          // До реального close сохраняем владение процессом и запрещаем второй запуск.
          this.state('error', 'Не подтверждена остановка FFmpeg');
          this.logger.error(this.stats.status, this.prefix);
          resolve(false);
        }, 1000);
        send('SIGKILL');
      }, 3000);
      send('SIGTERM');
    }).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async launch(id: number, trial?: string) {
    if (!this.active(id) || this.child) return;
    this.state('starting', 'Запускается...');
    this.stats.currentUri = '';
    this.stats.inputNumber = 0;
    try {
      const input = this.config.inputs
        .filter(
          (i) => i.isActive && (trial ? i.uri === trial : !this.broken(i.uri)),
        )
        .sort((a, b) => a.priority - b.priority)[0];
      if (!input) {
        this.state('waiting', 'Нет источника');
        this.timer = setTimeout(() => void this.launch(id), 60000);
        return;
      }
      const command = this.mediaPolicy.command(this.profile.command);
      const args = this.mediaPolicy.arguments(
        this.profile,
        input.uri,
        this.config.output,
        this.config.httpEnabled,
      );
      if (!this.config.httpEnabled) this.http?.remove(this.number);
      this.check = new AbortController();
      const busy =
        this.config.output &&
        (await new ProcessService().collect(
          this.config.output,
          this.check.signal,
        ));
      if (!this.active(id)) return;
      this.check = undefined;
      const output = this.config.output || `http-stream:${this.number}`;
      if (busy || this.outputs.has(output)) {
        this.state('error', 'Выход уже занят FFmpeg');
        return;
      }
      if (this.config.httpEnabled)
        this.http?.checkPath(this.number, livePath(this.config));
      try {
        this.eventPipe.emit('beforeInputLaunch', input.uri);
      } catch {
        // Ошибка отмены фоновой диагностики не должна мешать запуску FFmpeg.
      }
      const child = spawn(command, args, {
        shell: false,
        stdio: this.config.httpEnabled
          ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']
          : ['ignore', 'pipe', 'pipe', 'pipe'],
      });
      this.outputs.add(output);
      this.launchToken = Symbol();
      this.launched = this.config;
      this.child = child;
      this.runningSince = undefined;
      Object.assign(this.stats, {
        currentUri: input.uri,
        inputNumber: input.priority,
        pid: child.pid,
        processAlive: Boolean(child.pid),
        lastStartTime: Math.floor(Date.now() / 1000),
        frame: 0,
        outTimeUs: 0,
        metrics: undefined,
        lastProgressTime: undefined,
      });
      this.frames.reset();
      this.observe(child, id, output);
    } catch (error) {
      if (!this.active(id)) return;
      this.logger.error(error, this.prefix);
      this.failure('Ошибка проверки выхода или запуска FFmpeg');
      if (error instanceof BadRequestException) {
        this.state('error', 'Ошибка конфигурации FFmpeg');
      } else {
        this.retry(id);
      }
    }
  }

  private retry(id: number) {
    if (!this.active(id)) return;
    if (this.failures >= RETRIES.length) {
      this.state(
        'error',
        'Лимит перезапусков исчерпан. Требуется ручной рестарт',
      );
      return;
    }
    const delay = RETRIES[this.failures++];
    this.state('waiting', `Повторный запуск через ${delay / 1000} с`);
    this.timer = setTimeout(() => {
      if (!this.active(id)) return;
      this.stats.restartCount++;
      this.eventPipe.emit('restart', { stream: this.number, uri: this.uri });
      const fallback = this.fallbackUri;
      this.fallbackUri = undefined;
      void this.launch(
        id,
        this.params.inputs.some((i) => i.isActive && i.uri === fallback)
          ? fallback
          : undefined,
      );
    }, delay);
  }

  private failure(message: string) {
    this.stats.errorCount++;
    this.stats.isAlerted = true;
    this.stats.lastError = message;
    this.logPipe.emit('log', message);
  }

  private async stalled(child: ChildProcess, id: number) {
    if (!this.active(id) || this.child !== child) return;
    const next = ++this.generation;
    this.failure(
      this.stats.isRunning
        ? 'Вещание зависло: 30 с без прогресса'
        : 'Нет прогресса за 30 с после запуска',
    );
    // Без резерва сохраняем ограниченные повторы даже при отключённом FFprobe.
    if (this.hasBackup()) this.markBroken();
    if (this.active(next) && (await this.terminate()) && this.active(next))
      this.retry(next);
  }

  private observe(child: ChildProcess, id: number, output: string) {
    const log = (line: string) => this.logPipe.emit('log', line);
    const stdout = new SafeLogBuffer(log);
    const stderr = new SafeLogBuffer((line) => {
      this.diagnostics.add(line);
      log(line);
    });
    let counter = 0;
    const current = () =>
      this.child === child && this.active(id) && !this.stopping;
    const out = (data: Buffer) => {
      if (current()) stdout.write(data);
    };
    const err = (data: Buffer) => {
      if (current()) stderr.write(data);
    };
    const arm = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.stalled(child, id).catch((error) =>
          this.logger.error(error, this.prefix),
        );
      }, PROGRESS_TIMEOUT);
    };
    const progress = new ProgressReader((frame, time, metrics) => {
      if (!current() || !this.stats.processAlive) return;
      this.stats.metrics = metrics;
      this.frames.record(metrics);
      if (frame <= this.stats.frame && time <= this.stats.outTimeUs) return;
      this.stats.frame = Math.max(frame, this.stats.frame);
      this.stats.outTimeUs = Math.max(time, this.stats.outTimeUs);
      this.stats.lastProgressTime = Math.floor(Date.now() / 1000);
      this.stats.errorCount = 0;
      this.stats.isAlerted = false;
      delete this.stats.lastError;
      if (this.stats.state === 'starting') {
        this.runningSince = Date.now();
        this.state('running', 'Работает');
      }
      if (Date.now() - this.runningSince >= STABLE_MS) {
        this.failures = 0;
        this.fallbackUri = undefined;
      }
      arm();
      if (
        this.streamOptions.isFfmpegLogParse &&
        ++counter >= this.streamOptions.ffmpegLogParseInterval
      ) {
        counter = 0;
        log(`frame=${this.stats.frame} out_time_us=${this.stats.outTimeUs}`);
      }
    });
    const readProgress = (data: Buffer) => progress.write(data);
    const pipe = child.stdio?.[3];
    const media = this.config.httpEnabled ? child.stdio?.[4] : undefined;
    const channel =
      media &&
      this.http?.open(this.number, this.config.name, this.httpOutputPath);
    const tap = this.monitor?.open(
      this.number,
      media ? undefined : output,
      undefined,
      this.uri,
    );
    const readMedia = (data: Buffer) => {
      if (!current()) return;
      channel?.write(data);
      tap?.write(data);
    };
    const mediaError = () => {
      if (current()) this.logger.warn('Ошибка канала MPEG-TS', this.prefix);
    };
    media?.on('data', readMedia);
    media?.on('error', mediaError);
    const pipeError = () => {
      if (current())
        this.logger.warn('Ошибка канала прогресса FFmpeg', this.prefix);
    };
    pipe?.on('data', readProgress);
    pipe?.on('error', pipeError);
    arm();
    child.stdout?.on('data', out);
    child.stderr?.on('data', err);
    const onError = (error: Error) => {
      if (current()) this.logger.error(error, this.prefix);
    };
    child.on('error', onError);
    const exited = () => {
      if (this.child === child) {
        this.stats.processAlive = false;
        this.stats.isRunning = false;
      }
    };
    child.once('exit', exited);
    child.once('close', (code) => {
      this.outputs.delete(output);
      child.off('exit', exited);
      pipe?.off('data', readProgress);
      media?.off('data', readMedia);
      media?.off('error', mediaError);
      tap?.close();
      channel?.reset();
      pipe?.off('error', pipeError);
      child.off('error', onError);
      child.stdout?.off('data', out);
      child.stderr?.off('data', err);
      if (this.child !== child) return;
      const recover = current();
      exited();
      this.child = undefined;
      this.launched = undefined;
      clearTimeout(this.timer);
      delete this.stats.pid;
      this.stats.lastStopTime = Math.floor(Date.now() / 1000);
      this.state('stopped', 'Остановлен');
      stdout.flush();
      stderr.flush();
      this.logPipe.emit('close', true);
      if (!recover || !this.active(id)) return;
      this.failure(
        child.pid
          ? 'Неожиданное завершение FFmpeg'
          : 'Не удалось запустить FFmpeg',
      );
      if (!child.pid) {
        this.state(
          'error',
          'Не удалось запустить FFmpeg. Проверьте исполняемый файл',
        );
        return;
      }
      if (code === 8 && this.hasBackup()) this.markBroken();
      this.retry(id);
    });
  }
}
