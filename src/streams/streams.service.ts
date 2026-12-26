import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { FfmpegEngineService } from './ffmpeg.engine.service';
import { CoreEngine, MediaCore, Snapshot } from './media-core';
import {
  FfprobeResult,
  Stream,
  StreamOptions,
  SwitchTask,
} from './stream.interface';
import { checkbox } from '../db/configuration';
import { utcTime } from './switch-time';
import { setTimeout as delay } from 'timers/promises';
import { Profile } from '../profiles/profiles.interface';
import { EventsService } from '../events/events.service';
import { normalizeStreamNumber } from './stream-number';
import { normalizeOutput } from './output-dns';
import { MediaPolicy } from './media-policy';
import { HttpStreamer } from './http-streamer';
import { MediaMonitor } from './media-monitor';
import { livePath, validatePaths } from './http-settings';

type Engine = FfmpegEngineService | CoreEngine;

@Injectable()
export class StreamsService {
  private readonly prefix = '[StreamsService]';
  private streamOptions: StreamOptions = {
    isFfmpegLogParse: false,
    ffmpegLogParseInterval: 100,
  };
  private runningStreams: Engine[] = [];
  private readonly outputs = new Set<string>();
  private closing = false;
  private revision = 0;
  private initialized = false;
  get isReady() {
    return (
      this.initialized &&
      !this.closing &&
      (!this.core?.path || this.core.online)
    );
  }
  private readonly startup = new AbortController();
  constructor(
    private readonly logger: LoggerService,
    private readonly db: DbService,
    private readonly eventService: EventsService,
    @Optional() private readonly mediaPolicy: MediaPolicy = new MediaPolicy(),
    @Optional() private readonly http?: HttpStreamer,
    @Optional() private readonly monitor?: MediaMonitor,
    @Optional() private readonly core?: MediaCore,
  ) {
    this.db.isDbReady.once('yes', this.ready);
    if (core?.path) core.settings = () => this.db.storage.getData('/settings');
    if (core?.path) core.streams = () => this.findAllStreams();
    this.eventService.eventPipe.on('configUpd', this.configure);
    this.eventService.eventPipe.on('brokenStreamInput', this.broken);
    this.eventService.eventPipe.on('cycleRestart', this.cycle);
  }

  private readonly cycle = ({ stream }: { stream: number }) => {
    const engine = this.findRunningStream(stream);
    if (!(engine instanceof CoreEngine)) engine?.onCycle();
  };

  private readonly configure = (data: Partial<StreamOptions>) => {
    Object.assign(this.streamOptions, data);
  };

  private readonly broken = ({
    number,
    uri,
  }: {
    number: number;
    uri: string;
  }) => {
    void this.db.mutations
      .run(async () => {
        const stream = structuredClone(await this.findStream(number));
        if (this.closing || !stream) return;
        const input = stream.inputs.find((i) => i.uri === uri);
        if (input) {
          input.isBroken = true;
          delete input.probeStreak;
          await this.saveStream(stream);
        }
      })
      .catch((error) => this.logger.error(error, this.prefix));
  };

  private readonly ready = () => {
    const revision = this.revision;
    this.db.storage
      .getData('/settings')
      .then((data) => {
        if (revision !== this.revision) return;
        if (typeof data?.isFfmpegLogParse === 'boolean') {
          this.streamOptions.isFfmpegLogParse = data.isFfmpegLogParse;
          const interval = Number(data.ffmpegLogParseInterval);
          if (interval > 0)
            this.streamOptions.ffmpegLogParseInterval = interval;
        }
        if (!this.closing) return this.starter();
      })
      .catch((error) => this.logger.error(error, this.prefix));
  };

  async importConfiguration(bytes: Buffer) {
    await this.db.mutations.run(async () => {
      if (
        this.core?.path &&
        (await this.core.call<Snapshot>({ op: 'status' })).streams.length
      )
        throw new ConflictException(
          'Остановите все потоки lasso-core перед импортом',
        );
      if (this.closing || this.runningStreams.length) {
        throw new ConflictException('Остановите все потоки перед импортом');
      }
      const data = await this.db.storage.replace(bytes);
      await this.http?.reload();
      this.revision++;
      this.configure({
        isFfmpegLogParse: data.settings.isFfmpegLogParse ?? false,
        ffmpegLogParseInterval: data.settings.ffmpegLogParseInterval ?? 100,
      });
      this.eventService.eventPipe.emit('configurationReplaced', data.streams);
      this.eventService.eventPipe.emit(
        'reserveQuality',
        data.settings.reserveQuality,
      );
      this.eventService.eventPipe.emit(
        'inputCheckFfprobe',
        data.settings.refreshStreams,
      );
    });
    this.initialized = false;
    void this.starter().catch((error) => this.logger.error(error, this.prefix));
  }

