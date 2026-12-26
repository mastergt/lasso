import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Socket, createConnection } from 'node:net';
import { EventEmitter } from 'node:events';
import { dirname, isAbsolute } from 'node:path';
import { lstat } from 'node:fs/promises';
import { ConfigService } from '../config/config.service';
import { Profile } from '../profiles/profiles.interface';
import { MutationQueue } from '../db/mutation-queue';
import { redact } from '../logger/redact';
import { HttpSettings, livePath } from './http-settings';
import { MediaMonitor } from './media-monitor';
import { MediaPolicy } from './media-policy';
import { Stream, FfmpegStats, SwitchTask } from './stream.interface';
import type { RustHttp } from './rust-http';
import {
  Settings,
  validInterval,
  reserveFor,
} from '../options/options.interface';
import { utcTime } from './switch-time';
import { ErrorWindow, FrameWindow } from './progress';

export function calendarTasks(streams: Stream[]) {
  return streams.flatMap((s) =>
    (s.inputs ?? []).flatMap((i) => {
      const at = utcTime(i.scheduled?.at);
      if (!i.scheduled || i.scheduled.status || !(at > 0)) return [];
      return [
        {
          id: Number(s.number),
          uri: i.uri,
          at,
          active: !!s.isActive,
          available: !!i.isActive && !i.isBroken,
        },
      ];
    }),
  );
}

export function reservePolicy(
  stream: Stream,
  settings: Settings['settings'],
  media = false,
  multicast = false,
) {
  const refresh = settings.refreshStreams;
  const profile = reserveFor(settings.reserveQuality, stream.number);
  const quality = profile?.settings;
  const minutes = Number(refresh?.interval);
  const interval = refresh?.enabled && validInterval(minutes) ? minutes : 0;
  const selected = stream.automation;
  const active = stream.inputs.filter((i) => i.isActive);
  const preferred =
    selected?.offlineReturn &&
    !selected.paused &&
    quality &&
    profile.mode !== 'observe' &&
    active.some((i) => i.uri === selected.preferredUri)
      ? selected.preferredUri
      : undefined;
  const monitor = media && !!(stream.httpEnabled || multicast);
  if (!interval && !quality && !monitor) return;
  return {
    refresh: quality?.interval ?? interval,
    interval: preferred ? quality.interval : 0,
    preferred,
    monitor,
    multicast,
    timeout: quality?.timeout ?? 5,
    failures: quality?.failures ?? 2,
    successes: quality?.successes ?? 2,
    failover: !!(
      monitor &&
      profile?.mode === 'channel' &&
      selected?.failover &&
      !selected.paused
    ),
    target: selected?.preferredUri,
    inputs: active.map((i) => i.uri),
    scheduled: active
      .filter((i) => i.scheduled && !i.scheduled.status)
      .map((i) => Math.floor(utcTime(i.scheduled.at) / 1000))
      .filter(Number.isSafeInteger),
  };
}

type Report = RustHttp['reports'] extends Map<number, infer R> ? R : never;
export type CoreHttp = {
  families?: string[];
  dropped: number;
  settings?: HttpSettings;
  started: number;
  channels: Report[];
  retry: boolean;
};
type Row = Pick<
  FfmpegStats,
  | 'number'
  | 'pid'
  | 'currentUri'
  | 'state'
  | 'inputNumber'
  | 'frame'
  | 'outTimeUs'
  | 'metrics'
  | 'lastStartTime'
  | 'lastProgressTime'
  | 'restartCount'
  | 'errorCount'
> & {
  path?: string;
  output: string;
  name: string;
  logs: [number, string][];
  broken: string[];
};
export type Snapshot = {
  corePid?: number;
  calendar?: {
    id: number;
    uri: string;
    at: number;
    finishedAt: number;
    status: SwitchTask['status'];
  }[];
  calendarError?: boolean;
  reserve?: {
    active: number;
    checks: number;
    returns: number;
    errors: number;
    quality?: {
      outputs: number;
      degraded: number;
      switches: number;
      errors: number;
    };
  };
  streams: Row[];
  http: CoreHttp;
  recovery?: {
    enabled: boolean;
    saved: boolean;
    failed: boolean;
    restored: number;
    skipped: number;
  };
};
const labels = {
  running: 'Работает',
  starting: 'Запускается',
  waiting: 'Ожидание повтора',
  stopping: 'Останавливается',
  error: 'Ошибка FFmpeg',
  stopped: 'Остановлен',
};

