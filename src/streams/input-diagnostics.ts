import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIPv4 } from 'node:net';
import { View } from '../auth/access';
import { EventsService } from '../events/events.service';
import { AnalyserService } from './analyser.service';
import { ChannelQuality, MediaMonitor } from './media-monitor';
import { Stream, StreamInput } from './stream.interface';
import { normalizeStreamNumber } from './stream-number';
import { StreamsService } from './streams.service';

// A stale browser tab must never start a connection to a replacement source.
const key = randomBytes(32);
export function diagnosticId(number: number, input: StreamInput) {
  return createHmac('sha256', key)
    .update(JSON.stringify([number, input.priority, input.uri]))
    .digest('hex');
}

const duration = 30000;
const retention = 300000;
type Result = {
  id: string;
  started: number;
  finished?: number;
  message: string;
  mode: string;
  measuredAt?: number;
  bps?: number;
  state?: string;
  tracks: string[];
  errors: {
    cc: number;
    tei: number;
    pes: number;
    psi: number;
    pcr: number;
    syncBytes: number;
  };
  samples: number;
  incomplete: boolean;
};
type Job = {
  expiry?: NodeJS.Timeout;
  number: number;
  uri: string;
  result: Result;
  finish: (message: string) => void;
};

function mode(url: URL) {
  if (url.protocol === 'udp:') {
    const first = Number(url.hostname.split('.')[0]);
    if (
      isIPv4(url.hostname) &&
      first >= 224 &&
      first <= 239 &&
      Number(url.port)
    )
      return 'UDP multicast';
  } else if (['http:', 'https:'].includes(url.protocol)) {
    return /\.m3u8?$/i.test(url.pathname) ? 'HLS · FFprobe' : 'HTTP MPEG-TS';
  }
  throw new BadRequestException(
    'Поддерживаются HTTP(S) MPEG-TS, HLS и UDP multicast',
  );
}