  async onModuleDestroy() {
    this.closing = true;
    this.startup.abort();
    this.db.isDbReady.off('yes', this.ready);
    this.eventService.eventPipe.off('configUpd', this.configure);
    this.eventService.eventPipe.off('brokenStreamInput', this.broken);
    this.eventService.eventPipe.off('cycleRestart', this.cycle);
    await Promise.all(
      this.runningStreams.map((engine) =>
        engine instanceof CoreEngine ? engine.detach() : this.release(engine),
      ),
    );
  }
  public async findAllStreams(): Promise<Stream[]> {
    const streams: Stream[] = await this.db.storage.getData('/streams');
    return streams;
  }
  get independentCore() {
    return !!this.core?.path;
  }
  inputOccupied(uri: string) {
    return (
      !!(this.core?.path && this.core.inputOccupied(uri)) ||
      this.runningStreams.some((e) => e.stats.processAlive && e.uri === uri)
    );
  }
  httpMetrics(number: number) {
    return this.http?.metrics(number);
  }
  httpEndpoint() {
    return this.http?.endpoint();
  }
  liveHttp(number: number) {
    return this.http?.live(number);
  }
  private checkOutputs(stream: Stream, streams: Stream[]) {
    validatePaths([
      ...streams.filter((s) => s.number !== stream.number),
      stream,
    ]);
    if (stream.httpEnabled)
      this.http?.checkPath(stream.number, livePath(stream));
    if (stream.disabledOutput) this.mediaPolicy.uri(stream.disabledOutput);
  }
  public async findAllOnlineStreams(): Promise<Engine[]> {
    const onlineStreams: Engine[] = this.runningStreams;
    return onlineStreams;
  }
  /**
   * Для web-интерфейса. Получить список стримов. Будем получать 2 массива. Из конфига и из памяти.
   * Мержить и отдавать.
   */