@Injectable()
export class MediaCore {
  // A restored channel may already be broadcasting before NestJS attaches.
  private liveInputs = new Set<string>();
  inputOccupied(uri: string) {
    return !this.online || this.liveInputs.has(uri);
  }
  readonly path: string;
  readonly engines = new Map<number, CoreEngine>();
  web?: (s?: Snapshot) => void;
  settings?: () => Promise<Settings['settings']>;
  streams?: () => Promise<Stream[]>;
  private readonly calendarQueue = new MutationQueue();
  private calendarKey = '';
  private corePid?: number;
  private readonly media: boolean;
  private readonly multicast: boolean;
  private timer?: NodeJS.Timeout;
  private pending = false;
  private closed = false;
  private version = 0;
  online = false;
  constructor(config: ConfigService) {
    this.path = config.get('coreSocket');
    this.media = config.get('mediaEnabled') === 'true';
    this.multicast = config.get('mediaMulticast') === 'true';
    if (
      this.path &&
      (!isAbsolute(this.path) || config.get('httpEngine') !== 'rust')
    )
      throw new Error('Для coreSocket нужны абсолютный путь и httpEngine=rust');
  }
  onApplicationBootstrap() {
    if (!this.path) return;
    this.timer = setInterval(() => void this.poll(), 1000);
    this.timer.unref();
    return this.poll();
  }
  onModuleDestroy() {
    this.closed = true;
    clearInterval(this.timer);
    for (const e of this.engines.values()) e.detach();
  }
  syncCalendar() {
    return this.calendarQueue.run(async () => {
      if (!this.streams || !this.corePid || this.closed) return;
      const tasks = calendarTasks(await this.streams());
      const key = JSON.stringify([this.corePid, tasks]);
      if (key === this.calendarKey) return;
      await this.call({ op: 'calendar', tasks });
      this.calendarKey = key;
    });
  }
  private async poll() {
    if (this.pending || this.closed) return;
    this.pending = true;
    const version = this.version;
    try {
      const settings = await this.settings?.().catch(() => undefined);
      // Keep each heartbeat below the 1 MiB IPC frame limit, even on large installations.
      let policies: Record<number, ReturnType<typeof reservePolicy> | null> =
        {};
      let bytes = 0;
      if (settings)
        for (const [id, e] of this.engines) {
          const policy =
            reservePolicy(e.params, settings, this.media, this.multicast) ??
            null;
          const size = Buffer.byteLength(JSON.stringify(policy)) + 32;
          if (bytes + size > 1000000 && bytes) {
            await this.call({ op: 'status', controller: true, policies });
            policies = {};
            bytes = 0;
          }
          policies[id] = size > 1000000 ? null : policy;
          bytes += size;
        }
      const snap = await this.call<Snapshot>({
        op: 'status',
        controller: true,
        policies,
      });
      if (version !== this.version || this.closed) return;
      this.liveInputs = new Set(
        snap.streams.filter((row) => row.pid).map((row) => row.currentUri),
      );
      this.online = true;
      this.corePid = snap.corePid;
      await this.syncCalendar().catch(() => {
        snap.calendarError = true;
      });
      if (version !== this.version || this.closed) return;
      this.web?.(snap);
      for (const [id, e] of this.engines) {
        const row = snap.streams.find((r) => r.number === id);
        if (row) e.accept(row);
        else e.missing();
      }
    } catch {
      if (version !== this.version || this.closed) return;
      this.calendarKey = '';
      this.online = false;
      this.web?.();
      for (const e of this.engines.values()) e.offline();
    } finally {
      this.pending = false;
    }
  }
  async call<T>(request: { op: string; [key: string]: unknown }): Promise<T> {
    if (request.op !== 'status' && request.op !== 'calendar') this.version++;
    // Commands include private input URLs. Never send them to a public socket.
    const dir = await lstat(dirname(this.path)).catch(() => undefined);
    if (
      !dir?.isDirectory() ||
      dir.uid !== process.getuid() ||
      (dir.mode & 0o077) !== 0
    )
      throw new ServiceUnavailableException(
        'Проверьте закрытый каталог lasso-core',
      );
    return new Promise((resolve, reject) => {
      const fail = () =>
        reject(
          new ServiceUnavailableException('Нет подтверждения от lasso-core'),
        );
      if (this.closed) return fail();
      const data = JSON.stringify(request) + '\n';
      if (Buffer.byteLength(data) > 1048576)
        return reject(
          new ConflictException('Слишком большая команда lasso-core'),
        );
      const socket = createConnection(this.path);
      let text = '';
      socket.setEncoding('utf8');
      socket.setTimeout(request.op === 'status' ? 2500 : 12000, () =>
        socket.destroy(),
      );
      socket.on('error', fail).on('close', fail);
      socket.on('data', (chunk) => {
        text += chunk;
        if (text.length > 16 * 1024 * 1024) socket.destroy();
      });
      socket.once('end', () => {
        try {
          const res = JSON.parse(text);
          if (res.error)
            reject(
              new ConflictException(
                'lasso-core отклонил команду. Проверьте конфигурацию и занятость выхода.',
              ),
            );
          else resolve(res);
        } catch {
          fail();
        }
      });
      socket.write(data);
    });
  }
}

