import {
  Controller,
  Get,
  Injectable,
  Logger,
  Param,
  Query,
} from '@nestjs/common';
import { spawn, ChildProcessByStdio } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { createSocket, Socket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ConfigService } from '../config/config.service';
import { View } from '../auth/access';
import { normalizeStreamNumber } from './stream-number';
import { QualityHistory, Point, Incident } from './quality-history';

type Engine = ChildProcessByStdio<Writable, Readable, null>;
export type Report = {
  id: number;
  bps: number;
  cc: number;
  tei: number;
  pes: number;
  psi: number;
  syncBytes: number;
  scrambled: number;
  pcrErrors: number;
  pat: boolean;
  pmt: boolean;
  sdt: boolean;
  pcr: boolean;
  limited: boolean;
  missing: number[];
  pids: unknown[];
};
export type ChannelQuality = {
  source: string;
  current?: Report;
  state?: string;
  measuredAt?: number;
};
type Session = {
  until: number;
  clean?: number;
  totals: number[];
  timeline: Point[];
  formats?: Map<number, string>;
  switched?: boolean;
  input?: (quality: ChannelQuality) => void;
  number: number;
  source: string;
  socket?: Socket;
  reset: boolean;
  dropped: number;
  total: number;
  points: Point[];
  events: Incident[];
  latest?: Report;
  lastError?: number;
};

type Track = {
  pid: number;
  type: string;
  codec: string;
  language?: string;
  bps: number;
  format?: Record<string, string | number>;
};
export function trackInfo(report: Report, previous?: Map<number, string>) {
  const formats = new Map<number, string>();
  const changes: string[] = [];
  let video = 0,
    audio = 0;
  for (const p of report.pids as Track[]) {
    if (p.type !== 'video' && p.type !== 'audio') continue;
    if (p.type === 'video') video += p.bps;
    else audio += p.bps;
    const f = p.format;
    const signature = JSON.stringify([
      p.type,
      p.codec,
      p.language,
      f?.width,
      f?.height,
      f?.scan,
      f?.aspect,
      f?.depth,
      f?.chroma,
      f?.profile,
      f?.level,
      f?.sampleRate,
      f?.channels,
    ]);
    formats.set(p.pid, signature);
    if (previous && !previous.has(p.pid))
      changes.push(`Новая дорожка PID ${p.pid}`);
    else if (previous && previous.get(p.pid) !== signature)
      changes.push(`Изменение параметров PID ${p.pid}`);
  }
  if (previous)
    for (const pid of previous.keys())
      if (!formats.has(pid)) changes.push(`Исчезла дорожка PID ${pid}`);
  return { video, audio, formats, note: changes.slice(0, 5).join('; ') };
}

export function assess(r: Report, dropped: number) {
  const errors =
    r.cc + r.tei + r.pes + r.psi + r.pcrErrors + Number(r.syncBytes > 0);
  const state = dropped
    ? 'Пропуск диагностики'
    : !r.bps
      ? 'Нет данных'
      : r.limited
        ? 'Превышен лимит PID'
        : r.scrambled
          ? 'Скремблирование'
          : r.pcrErrors && errors === r.pcrErrors
            ? 'Интервал PCR > 100 мс'
            : errors
              ? 'Ошибки MPEG-TS'
              : !r.pat || !r.pmt
                ? 'Нет PAT/PMT'
                : r.missing.length
                  ? 'Нет данных дорожки'
                  : !r.pcr
                    ? 'Нет PCR'
                    : 'Норма';
  return { errors, state };
}