  public async starter() {
    const revision = this.revision;
    const streams = await this.findAllStreams();
    for (const { number } of streams) {
      if (this.closing || revision !== this.revision) break;
      await this.db.mutations
        .run(async () => {
          if (revision !== this.revision) return;
          const stream = await this.findStream(number);
          if (stream?.isActive && !this.findRunningStream(number)) {
            await this.startStream(stream, await this.profileLoader());
          }
        })
        .catch((error) => this.logger.error(error, this.prefix));
      if (!this.closing)
        await delay(100, undefined, { signal: this.startup.signal }).catch(
          (error) => {
            if (!this.closing) throw error;
          },
        );
    }
    if (revision === this.revision && !this.closing) this.initialized = true;
  }
  public findRunningStream(streamNumber: number): Engine {
    const number = normalizeStreamNumber(streamNumber);
    return this.runningStreams.find(
      (stream) => Number(stream.params.number) === number,
    );
  }
  public async restartRunningStream(streamNumber: number): Promise<boolean> {
    const number = normalizeStreamNumber(streamNumber);
    const command = await this.db.mutations.run(async () => {
      const engine = this.findRunningStream(number);
      const stream = await this.findStream(number);
      if (!engine || !stream?.isActive || this.closing) return;
      const profile = (await this.profileLoader()).find(
        (p) => p.name === stream.ffmpegProfile,
      );
      if (!profile) throw new BadRequestException('Профиль FFmpeg не найден');
      // Ошибка новой команды не должна останавливать исправный процесс.
      if (stream.httpEnabled) this.http?.checkPath(number, livePath(stream));
      this.mediaPolicy.arguments(
        profile,
        stream.inputs[0]?.uri,
        stream.output,
        stream.httpEnabled,
      );
      // Не удерживаем очередь БД, пока завершается старый процесс.
      return { engine, done: engine.restart(stream, profile) };
    });
    if (!command) return false;
    await command.done;
    if (command.engine.stats.state === 'error')
      throw new ConflictException(command.engine.stats.status);
    return command.engine.stats.desiredRunning;
  }
  async setAutomation(
    number: number,
    failover: boolean,
    preferredUri?: string,
    offlineReturn = false,
  ) {
    await this.db.mutations.run(async () => {
      const stream = await this.findStream(number);
      if (!stream) throw new NotFoundException('Канал не найден');
      if (
        preferredUri &&
        !stream.inputs.some((i) => i.isActive && i.uri === preferredUri)
      )
        throw new ConflictException('Источник изменился или выключен');
      stream.automation =
        failover || preferredUri
          ? {
              failover,
              paused: false,
              ...(offlineReturn && preferredUri ? { offlineReturn: true } : {}),
              ...(preferredUri ? { preferredUri } : {}),
            }
          : undefined;
      await this.saveStream(stream);
      this.eventService.eventPipe.emit('automationChanged', number);
    });
  }
  async automaticSwitch(
    number: number,
    session: symbol,
    uri: string,
    reason: 'return' | 'quality',
    checkedAt: number,
    stillValid: () => boolean,
  ) {
    const command = await this.db.mutations.run(async () => {
      const stream = await this.findStream(number);
      const engine = this.findRunningStream(number);
      const policy = stream?.automation;
      const target = stream?.inputs.find((i) => i.uri === uri && i.isActive);
      if (
        this.closing ||
        !stream?.isActive ||
        !policy ||
        policy.paused ||
        !target ||
        !engine ||
        engine.session !== session ||
        engine.stableFor < 120000 ||
        (reason === 'return'
          ? policy.preferredUri !== uri
          : !policy.failover) ||
        (target.isBroken && target.lastTimeCheck * 1000 >= checkedAt - 1000) ||
        this.runningStreams.some(
          (e) => e.stats.processAlive && e.uri === uri,
        ) ||
        stream.inputs.some(
          (i) =>
            i.scheduled &&
            !i.scheduled.status &&
            Math.abs(utcTime(i.scheduled.at) - Date.now()) < 120000,
        ) ||
        !stillValid()
      )
        return;
      return { done: engine.tryInput(uri) };
    });
    return command?.done;
  }
  public async findStream(streamNumber: number): Promise<Stream> {
    const number = normalizeStreamNumber(streamNumber);
    const streams = await this.findAllStreams();
    return streams.find((stream) => Number(stream.number) === number);
  }
  public async stopStream(number: number) {
    number = normalizeStreamNumber(number);
    // Остановить нужно и поток со старой некорректной конфигурацией.
    // Для смены флага не требуется повторная валидация источников/профиля.
    const command = await this.db.mutations.run(async () => {
      const streams = await this.findAllStreams();
      const index = streams.findIndex((row) => Number(row.number) === number);
      if (index < 0) throw new NotFoundException('Поток не найден');
      const current = streams[index];
      const engine = this.findRunningStream(number);
      if (this.core?.path) {
        if (engine) await this.release(engine);
        else await this.core.call({ op: 'stop', id: number });
      }
      await this.persistStream(index, current, {
        ...current,
        number,
        isActive: false,
      });
      if (engine && !this.core?.path) return { done: this.release(engine) };
    });
    await command?.done;
  }
  private async release(engine: Engine) {
    if (!(await engine.dispose()))
      throw new ConflictException('Не подтверждена остановка FFmpeg');
    this.runningStreams = this.runningStreams.filter((row) => row !== engine);
  }
  public async startStreamButton(number: number) {
    number = normalizeStreamNumber(number);
    await this.db.mutations.run(async () => {
      if (this.closing)
        throw new ConflictException('Приложение завершает работу');
      const configured = await this.findStream(number);
      if (!configured) throw new NotFoundException('Поток не найден');
      const existing = this.findRunningStream(number);
      if (existing?.stats.desiredRunning) {
        if (existing instanceof CoreEngine) {
          await existing.start(true);
          return;
        }
        void existing.start();
        return;
      }
      if (existing) await this.release(existing);
      const stream = this.prepareStream({
        ...configured,
        number,
        isActive: true,
      });
      const profiles = await this.profileLoader();
      if (!profiles.some((p) => p.name === stream.ffmpegProfile)) {
        throw new BadRequestException('Профиль FFmpeg не найден');
      }
      await this.saveStream(stream, true);
      await this.startStream(stream, profiles, true);
    });
  }
  public async updateStream(stream: Stream): Promise<boolean> {
    return this.db.mutations.run(async () => {
      const current = await this.findStream(stream.number);
      if (!current) return false;
      const inputs = stream.inputs?.map((input) => {
        const old = current.inputs?.find((i) => i.uri === input.uri);
        const scheduled =
          old?.scheduled && !old.scheduled.status && !checkbox(input.isActive)
            ? {
                ...old.scheduled,
                status: 'cancelled' as const,
                finishedAt: new Date().toISOString(),
              }
            : old?.scheduled;
        return {
          uri: input.uri,
          priority: input.priority,
          isActive: input.isActive,
          ...(scheduled ? { scheduled } : {}),
          isBroken: old?.isBroken ?? false,
          lastTimeCheck: old?.lastTimeCheck ?? 0,
          ...(old?.streams ? { streams: old.streams } : {}),
          ...(old?.lastSuccess ? { lastSuccess: old.lastSuccess } : {}),
          ...(old?.probeStreak ? { probeStreak: old.probeStreak } : {}),
        };
      });
      const automation = current.automation;
      if (
        automation?.preferredUri &&
        !inputs?.some(
          (i) => i.uri === automation.preferredUri && checkbox(i.isActive),
        )
      ) {
        throw new BadRequestException(
          'Сначала отключите возврат на удаляемый источник в «Инфо»',
        );
      }
      return this.saveStream({ ...stream, inputs, automation });
    });
  }
  public async recordProbes(
    number: number,
    results: Map<string, FfprobeResult>,
    signal: AbortSignal,
    failures = 2,
    successes = 2,
  ) {
    await this.db.mutations.run(async () => {
      const current = await this.findStream(number);
      if (!current || signal.aborted || this.closing) return;
      const engine = this.findRunningStream(number);
      const inputs = current.inputs.map((input) => {
        const result = results.get(input.uri);
        if (
          !result ||
          !input.isActive ||
          this.inputOccupied(input.uri) ||
          ['system', 'invalid', 'cancelled'].includes(result.reason)
        )
          return input;
        const now = Math.floor(Date.now() / 1000);
        const previous = input.probeStreak || 0;
        const probeStreak = result.isSuccess
          ? Math.min(10, Math.max(0, previous) + 1)
          : Math.max(-10, Math.min(0, previous) - 1);
        return {
          ...input,
          probeStreak,
          isBroken: input.isBroken
            ? probeStreak < successes
            : probeStreak <= -failures,
          ...(result.isSuccess
            ? { streams: result.data, lastSuccess: now }
            : {}),
          lastTimeCheck: now,
        };
      });
      await this.saveStream({ ...current, inputs });
      if (engine instanceof CoreEngine)
        engine.health(
          Object.fromEntries(
            inputs
              .filter(
                (i) =>
                  results.has(i.uri) &&
                  (!engine.stats.processAlive || i.uri !== engine.uri),
              )
              .map((i) => [i.uri, i.isBroken]),
          ),
        );
    });
  }
  private async saveStream(stream: Stream, activate = false): Promise<boolean> {
    const prepared = this.prepareStream(stream);
    const streams = await this.findAllStreams();
    const index = streams.findIndex(
      (row) => Number(row.number) === prepared.number,
    );
    if (index < 0) return false;
    const current = streams[index];
    if (current.httpEnabled === undefined && prepared.httpEnabled === false)
      delete prepared.httpEnabled;
    if (
      current.httpEnabled !== prepared.httpEnabled ||
      current.httpPath !== prepared.httpPath ||
      current.disabledOutput !== prepared.disabledOutput
    )
      this.checkOutputs(prepared, streams);
    // Не запрещаем остановку/обслуживание старого потока, если его профиль
    // уже отсутствовал в конфигурации до введения проверки зависимостей.
    if (
      current.ffmpegProfile !== prepared.ffmpegProfile ||
      current.httpEnabled !== prepared.httpEnabled ||
      current.output !== prepared.output
    ) {
      await this.requireProfile(prepared.ffmpegProfile, prepared);
    }
    // Запоздалое сохранение формы или проверки не отменяет команду stop.
    const updated = {
      ...current,
      ...prepared,
      isActive: activate || current.isActive,
    };
    await this.persistStream(index, current, updated);
    return true;
  }
  private async persistStream(
    index: number,
    current: Stream,
    updated: Stream,
  ): Promise<void> {
    await this.db.storage.push(`/streams[${index}]`, updated, true);
    // Не отдаём движку ссылки на изменяемые записи JsonDB.
    Object.assign(current, updated);
    const running = this.findRunningStream(updated.number);
    if (running) Object.assign(running.params, structuredClone(updated));
    this.eventService.eventPipe.emit('updateStream', updated);
  }
  private prepareStream(stream: Stream): Stream {
    const number = normalizeStreamNumber(stream?.number);
    const validation = this.validateStream(stream);
    if (!validation.isValid) throw new BadRequestException(validation.message);
    if (stream.output || !stream.httpEnabled)
      this.mediaPolicy.uri(stream.output);
    stream.inputs.forEach((input) => this.mediaPolicy.uri(input.uri));
    if (
      new Set(stream.inputs.map((i) => i.uri)).size !== stream.inputs.length ||
      new Set(stream.inputs.map((i) => Number(i.priority))).size !==
        stream.inputs.length
    ) {
      throw new BadRequestException(
        'URI и приоритеты источников должны быть уникальными',
      );
    }
    return {
      ...stream,
      output: normalizeOutput(stream.output),
      number,
      ...(stream.isActive !== undefined
        ? {
            isActive: checkbox(stream.isActive),
          }
        : {}),
      inputs: stream.inputs
        .map((input) => ({
          ...input,
          isActive: checkbox(input.isActive),
          isBroken: input.isBroken === true,
          lastTimeCheck: Number(input.lastTimeCheck) || 0,
          priority: Number(input.priority),
        }))
        .sort((a, b) => a.priority - b.priority),
    };
  }
  private async requireProfile(name: string, stream: Stream): Promise<void> {
    const profiles: Profile[] = await this.db.storage.getData('/profiles');
    const profile = profiles.find((row) => row.name === name);
    if (!profile) {
      throw new BadRequestException('Указанный профиль FFmpeg не найден');
    }
    this.mediaPolicy.arguments(
      profile,
      stream.inputs[0].uri,
      stream.output,
      stream.httpEnabled,
    );
  }
  public async createStream(stream: Stream): Promise<boolean> {
    return this.db.mutations.run(async () => {
      delete stream.automation;
      const prepared = this.prepareStream(stream);
      const streams = await this.findAllStreams();
      if (streams.some((row) => Number(row.number) === prepared.number)) {
        throw new ConflictException(
          `Поток с номером ${prepared.number} уже существует`,
        );
      }
      await this.requireProfile(prepared.ffmpegProfile, prepared);
      for (const input of prepared.inputs) {
        delete input.scheduled;
        delete input.streams;
        delete input.lastSuccess;
        delete input.probeStreak;
        input.isBroken = false;
        input.lastTimeCheck = 0;
      }
      this.checkOutputs(prepared, streams);
      await this.db.storage.push('/streams[]', prepared);
      return true;
    });
  }
  public async deteleStream(number: number): Promise<boolean> {
    number = normalizeStreamNumber(number);
    return this.db.mutations.run(async () => {
      const streams = await this.findAllStreams();
      const index = streams.findIndex((row) => Number(row.number) === number);
      if (index < 0) return false;
      const engine = this.findRunningStream(number);
      if (engine) await this.release(engine);
      else if (this.core?.path)
        await this.core.call({ op: 'stop', id: number });
      await this.db.storage.delete(`/streams[${index}]`);
      this.eventService.eventPipe.emit('streamDeleted', number);
      return true;
    });
  }
  public async detectUniqueFreeNumber() {
    const streams: Stream[] = await this.findAllStreams();
    let i = 1;
    while (true) {
      if (streams.find((str) => str.number == i)) i++;
      else break;
    }
    return i;
  }
  private async startStream(
    stream: Stream,
    profiles: Profile[],
    explicit = false,
  ) {
    if (this.closing || this.findRunningStream(stream.number)) return;
    if (
      !stream.ffmpegProfile ||
      !stream.inputs ||
      (!stream.output && !stream.httpEnabled) ||
      !stream.name
    ) {
      this.logger.debug(`wrong stream ${stream.name} configuration.Skip it`);
      return;
    }
    const profileParams = profiles.find(
      (el) => el.name == stream.ffmpegProfile,
    );
    if (!profileParams) {
      this.logger.error(
        `cant find ffmpeg profile for channel ${stream.name}`,
        this.prefix,
        '[starter]',
      );
      return;
    } else {
      if (stream.isActive && this.core?.path) {
        const engine = new CoreEngine(
          this.core,
          structuredClone(stream),
          profileParams,
          this.mediaPolicy,
          this.eventService.eventPipe,
          this.monitor,
        );
        this.runningStreams.push(engine);
        await engine.start(explicit);
      } else if (stream.isActive)
        this.runningStreams.push(
          new FfmpegEngineService(
            this.logger,
            {
              ...structuredClone(stream),
              number: normalizeStreamNumber(stream.number),
            },
            profileParams,
            this.eventService.eventPipe,
            this.streamOptions,
            this.mediaPolicy,
            this.outputs,
            this.http,
            this.monitor,
          ),
        );
      else
        this.logger.info(
          `${stream.name} is not active`,
          this.prefix,
          '[starter]',
        );
    }
  }