export class CoreEngine {
  readonly diagnostics = new ErrorWindow();
  readonly frames = new FrameWindow();
  readonly logPipe = new EventEmitter();
  readonly stats: FfmpegStats;
  session = Symbol();
  outputUri?: string;
  httpOutputPath?: string;
  private since = 0;
  private tap?: ReturnType<MediaMonitor['open']>;
  private socket?: Socket;
  private line = 0;
  private closing = false;
  private busy = 0;
  private readonly commands = new MutationQueue();
  private retry = 0;
  constructor(
    private core: MediaCore,
    readonly params: Stream,
    private profile: Profile,
    private policy: MediaPolicy,
    private events: EventEmitter,
    private monitor?: MediaMonitor,
  ) {
    this.stats = {
      number: params.number,
      status: 'Подключение к lasso-core',
      desiredRunning: true,
      state: 'starting',
      isRunning: false,
      inputNumber: 0,
      currentUri: '',
    };
    core.engines.set(params.number, this);
  }
  get number() {
    return this.params.number;
  }
  get uri() {
    return this.stats.currentUri;
  }
  get inputNumber() {
    return this.stats.inputNumber;
  }
  get stableFor() {
    return this.since && this.stats.isRunning ? Date.now() - this.since : 0;
  }
  private closeTap() {
    this.socket?.destroy();
    this.socket = undefined;
    this.tap?.close();
    this.tap = undefined;
  }
  private observe() {
    if (!this.monitor || this.tap || !this.stats.pid) return;
    const tap = (this.tap = this.monitor.open(
      this.number,
      this.httpOutputPath ? undefined : this.outputUri,
      this.uri,
    ));
    if (tap && this.httpOutputPath) {
      const socket = (this.socket = createConnection(this.core.path));
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        if (this.socket === socket) this.closeTap();
      });
      socket.on('data', (data) => tap.write(data));
      socket.write(
        JSON.stringify({ op: 'tap', id: this.number, pid: this.stats.pid }) +
          '\n',
      );
    }
  }
  offline() {
    this.stats.isRunning = false;
    this.stats.status = 'Нет связи с lasso-core';
    this.stats.state = 'error';
    this.since = 0;
    this.closeTap();
  }
  accept(row: Row) {
    if (this.closing) return;
    const {
      pid,
      currentUri,
      state,
      inputNumber,
      frame,
      outTimeUs,
      lastStartTime,
      lastProgressTime,
      restartCount,
      errorCount,
    } = row;
    if (pid !== this.stats.pid) {
      this.frames.reset();
      this.session = Symbol();
      this.since = 0;
      this.closeTap();
      // The core keeps its log sequence across automatic FFmpeg restarts.
      if ((row.logs.at(-1)?.[0] ?? 0) < this.line) this.line = 0;
      if (pid) this.events.emit('beforeInputLaunch', currentUri);
    }
    this.frames.record(row.metrics);
    if (restartCount > this.stats.restartCount)
      this.events.emit('restart', { stream: this.number, uri: currentUri });
    this.outputUri = row.output;
    this.httpOutputPath = row.path;
    Object.assign(this.stats, {
      pid,
      currentUri,
      state,
      inputNumber,
      frame,
      outTimeUs,
      lastStartTime,
      lastProgressTime,
      restartCount,
      errorCount,
      metrics: row.metrics,
      isRunning: state === 'running',
      processAlive: !!pid,
      status: labels[state],
      isAlerted: state === 'error' || state === 'waiting',
    });
    if (this.stats.isRunning && !this.since) this.since = Date.now();
    for (const [n, text] of row.logs)
      if (n > this.line) {
        this.diagnostics.add(text);
        this.logPipe.emit('log', redact(text));
        this.line = n;
      }
    for (const uri of row.broken) {
      const i = this.params.inputs.find((i) => i.uri === uri);
      if (i && !i.isBroken) {
        i.isBroken = true;
        this.events.emit('brokenStreamInput', { number: this.number, uri });
      }
    }
    this.observe();
  }
  private async execute(op: string, body: object) {
    if (this.closing) throw new ConflictException('Канал останавливается');
    this.busy++;
    try {
      await this.commands.run(async () => {
        if (this.closing) throw new ConflictException('Канал останавливается');
        const row = await this.core.call<Row>({ op, id: this.number, ...body });
        this.accept(row);
      });
    } finally {
      this.busy--;
    }
  }
  private async launch(op: string, stream: Stream, profile: Profile) {
    const command = this.policy.command(profile.command);
    if (command !== 'ffmpeg')
      throw new ConflictException('lasso-core поддерживает команду ffmpeg');
    const inputs = stream.inputs
      .filter((i) => i.isActive)
      .sort((a, b) => a.priority - b.priority)
      .map((i) => ({
        uri: i.uri,
        priority: i.priority,
        broken: i.isBroken,
        args: this.policy.arguments(
          profile,
          i.uri,
          stream.output,
          stream.httpEnabled,
        ),
      }));
    const next = inputs.find((i) => !i.broken);
    if (next) this.events.emit('beforeInputLaunch', next.uri);
    await this.execute(op, {
      plan: {
        command,
        id: this.number,
        name: stream.name,
        output: stream.output,
        path: stream.httpEnabled ? livePath(stream) : null,
        inputs,
      },
    });
    this.profile = profile;
  }
  missing() {
    if (!this.closing && !this.busy && Date.now() >= this.retry)
      void this.start();
  }
  async start(explicit = false) {
    if (this.closing || this.busy) return;
    this.retry = Date.now() + 5000;
    try {
      await this.launch(
        explicit ? 'start' : 'ensure',
        this.params,
        this.profile,
      );
    } catch (error) {
      this.offline();
      if (error instanceof ConflictException) this.stats.status = error.message;
      if (explicit) throw error;
    }
  }
  restart(stream = this.params, profile = this.profile) {
    return this.launch('restart', stream, profile);
  }
  async tryInput(uri: string) {
    this.events.emit('beforeInputLaunch', uri);
    await this.execute('trial', { uri, pid: this.stats.pid });
    return this.uri === uri && this.stats.processAlive;
  }
  health(values: Record<string, boolean>) {
    if (!this.closing)
      void this.core
        .call({ op: 'health', id: this.number, values })
        .catch(() => undefined);
  }
  detach() {
    this.closing = true;
    this.closeTap();
    this.core.engines.delete(this.number);
    this.logPipe.emit('dispose');
    this.logPipe.removeAllListeners();
  }
  async dispose() {
    this.closing = true;
    try {
      await this.commands.run(() =>
        this.core.call({ op: 'stop', id: this.number }),
      );
    } catch {
      this.closing = false;
      return false;
    }
    this.detach();
    return true;
  }
}
