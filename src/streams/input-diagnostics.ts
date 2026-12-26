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
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, randomBytes } from 'node:crypto';
import { View } from '../auth/access';
import { EventsService } from '../events/events.service';
import { AnalyserService } from './analyser.service';
import { OptionsService } from '../options/options.service';
import { outcomes, utcTime } from './switch-time';
import { Stream, StreamInput, LogStreamInput } from './stream.interface';
import { normalizeStreamNumber } from './stream-number';
import { StreamsService } from './streams.service';
import { ReserveQuality, reserveFor } from '../options/options.interface';

// A stale browser tab must never start a connection to a replacement source.
const key = randomBytes(32);
export function diagnosticId(number: number, input: StreamInput) {
  return createHmac('sha256', key)
    .update(JSON.stringify([number, input.priority, input.uri]))
    .digest('hex');
}

export function inputRows(stream: Stream, service: StreamsService) {
  const onlineStream = service.findRunningStream(stream.number);
  const logStreamInputs: LogStreamInput[] = stream.inputs.map((input) => ({
    ...input,
    trclass: 'secondary',
    status: 'Выключен',
    buttonDisabled: true,
  }));
  for (const el of logStreamInputs) {
    el.canCheck = el.isActive && !service.inputOccupied(el.uri);
    const checked = (n: number) =>
      new Date(n * 1000).toLocaleString('ru-RU', { timeZone: 'UTC' }) + ' UTC';
    const codecs = el.streams
      ?.filter((t) => /^(audio|video): [a-z0-9_]+$/i.test(t))
      .join(' · ');
    el.probeLabel = [
      codecs,
      el.lastTimeCheck && 'Проверка: ' + checked(el.lastTimeCheck),
      el.lastSuccess && 'Успех: ' + checked(el.lastSuccess),
    ]
      .filter(Boolean)
      .join(' · ');
    el.diagnosticId = diagnosticId(stream.number, el);
    el.preferred = el.uri === stream.automation?.preferredUri;
    if (el.scheduled) {
      const { at, status, finishedAt } = el.scheduled;
      el.canCancel = !status;
      el.taskLabel = !Number.isFinite(utcTime(at))
        ? `Старое задание (${at}) без даты. Назначьте заново.`
        : `${at} — ${status ? outcomes[status] : 'Запланировано'}${finishedAt ? ` (${finishedAt})` : ''}`;
    }
    if (!el.isActive) continue;
    if (
      el.isBroken &&
      !(onlineStream?.stats.processAlive && el.uri === onlineStream.uri)
    ) {
      el.trclass = 'danger';
      el.status =
        el.probeStreak > 0 ? 'Подтверждаем восстановление' : 'Недоступен';
      el.buttonDisabled = true;
    } else {
      el.trclass =
        el.probeStreak < 0
          ? 'warning'
          : el.lastTimeCheck
            ? 'success'
            : 'secondary';
      el.status =
        el.probeStreak < 0
          ? 'Нет ответа, ожидается подтверждение'
          : el.lastTimeCheck
            ? 'Доступен, в резерве'
            : 'Не проверен';
      el.buttonDisabled = false;
    }
    if (onlineStream?.stats.processAlive && el.uri === onlineStream.uri) {
      el.live = true;
      el.probeLabel = undefined;
      el.canCheck = false;
      el.status = onlineStream.stats.isRunning
        ? 'Рабочий, онлайн'
        : onlineStream.stats.status;
      el.trclass = onlineStream.stats.isRunning ? 'success' : 'warning';
      el.buttonDisabled = true;
    }
  }
  return logStreamInputs;
}
type Result = {
  id: string;
  automatic: boolean;
  started: number;
  finished?: number;
  message: string;
  eligible?: boolean;
  decision?: string;
  tracks: string[];
};
type Job = {
  number: number;
  uri: string;
  result: Result;
  finish: (message: string) => void;
  expiry?: NodeJS.Timeout;
};
@Injectable()
export class InputDiagnostics {
  private jobs = new Map<string, Job>();
  private closing = false;
  constructor(
    private streams: StreamsService,
    private analyser: AnalyserService,
    private events: EventsService,
  ) {
    events.eventPipe.on('streamDeleted', this.remove);
    events.eventPipe.on('configurationReplaced', this.clear);
    events.eventPipe.on('updateStream', this.changed);
    events.eventPipe.on('beforeInputLaunch', this.preempt);
  }
  private preempt = (uri: string) => {
    for (const job of this.jobs.values())
      if (job.uri === uri) job.finish('Вход выбран для вещания');
  };
  cancelAutomatic() {
    for (const job of this.jobs.values())
      if (job.result.automatic) job.finish('Проверка отменена');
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
    this.events.eventPipe.off('beforeInputLaunch', this.preempt);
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
  start(
    stream: Stream,
    id: string,
    limits?: ReserveQuality,
    manual?: ReserveQuality,
  ) {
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
    if (active.length >= 4 || this.streams.inputOccupied(input.uri))
      throw new ConflictException(
        'Вход занят вещанием или проверкой либо связь с ядром недоступна',
      );
    this.discard(id);
    const result: Result = {
      id,
      automatic: !!limits,
      started: Date.now(),
      message: 'Проверка FFprobe…',
      tracks: [],
    };
    const controller = new AbortController();
    const finish = (message: string) => {
      if (result.finished) return;
      controller.abort();
      result.finished = Date.now();
      result.message = message;
      job.expiry = setTimeout(() => this.jobs.delete(id), 300000).unref();
    };
    const job: Job = { number, uri: input.uri, result, finish };
    this.jobs.set(id, job);
    return this.analyser
      .inspectUri(
        input.uri,
        controller.signal,
        limits?.timeout ?? manual?.timeout ?? 5,
      )
      .then(async (probe) => {
        if (result.finished) return;
        if (
          ['invalid', 'system', 'cancelled'].includes(probe.reason) ||
          this.streams.inputOccupied(input.uri)
        )
          return finish('Проверка недоступна или прервана');
        const rules = limits ?? manual;
        await this.streams.recordProbes(
          number,
          new Map([[input.uri, probe]]),
          controller.signal,
          rules?.failures,
          rules?.successes,
        );
        if (result.finished) return;
        result.eligible = probe.isSuccess;
        result.tracks = probe.data;
        finish(
          probe.isSuccess
            ? 'Есть медиадорожки'
            : probe.reason === 'timeout'
              ? 'Тайм-аут'
              : 'Нет медиаданных',
        );
      })
      .catch(() => finish('Не удалось сохранить результат'));
  }
}

@Controller('streams/:number/input-quality')
export class InputDiagnosticsController {
  constructor(
    private streams: StreamsService,
    private checks: InputDiagnostics,
    private options: OptionsService,
  ) {}
  @View()
  @Get()
  async list(@Param('number') value: string, @Query('state') state: string) {
    const number = normalizeStreamNumber(value);
    if (state !== '1') return this.checks.list(number);
    const stream = await this.streams.findStream(number);
    if (!stream) throw new NotFoundException();
    return {
      results: this.checks.list(number),
      inputs: inputRows(stream, this.streams).map(
        ({
          diagnosticId,
          status,
          trclass,
          canCheck,
          probeLabel,
          live,
          buttonDisabled,
        }) => ({
          id: diagnosticId,
          status,
          trclass,
          canCheck,
          probeLabel,
          live,
          buttonDisabled,
        }),
      ),
    };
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
      const settings = reserveFor(
        (await this.options.getOptions())?.reserveQuality,
        number,
      )?.settings;
      void this.checks.start(stream, id, undefined, settings);
    }
    return this.checks.list(number);
  }
}