  private async profileLoader(): Promise<Profile[]> {
    this.logger.debug(`start profile loader`, this.prefix, '[profileLoader]');
    try {
      const profiles = await this.db.storage.getData('/profiles');
      if (!Array.isArray(profiles)) {
        this.logger.error(
          `invalid profiles. Create empty one`,
          this.prefix,
          '[profileLoader]',
        );
      }
      return profiles;
    } catch (error) {
      this.logger.error(error, this.prefix, '[profileLoader]');
      return [];
    }
  }
  /**
   * Изменить приобритет на первый у источника какого-то канала.
   * @param uri
   * @param number
   */
  public async topUriPriority(number: number, uri: string): Promise<boolean> {
    number = normalizeStreamNumber(number);
    return this.db.mutations.run(async () => {
      const current = await this.findStream(number);
      if (!current) return false;
      const inputs = current.inputs.map((input) => ({ ...input }));
      const index = inputs.findIndex((input) => input.uri === uri);
      if (index < 0) return false;
      inputs.unshift(inputs.splice(index, 1)[0]);
      inputs.forEach((input, i) => (input.priority = i + 1));
      return this.saveStream({
        ...current,
        number,
        inputs,
        ...(current.automation
          ? { automation: { ...current.automation, paused: true } }
          : {}),
      });
    });
  }
  async scheduleSwitch(
    number: number,
    uri: string,
    at: string,
    cancel = false,
    expected?: string,
  ) {
    number = normalizeStreamNumber(number);
    return this.db.mutations.run(async () => {
      const stream = structuredClone(await this.findStream(number));
      const input = stream?.inputs.find((i) => i.uri === uri);
      if (!input) throw new NotFoundException('Поток или источник не найден');
      if (
        expected !== undefined &&
        (input.scheduled?.at !== expected ||
          input.scheduled.status ||
          !(utcTime(expected) > Date.now()))
      )
        throw new ConflictException(
          'Задание изменено или срок уже наступил. Обновите список.',
        );
      if (cancel) {
        if (
          !input.scheduled ||
          input.scheduled.status ||
          at !== input.scheduled.at
        ) {
          throw new ConflictException('Задание уже изменено');
        }
        if (!Number.isFinite(utcTime(at))) delete input.scheduled;
        else
          input.scheduled = {
            at,
            status: 'cancelled',
            finishedAt: new Date().toISOString(),
          };
      } else {
        if (!(utcTime(at) > Date.now()))
          throw new BadRequestException('Укажите будущую дату и время UTC');
        if (!input.isActive) throw new ConflictException('Источник выключен');
        if (
          stream.inputs.some(
            (i) => i !== input && i.scheduled?.at === at && !i.scheduled.status,
          )
        ) {
          throw new ConflictException(
            'На это время уже назначено переключение',
          );
        }
        input.scheduled = { at };
      }
      const saved = await this.saveStream(stream);
      if (this.core?.path) await this.core.syncCalendar();
      return saved;
    });
  }