@Injectable()
export class MediaMonitor {
  private recent = new Map<
    number,
    { key: string; timeline: Point[]; events: Incident[]; at: number }
  >();
  private warmup = 5000;
  private log = new Logger(MediaMonitor.name);
  private sessions = new Map<number, Session>();
  private sequence = 0;
  private child?: Engine;
  private timer?: NodeJS.Timeout;
  private retryAt = 0;
  private backoff = 1000;
  private ack = 0;
  private enabled = false;
  // Allow a short burst from multiple channels sharing one socket.
  private get blocked() {
    return (this.child?.stdin.writableLength ?? 0) >= 2 * 1024 * 1024;
  }
  constructor(
    private config: ConfigService,
    private history: QualityHistory,
  ) {}
  onModuleInit() {
    if (this.config.get('mediaEnabled') !== 'true') return;
    this.enabled = true;
    const seconds = Number(this.config.get('mediaWarmupSeconds') || 5);
    if (Number.isInteger(seconds) && seconds >= 0 && seconds <= 120)
      this.warmup = seconds * 1000;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }
  private failed(child?: Engine) {
    if (child !== this.child || !this.enabled) return;
    this.child = undefined;
    child?.kill('SIGKILL');
    this.log.warn('lasso-media недоступен. Повторный запуск запланирован');
    this.retryAt = Date.now() + this.backoff;
    this.backoff = Math.min(30000, this.backoff * 2);
    for (const s of this.sessions.values()) {
      s.latest = undefined;
      s.reset = true;
      this.sample(s, {
        state: 'Анализатор недоступен',
        bps: 0,
        errors: 0,
        dropped: s.dropped,
        at: Date.now(),
      });
      s.dropped = 0;
    }
  }
  private launch() {
    const child = spawn(
      resolve('media-engine/target/release/lasso-media'),
      [],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {},
      },
    );
    this.child = child;
    this.ack = Date.now();
    const fail = () => this.failed(child);
    child.on('error', fail).once('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    let tail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      if (child !== this.child) return;
      try {
        const lines = (tail + text).split('\n');
        tail = lines.pop();
        if (tail.length > 65536) throw Error();
        for (const line of lines) {
          const r: Report = JSON.parse(line);
          if (r.id === 0) {
            this.ack = Date.now();
            this.backoff = 1000;
            continue;
          }
          const s = this.sessions.get(r.id);
          if (!s || s.reset) continue;
          if (
            !Array.isArray(r.pids) ||
            !Array.isArray(r.missing) ||
            !Number.isFinite(r.bps)
          )
            throw Error();
          s.latest = r;
          this.sample(s, {
            ...assess(r, s.dropped),
            at: Date.now(),
            bps: r.bps,
            dropped: s.dropped,
          });
          s.dropped = 0;
        }
      } catch {
        fail();
      }
    });
  }
  private sample(s: Session, point: Point) {
    // Keep the raw, session-local series for the reserve scheduler.
    s.points.push(point);
    while (s.points.length > 300 || s.points[0].at < point.at - 300000)
      s.points.shift();
    if (!s.input) {
      const r = s.latest;
      const last = s.timeline.at(-1);
      const display = { ...point };
      if (r && !point.dropped && !r.limited) {
        if (point.state === 'Норма') s.until = 0;
        else if (point.at < s.until) display.state = 'Инициализация';
        display.counts = [
          r.cc,
          r.tei,
          r.pes,
          r.pcrErrors,
          r.psi,
          Number(r.syncBytes > 0),
        ];
        display.counts.forEach((v, i) => (s.totals[i] += v));
        const info = trackInfo(r, s.formats);
        if (r.pmt) {
          display.video = info.video;
          display.audio = info.audio;
          if (info.note && point.at >= s.until) display.note = info.note;
          s.formats = info.formats;
        }
      } else s.formats = undefined;
      if (s.switched) {
        display.note = 'Смена входа';
        s.switched = false;
      }
      if (point.errors) s.lastError = point.at;
      if (display.state !== 'Норма') s.clean = undefined;
      else if (!s.clean || !last || point.at - last.at > 2500)
        s.clean = point.at;
      const event = last?.state !== display.state;
      if (event) s.events.unshift({ at: point.at, state: display.state });
      if (display.note) s.events.unshift({ at: point.at, state: display.note });
      s.events.length = Math.min(50, s.events.length);
      s.timeline.push(display);
      while (s.timeline.length > 310 || s.timeline[0].at <= point.at - 300000)
        s.timeline.shift();
      return this.history.record(s.number, display, event);
    }
    try {
      s.input(this.latest(s));
    } catch {
      this.log.warn('Не удалось обработать замер входа');
    }
  }
  private tick() {
    try {
      if (!this.child && Date.now() >= this.retryAt) this.launch();
      if (!this.child) return;
      if (Date.now() - this.ack > 5000) return this.failed(this.child);
      if (!this.blocked) {
        for (const [id, s] of this.sessions) {
          if (s.reset) {
            this.send(id, 0xffffffff);
            s.reset = false;
          }
        }
        this.send(0, 0);
      }
    } catch {
      this.failed(this.child);
    }
  }
  // Only monitoring is lossy. Never pause FFmpeg or wait for drain here.
  private send(id: number, size: number, data?: Buffer) {
    const child = this.child;
    if (!child) return;
    try {
      const frame = Buffer.allocUnsafe(8 + (data?.length || 0));
      frame.writeUInt32BE(id);
      frame.writeUInt32BE(size, 4);
      data?.copy(frame, 8);
      child.stdin.write(frame);
    } catch {
      this.failed(child);
    }
  }
  open(
    number: number,
    udp?: string,
    input?: (quality: ChannelQuality) => void,
    uri?: string,
  ) {
    if (!this.enabled || this.sessions.size >= 256) return;
    const id = ++this.sequence;
    const s: Session = {
      until: Date.now() + this.warmup,
      totals: [0, 0, 0, 0, 0, 0],
      timeline: [],
      input,
      number,
      source: udp ? 'UDP multicast' : 'HTTP MPEG-TS',
      reset: true,
      dropped: 0,
      total: 0,
      points: [],
      events: [],
    };
    const write = (data: Buffer) => {
      if (!this.sessions.has(id)) return;
      if (
        !this.child ||
        this.blocked ||
        data.length > 1048576 ||
        (input && this.child.stdin.writableLength >= 512 * 1024)
      ) {
        s.dropped += data.length;
        s.total += data.length;
        s.reset = true;
        return;
      }
      if (s.reset) {
        this.send(id, 0xffffffff);
        s.reset = false;
      }
      this.send(id, data.length, data);
    };
    const close = () => {
      if (!this.sessions.delete(id)) return;
      if (s.socket) {
        try {
          s.socket.close();
        } catch {
          /* Already closed */
        }
      }
      this.send(id, 0);
    };
    try {
      if (udp !== undefined) {
        if (this.config.get('mediaMulticast') !== 'true') return;
        const url = new URL(udp);
        const group = url.hostname,
          first = Number(group.split('.')[0]);
        if (
          url.protocol !== 'udp:' ||
          !isIPv4(group) ||
          first < 224 ||
          first > 239 ||
          !Number(url.port)
        )
          return;
        const socket = (s.socket = createSocket({
          type: 'udp4',
          reuseAddr: true,
        }));
        socket.on('error', close).on('message', write);
        this.sessions.set(id, s);
        socket.bind(Number(url.port), group, () => {
          try {
            socket.addMembership(
              group,
              url.searchParams.get('localaddr') || undefined,
            );
          } catch {
            close();
          }
        });
      } else this.sessions.set(id, s);
      if (this.child && !this.blocked) {
        this.send(id, 0xffffffff);
        s.reset = false;
      }
      if (!input) {
        const key = uri ? createHash('sha256').update(uri).digest('hex') : '';
        const old = this.recent.get(number);
        if (old && Date.now() - (old.timeline.at(-1)?.at ?? old.at) < 300000) {
          s.timeline = old.timeline;
          s.events = old.events;
          s.switched = !!key && !!old.key && old.key !== key;
        }
        this.recent.delete(number);
        this.recent.set(number, {
          key,
          timeline: s.timeline,
          events: s.events,
          at: Date.now(),
        });
        if (this.recent.size > 256)
          this.recent.delete(this.recent.keys().next().value);
      }
      return { write, close, connected: () => this.sessions.has(id) };
    } catch {
      close();
    }
  }
  private latest(s?: Session): ChannelQuality {
    const point = s?.points.at(-1);
    const fresh = !!s?.latest && Date.now() - point.at < 3500;
    return {
      source: s?.source,
      current: fresh ? s.latest : undefined,
      state: fresh ? (s.input ? point : s.timeline.at(-1))?.state : undefined,
      measuredAt: point?.at,
    };
  }
  overview() {
    const channels = new Map<number, ChannelQuality>();
    for (const session of this.sessions.values())
      if (!session.input) channels.set(session.number, this.latest(session));
    return {
      enabled: this.enabled,
      online: !!this.child && Date.now() - this.ack < 3500,
      channels,
    };
  }
  snapshot(number: number) {
    const s = Array.from(this.sessions.values()).find(
      (v) => !v.input && v.number === number,
    );
    return {
      enabled: this.enabled,
      online: !!this.child && Date.now() - this.ack < 3500,
      ...this.latest(s),
      points: s?.points,
      timeline: s?.timeline,
      totals: s?.totals,
      cleanSince: s?.clean,
      events: s?.events,
      lastError: s?.lastError,
      dropped: s?.total,
      database: this.history.status,
      lost: this.history.lost,
    };
  }
  onModuleDestroy() {
    clearInterval(this.timer);
    this.enabled = false;
    this.child?.kill('SIGKILL');
    this.child = undefined;
    for (const s of this.sessions.values()) s.socket?.close();
    this.sessions.clear();
  }
}

@Controller('streams')
export class QualityController {
  constructor(
    private monitor: MediaMonitor,
    private history: QualityHistory,
  ) {}
  @View()
  @Get(':number/quality')
  async quality(
    @Param('number') value: string,
    @Query('period') period?: string,
  ) {
    const number = normalizeStreamNumber(value);
    if (period === '10' || period === '60')
      return (
        (await this.history.read(number, Number(period))) ?? {
          unavailable: true,
        }
      );
    const snapshot = this.monitor.snapshot(number);
    return { ...snapshot, points: snapshot.timeline, timeline: undefined };
  }
}