@Injectable()
export class InputDiagnostics {
  private jobs = new Map<string, Job>();
  private closing = false;
  constructor(
    private media: MediaMonitor,
    private analyser: AnalyserService,
    private events: EventsService,
  ) {
    events.eventPipe.on('streamDeleted', this.remove);
    events.eventPipe.on('configurationReplaced', this.clear);
    events.eventPipe.on('updateStream', this.changed);
  }
  private remove = (number: number) => {
    for (const [id, job] of this.jobs)
      if (job.number === number) this.discard(id);
  };
  private clear = () => {
    for (const id of this.jobs.keys()) this.discard(id);
  };
  private changed = (stream: Stream) => {
    for (const [id, job] of this.jobs)
      if (
        job.number === stream.number &&
        !stream.inputs?.some(
          (i) => i.isActive && diagnosticId(stream.number, i) === id,
        )
      )
        this.discard(id);
  };
  private discard(id: string) {
    const job = this.jobs.get(id);
    job?.finish('Отменено');
    clearTimeout(job?.expiry);
    this.jobs.delete(id);
  }
  onModuleDestroy() {
    this.closing = true;
    this.events.eventPipe.off('streamDeleted', this.remove);
    this.events.eventPipe.off('configurationReplaced', this.clear);
    this.events.eventPipe.off('updateStream', this.changed);
    this.clear();
  }
  list(number: number) {
    return Array.from(this.jobs.values())
      .filter((job) => job.number === number)
      .map((job) => job.result);
  }
  stop(number: number, id: string) {
    const job = this.jobs.get(id);
    if (!job || job.number !== number)
      throw new NotFoundException('Проверка не найдена');
    job.finish('Остановлено вручную');
  }
  start(stream: Stream, id: string) {
    if (this.closing) throw new ServiceUnavailableException();
    const number = stream.number;
    const input = stream.inputs?.find(
      (i) => i.isActive && diagnosticId(number, i) === id,
    );
    if (!input)
      throw new ConflictException(
        'Источник выключен или изменился. Обновите страницу.',
      );
    const active = Array.from(this.jobs.values()).filter(
      (job) => !job.result.finished,
    );
    if (active.some((job) => job.uri === input.uri))
      throw new ConflictException('Этот адрес уже проверяется');
    if (active.length >= 2)
      throw new ConflictException('Уже выполняются две проверки');
    const url = new URL(input.uri);
    const result: Result = {
      id,
      mode: mode(url),
      started: Date.now(),
      message: 'Подключение…',
      samples: 0,
      tracks: [],
      incomplete: false,
      errors: { cc: 0, tei: 0, pes: 0, psi: 0, pcr: 0, syncBytes: 0 },
    };
    const controller = new AbortController();
    let tap: ReturnType<MediaMonitor['open']>;
    const finish = (message: string) => {
      if (result.finished) return;
      result.finished = Date.now();
      result.message = message;
      clearInterval(timer);
      controller.abort();
      tap?.close();
      job.expiry = setTimeout(() => this.jobs.delete(id), retention).unref();
    };
    if (result.mode !== 'HLS · FFprobe') {
      if (!this.media.overview().online)
        throw new ServiceUnavailableException('Анализатор MPEG-TS недоступен');
      tap = this.media.open(
        number,
        url.protocol === 'udp:' ? input.uri : undefined,
        (q) => this.measure(result, q),
      );
      if (!tap)
        throw new ServiceUnavailableException(
          'Проверка недоступна. Для multicast требуется mediaMulticast=true.',
        );
    }
    this.discard(id);
    const job: Job = { number, uri: input.uri, result, finish };
    this.jobs.set(id, job);
    const timer = setInterval(() => {
      if (tap && !tap.connected())
        return finish('Не удалось подключиться к группе');
      if (tap && !this.media.overview().online)
        return finish('Анализатор недоступен');
      if (Date.now() - result.started >= duration)
        finish(result.samples ? 'Проверка завершена' : 'Нет замеров за 30 с');
    }, 500);
    timer.unref();
    if (!tap) {
      void this.analyser
        .inspectUri(input.uri, controller.signal)
        .then((probe) => {
          if (result.finished) return;
          result.tracks = probe.data;
          finish(
            probe.isSuccess
              ? 'Дорожки обнаружены'
              : 'FFprobe не подтвердил доступность',
          );
        })
        .catch(() => finish('Ошибка FFprobe'));
    } else if (url.protocol !== 'udp:') {
      this.receive(url, tap, controller.signal, finish);
    }
  }
  private receive(
    url: URL,
    tap: ReturnType<MediaMonitor['open']>,
    signal: AbortSignal,
    finish: (message: string) => void,
  ) {
    const failed = () => finish('Ошибка HTTP-подключения');
    try {
      const get = url.protocol === 'https:' ? httpsGet : httpGet;
      const request = get(url, { signal, agent: false }, (response) => {
        response.on('error', failed);
        if (response.statusCode !== 200)
          return finish(`Ответ HTTP ${response.statusCode}`);
        if (/mpegurl/i.test(response.headers['content-type'] || ''))
          return finish('Получен плейлист. Для HLS используйте адрес .m3u8');
        let bytes = 0;
        response.on('data', (data: Buffer) => {
          bytes += data.length;
          if (bytes > 64 * 1024 * 1024) return finish('Достигнут лимит 64 МиБ');
          tap.write(data);
        });
        response.on('end', () => finish('Источник закрыл соединение'));
      });
      request.on('error', failed);
      request.setTimeout(8000, () => finish('Нет ответа HTTP за 8 с'));
    } catch {
      failed();
    }
  }
  private measure(result: Result, q: ChannelQuality) {
    const r = q.current;
    if (result.finished) return;
    if (!r) {
      result.incomplete = true;
      result.message = 'Анализатор недоступен';
      return;
    }
    result.samples++;
    result.measuredAt = q.measuredAt;
    result.message = 'Проверка…';
    result.bps = r.bps;
    result.state = q.state;
    if (q.state === 'Пропуск диагностики' || r.limited)
      result.incomplete = true;
    const e = result.errors;
    e.cc += r.cc;
    e.pes += r.pes;
    e.tei += r.tei;
    e.psi += r.psi;
    e.pcr += r.pcrErrors;
    e.syncBytes += r.syncBytes;
    result.tracks = r.pids.flatMap((p) => {
      const track = p as { type: string; pid: number; codec: string };
      return ['video', 'audio'].includes(track?.type)
        ? [`${track.pid}: ${track.codec}`]
        : [];
    });
  }
}

@Controller('streams/:number/input-quality')
export class InputDiagnosticsController {
  constructor(
    private streams: StreamsService,
    private checks: InputDiagnostics,
  ) {}
  @View()
  @Get()
  list(@Param('number') value: string) {
    return this.checks.list(normalizeStreamNumber(value));
  }
  // Global guard restricts commands to administrators and validates CSRF.
  @Post()
  async command(
    @Param('number') value: string,
    @Body('id') id: string,
    @Body('action') action: string,
  ) {
    const number = normalizeStreamNumber(value);
    if (typeof id !== 'string' || !id || !['start', 'stop'].includes(action))
      throw new BadRequestException('Некорректная команда');
    if (action === 'stop') this.checks.stop(number, id);
    else {
      const stream = await this.streams.findStream(number);
      if (!stream) throw new NotFoundException('Канал не найден');
      this.checks.start(stream, id);
    }
    return this.checks.list(number);
  }
}