  async executeSwitch(
    number: number,
    uri: string,
    at: string,
    expired: boolean,
  ) {
    const revision = this.revision;
    const command = await this.db.mutations.run(async () => {
      if (
        this.closing ||
        revision !== this.revision ||
        !(utcTime(at) <= Date.now())
      )
        return;
      const stream = structuredClone(await this.findStream(number));
      const target = stream?.inputs.find((i) => i.uri === uri);
      if (
        !target?.scheduled ||
        target.scheduled.at !== at ||
        target.scheduled.status
      )
        return;
      const engine = this.findRunningStream(number);
      if (this.core?.path) {
        const snapshot = await this.core.call<Snapshot>({ op: 'status' });
        if (snapshot.calendar) {
          const receipt = snapshot.calendar.find(
            (t) => t.id === number && t.at === utcTime(at) && t.uri === uri,
          );
          if (!receipt) return { pending: true as const };
          if (
            ['started', 'priority', 'requested', 'failed'].includes(
              receipt.status,
            )
          ) {
            stream.inputs = [
              target,
              ...stream.inputs
                .filter((i) => i !== target)
                .sort((a, b) => a.priority - b.priority),
            ];
            stream.inputs.forEach((i, n) => (i.priority = n + 1));
            if (stream.automation) stream.automation.paused = true;
          }
          target.scheduled = {
            at,
            status: receipt.status,
            finishedAt: new Date(receipt.finishedAt).toISOString(),
          };
          await this.saveStream(stream);
          return;
        }
      }
      const restart =
        stream.isActive &&
        engine?.stats.desiredRunning &&
        (!engine.stats.processAlive || engine.uri !== uri);
      let status: SwitchTask['status'];
      if (expired || Date.now() - utcTime(at) > 60000) status = 'expired';
      else if (!target.isActive || target.isBroken) status = 'unavailable';
      else {
        stream.inputs = [
          target,
          ...stream.inputs
            .filter((i) => i !== target)
            .sort((a, b) => a.priority - b.priority),
        ];
        stream.inputs.forEach((i, index) => (i.priority = index + 1));
        if (stream.automation) stream.automation.paused = true;
        status = restart ? 'requested' : 'priority';
      }
      const finishedAt = new Date().toISOString();
      target.scheduled = { at, status, finishedAt };
      // Сначала фиксируем выбор и потребление задания одним сохранением.
      await this.saveStream(stream);
      if (status !== 'requested' || this.closing) return;
      const profile = (await this.profileLoader()).find(
        (p) => p.name === stream.ffmpegProfile,
      );
      return {
        engine,
        finishedAt,
        done: profile ? engine.restart(stream, profile) : undefined,
      };
    });
    if (!command) return;
    if ('pending' in command) return false;
    let status: SwitchTask['status'] = 'failed';
    try {
      await command.done;
      if (
        command.done &&
        command.engine.uri === uri &&
        command.engine.stats.processAlive
      )
        status = 'started';
    } finally {
      await this.db.mutations.run(async () => {
        if (revision !== this.revision) return;
        const stream = structuredClone(await this.findStream(number));
        const task = stream?.inputs.find((i) => i.uri === uri)?.scheduled;
        if (
          task?.status !== 'requested' ||
          task.at !== at ||
          task.finishedAt !== command.finishedAt
        )
          return;
        task.status = status;
        task.finishedAt = new Date().toISOString();
        await this.saveStream(stream);
      });
    }
  }
  public validateStream(stream: Stream) {
    const checkRes = {
      isValid: true,
      message: '',
    };
    if (typeof stream.name !== 'string' || !stream.name.trim()) {
      checkRes.message = 'Не задано имя потока. \n';
      checkRes.isValid = false;
    }
    if (!stream.number) {
      checkRes.message += 'Не задан номер потока. \n';
      checkRes.isValid = false;
    }
    try {
      normalizeStreamNumber(stream.number);
    } catch {
      checkRes.message +=
        'Номер потока должен быть положительным целым числом. \n';
      checkRes.isValid = false;
    }

    if (
      typeof stream.output !== 'string' ||
      (!stream.output.trim() && !stream.httpEnabled)
    ) {
      checkRes.message += 'Не задан URL выходного потока. \n';
      checkRes.isValid = false;
    }
    if (
      typeof stream.ffmpegProfile !== 'string' ||
      !stream.ffmpegProfile.trim()
    ) {
      checkRes.message += 'Не выбран ffmpeg профиль \n';
      checkRes.isValid = false;
    }
    if (!Array.isArray(stream.inputs) || stream.inputs.length === 0) {
      checkRes.message += 'Не добавлен ни один источник. \n';
      checkRes.isValid = false;
    } else if (
      stream.inputs.some(
        (input) =>
          !input ||
          typeof input.uri !== 'string' ||
          !input.uri.trim() ||
          !Number.isSafeInteger(Number(input.priority)) ||
          Number(input.priority) <= 0,
      )
    ) {
      checkRes.message +=
        'Для каждого источника укажите URI и положительный целый приоритет. \n';
      checkRes.isValid = false;
    }
    return checkRes;
  }
}
