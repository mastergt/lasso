import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Render,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { StreamsService } from './streams.service';
import { CommandJournal } from './command-journal';
import { Response } from 'express';
import { Stream, LogStreamInput, LogStream } from './stream.interface';
import { AuthGuard } from '../auth/auth.guard';
import { Operate, View } from '../auth/access';
import { AuthenticatedRequest } from '../auth/auth.service';
import { redact, redactText } from '../logger/redact';
import { ProfilesService } from '../profiles/profiles.service';
import { OptionsService } from '../options/options.service';
import { reserveFor } from '../options/options.interface';
import { checkbox } from '../db/configuration';
import { livePath } from './http-settings';
import { normalizeStreamNumber } from './stream-number';
import { outcomes, utcTime } from './switch-time';
import { diagnosticId } from './input-diagnostics';
import { outputHost, inspectOutput } from './output-dns';
/**
 * Контроллер для управления потоками.
 * Задачи:
 * 1. Добавить поток.
 * 2. Править поток.
 * 3. Удалить поток.
 * 4. Управление потоком (старт, стоп)
 */
@Controller('streams')
export class StreamsController {
  private readonly prefix = '[StreamsController]';
  constructor(
    private readonly logger: LoggerService,
    private readonly service: StreamsService,
    private readonly profileService: ProfilesService,
    private readonly options: OptionsService,
    private readonly journal: CommandJournal,
  ) {}
  private async outputForm(
    stream?: Pick<Stream, 'number' | 'output' | 'disabledOutput'>,
  ) {
    const endpoint = await this.service.httpEndpoint();
    const live = stream && this.service.liveHttp(stream.number);
    return {
      endpoint,
      clients: live?.clients ?? 0,
      udpEnabled: !stream || !!stream.output,
      destination: stream?.output || stream?.disabledOutput,
      running:
        stream &&
        Number.isSafeInteger(stream.number) &&
        !!this.service.findRunningStream(stream.number)?.stats.processAlive,
    };
  }
  @UseGuards(AuthGuard)
  @Get('edit')
  async startEditStream(@Query('number') number: number, @Res() res: Response) {
    this.logger.trace(number, this.prefix, '[startEditStream]');
    this.logger.debug(
      `start find stream number: ${number}`,
      this.prefix,
      '[startEditStream]',
    );
    const stream: Stream = await this.service.findStream(number);
    if (!stream) throw new NotFoundException('Поток не найден');
    this.logger.trace(stream, this.prefix, '[startEditStream]');
    const profiles = await this.profileService.getProfileNames();
    return res.render('stream/form', {
      ...(await this.outputForm(stream)),
      isCreate: false,
      stream: stream,
      profiles: profiles,
    });
  }
  @UseGuards(AuthGuard)
  @Get('create')
  async startCreateStream(@Res() res: Response) {
    this.logger.debug(
      `start create stream`,
      this.prefix,
      '[startCreateStream]',
    );
    const profiles = await this.profileService.getProfileNames();
    return res.render('stream/form', {
      ...(await this.outputForm()),
      isCreate: true,
      isNotSelected: true,
      stream: {},
      profiles: profiles,
    });
  }
  /**
   * Сохранить изменения. Добавить проверку формы?
   * После редактирования - испустить событие о редактировании.
   * 1. Возможно,  стрим, который сейчас в работе (онлайн) - был изменен.
   * А потому - принять это событие в ffmpeg и обработать.
   */
  @UseGuards(AuthGuard)
  @Post('edit')
  async updateStream(@Body() stream: Stream, @Res() res: Response) {
    this.logger.trace(stream, this.prefix, '[updateStream]');
    this.logger.trace(stream.inputs, this.prefix, '[updateStream]');
    stream = this.prepareStreamForm(stream);
    const validation = this.service.validateStream(stream);
    if (!validation.isValid) {
      return res.status(400).render('stream/form', {
        ...(await this.outputForm(stream)),
        isCreate: false,
        stream,
        profiles: await this.profileService.getProfileNames(),
        error: validation.message,
      });
    }
    stream.number = normalizeStreamNumber(stream.number);
    if (!(await this.service.updateStream(stream)))
      throw new NotFoundException('Поток не найден');
    return res.redirect('/');
  }
  @Put(':number/automation')
  async automation(
    @Param('number') value: string,
    @Body()
    data: { failover: boolean; preferred: string; offlineReturn?: boolean },
  ) {
    const number = normalizeStreamNumber(value);
    if (
      typeof data?.failover !== 'boolean' ||
      (data.offlineReturn !== undefined &&
        typeof data.offlineReturn !== 'boolean') ||
      (data.offlineReturn &&
        (!data.preferred || !this.service.independentCore)) ||
      typeof data.preferred !== 'string'
    )
      throw new BadRequestException('Проверьте настройки автоматики');
    const stream = await this.service.findStream(number);
    if (!stream) throw new NotFoundException('Канал не найден');
    const preferred = stream.inputs.find(
      (i) => i.isActive && diagnosticId(number, i) === data.preferred,
    );
    if (data.preferred && !preferred)
      throw new ConflictException('Обновите страницу: источник изменился');
    if (data.failover || preferred) {
      const plan = (await this.options.getOptions())?.reserveQuality;
      if (!reserveFor(plan, number))
        throw new ConflictException(
          'Добавьте канал в расписание «Качество резервных входов» в настройках.',
        );
    }
    await this.service.setAutomation(
      number,
      data.failover,
      preferred?.uri,
      data.offlineReturn,
    );
    return { saved: true };
  }
  @UseGuards(AuthGuard)
  @View()
  @Get('logs')
  @Render('stream/logs')
  async renderLogsPage(
    @Query() data: Partial<Stream>,
    @Req() req: AuthenticatedRequest,
  ): Promise<LogStream> {
    this.logger.trace(data, this.prefix, '[renderLogsPage]');
    const stream = await this.service.findStream(data.number);
    if (!stream) throw new NotFoundException('Поток не найден');
    const onlineStream = await this.service.findRunningStream(data.number);
    const logStreamInputs: LogStreamInput[] = [];
    stream.inputs.forEach((inpt) => {
      // Копирование объектов!
      logStreamInputs.push(Object.assign({}, inpt) as LogStreamInput);
    });
    for (const el of logStreamInputs) {
      el.diagnosticId = diagnosticId(stream.number, el);
      el.preferred = el.uri === stream.automation?.preferredUri;
      if (el.scheduled) {
        const { at, status, finishedAt } = el.scheduled;
        el.canCancel = !status;
        el.taskLabel = !Number.isFinite(utcTime(at))
          ? `Старое задание (${at}) без даты. Назначьте заново.`
          : `${at} — ${status ? outcomes[status] : 'Запланировано'}${finishedAt ? ` (${finishedAt})` : ''}`;
      }
      if (!el.isActive) {
        el.trclass = 'secondary';
        el.status = 'Выключен';
        el.buttonDisabled = true;
        continue;
      }
      if (
        el.isBroken &&
        !(onlineStream?.stats.processAlive && el.uri === onlineStream.uri)
      ) {
        el.trclass = 'danger';
        el.status = 'Сломан';
        el.buttonDisabled = true;
      } else {
        el.trclass = el.lastTimeCheck ? 'success' : 'secondary';
        el.status = el.lastTimeCheck ? 'Доступен, в резерве' : 'Не проверен';
        el.buttonDisabled = false;
      }
      if (onlineStream?.stats.processAlive && el.uri === onlineStream.uri) {
        el.status = onlineStream.stats.isRunning
          ? 'Рабочий, онлайн'
          : onlineStream.stats.status;
        el.trclass = onlineStream.stats.isRunning ? 'success' : 'warning';
        el.buttonDisabled = true;
      }
    }
    const admin = req.auth?.role === 'admin';
    if (!admin)
      for (const input of logStreamInputs) input.uri = redactText(input.uri);
    const profile = reserveFor(
      (await this.options.getOptions())?.reserveQuality,
      stream.number,
    );
    this.logger.trace(logStreamInputs, this.prefix, '[logStreamInputs]');
    return {
      name: stream.name,
      failover: !!stream.automation?.failover,
      reserveLabel: profile
        ? `${profile.name || 'Общий'} · ${{ observe: 'только наблюдение', return: 'разрешён только возврат', channel: 'по флажкам канала' }[profile.mode]} · ${profile.settings.seconds} с · от ${profile.settings.minKbps} Кбит/с · CC ≤ ${profile.settings.maxCc} · PES ≤ ${profile.settings.maxPes}`
        : 'Канал вне расписания качества',
      independentCore: this.service.independentCore,
      offlineReturn: !!stream.automation?.offlineReturn,
      automationPaused: !!stream.automation?.paused,
      preferredNumber: logStreamInputs.find((i) => i.preferred)?.priority,
      ...this.outputInfo(stream, req),
      inputs: logStreamInputs,
    };
  }
  private outputInfo(stream: Stream, req: AuthenticatedRequest) {
    const engine = this.service.findRunningStream(stream.number);
    const alive = !!engine?.stats.processAlive;
    const savedPath = stream.httpEnabled ? livePath(stream) : undefined;
    const path = alive ? engine.httpOutputPath : savedPath;
    const output = alive ? engine.outputUri : stream.output;
    const live = this.service.liveHttp(stream.number);
    const visible = (uri: string) =>
      req.auth.role === 'admin' ? uri : redactText(uri);
    const address = live?.started
      ? `http://${live.host === '0.0.0.0' ? req.hostname : live.host}:${live.port}`
      : '';
    const registered = live?.started && live.path === path;
    return {
      number: stream.number,
      alive,
      performance: alive
        ? `FFmpeg · ${engine.stats.metrics?.fps ?? '—'} FPS · Скорость: ${engine.stats.metrics?.speed ?? '—'}× · Пропущено: ${engine.stats.metrics?.dropped ?? '—'} (${engine.frames?.delta('dropped') ?? '—'} за мин) · Дубли: ${engine.stats.metrics?.duplicated ?? '—'} (${engine.frames?.delta('duplicated') ?? '—'} за мин) · Строк с ошибками за минуту: ${engine.diagnostics?.count() ?? '—'}`
        : undefined,
      state: engine?.stats.status || (alive ? 'Процесс запущен' : 'Остановлен'),
      pending: alive && (path !== savedPath || output !== stream.output),
      output: output ? visible(output) : '',
      dnsOutput: req.auth.role === 'admin' && !!outputHost(output),
      protocol: output?.split(':')[0].toUpperCase(),
      httpUrl: path
        ? address
          ? visible(address + path)
          : req.auth.role === 'admin'
            ? path
            : '[REDACTED]'
        : '',
      httpState: !alive
        ? 'Настройка канала'
        : !live?.started
          ? 'HTTP-сервер остановлен'
          : !registered
            ? 'Выход не зарегистрирован'
            : !live.receiving
              ? 'Ожидание MPEG-TS'
              : live.clients
                ? 'Идёт раздача'
                : 'Поток доступен',
      clients: registered ? live.clients : 0,
    };
  }
  @Post(':number/output-dns')
  async outputDns(@Param('number') value: string) {
    const stream = await this.service.findStream(normalizeStreamNumber(value));
    if (!stream) throw new NotFoundException('Поток не найден');
    const engine = this.service.findRunningStream(stream.number);
    return inspectOutput(
      engine?.stats.processAlive ? engine.outputUri : stream.output,
    );
  }
  @View()
  @Get(':number/outputs')
  @Render('partials/outputs')
  async outputs(
    @Param('number') number: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const stream = await this.service.findStream(number);
    if (!stream) throw new NotFoundException('Поток не найден');
    return this.outputInfo(stream, req);
  }
  //Добавить проверку формы?
  @UseGuards(AuthGuard)
  @Post('create')
  async createStream(
    @Body() stream: Stream,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.trace(stream, this.prefix, '[createStream]');
    stream = this.prepareStreamForm(stream);
    const checkStreamRes = this.service.validateStream(stream);
    if (!checkStreamRes.isValid) {
      const profiles = await this.profileService.getProfileNames();
      return res.status(400).render('stream/form', {
        ...(await this.outputForm(stream)),
        isCreate: true,
        isClone: true,
        stream: stream,
        profiles: profiles,
        error: checkStreamRes.message,
      });
    }
    stream.number = normalizeStreamNumber(stream.number);
    if (!(await this.service.createStream(stream)))
      throw new ConflictException('Поток с таким номером уже существует');
    // Если опция автостарт - запустить поток.
    const isAutoStart = await this.options.isAutostartStream();
    if (isAutoStart)
      await this.journal.execute(req.auth, stream.number, 'start', 'create');
    return res.redirect('/');
  }
  @UseGuards(AuthGuard)
  @View()
  @Get(':number/status')
  streamStatus(
    @Param('number') number: number,
    @Req() req: AuthenticatedRequest,
  ) {
    number = normalizeStreamNumber(number);
    const runningStream = this.service.findRunningStream(number);
    if (!runningStream)
      throw new NotFoundException('Запущенный поток не найден');
    return req.auth?.role === 'admin'
      ? runningStream.stats
      : redact(runningStream.stats);
  }
  @UseGuards(AuthGuard)
  @Operate()
  @Post('stop')
  async streamStopButton(
    @Body('number') number: number,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.debug(`try to stop stream ${number}`, this.prefix);
    await this.journal.execute(req.auth, number, 'stop');
    return res.redirect('/');
  }
  @UseGuards(AuthGuard)
  @Operate()
  @Post('start')
  async streamStartButton(
    @Body('number') number: number,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.debug(`try to start stream ${number}`, this.prefix);
    await this.journal.execute(req.auth, number, 'start');
    return res.redirect('/');
  }
  @UseGuards(AuthGuard)
  @Operate()
  @Put('restart')
  async streamRestartButton(
    @Body('number') number: number,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.debug(`try to REstart stream ${number}`, this.prefix);
    await this.journal.execute(req.auth, number, 'restart');
    return res.sendStatus(204);
  }
  @UseGuards(AuthGuard)
  @Post('delete/unconfirm')
  async streamDelUnconfirm(@Body() body, @Res() res: Response) {
    this.logger.debug(`try ask to delete stream ${body.number}`, this.prefix);
    this.logger.trace(body, this.prefix, '[delete/unconfirm]');
    const stream = await this.service.findStream(body.number);
    if (!stream) throw new NotFoundException('Поток не найден');
    return res.render('stream/delete_unconfirm', {
      number: stream.number,
      name: stream.name,
    });
  }
  @UseGuards(AuthGuard)
  @Post('delete/confirm')
  async streamDelСonfirm(@Body() body, @Res() res: Response) {
    this.logger.debug(`try to delete stream ${body.number}`, this.prefix);
    this.logger.trace(body, this.prefix, '[delete/confirm]');
    const deRes: boolean = await this.service.deteleStream(body.number);
    if (!deRes) throw new NotFoundException('Поток не найден');
    return res.redirect('/');
  }
  @UseGuards(AuthGuard)
  @Post('clone/start')
  @Render('stream/form')
  async cloneProfileRender(@Body('number') number: number) {
    const source = await this.service.findStream(number);
    if (!source) throw new NotFoundException('Поток не найден');
    const stream = {
      number: await this.service.detectUniqueFreeNumber(),
      name: source.name,
      output: source.output,
      disabledOutput: source.disabledOutput,
      httpEnabled: source.httpEnabled,
      ffmpegProfile: source.ffmpegProfile,
      inputs: source.inputs
        .map(({ uri, priority, isActive }) => ({ uri, priority, isActive }))
        .sort((a, b) => a.priority - b.priority),
    };
    const profiles = await this.profileService.getProfileNames();
    return {
      ...(await this.outputForm(stream)),
      isCreate: true,
      isClone: true,
      stream: stream,
      profiles: profiles,
    };
  }
  /**
   * Немедленное переключение источника вещания.Механизм - ставим в бд приоритет 1 для этого uri и меняем в текущем стриме.
   */
  @UseGuards(AuthGuard)
  @Post('switch')
  // @Render('stream/logs')
  async switchUriStream(
    @Body() params: any,
    @Res() res: Response,
    @Req() req: AuthenticatedRequest,
  ) {
    this.logger.trace(params, this.prefix, '[switchUriStream]');
    this.logger.info(
      `switch stream number ${params.number} to uri ${params.uri} by user command`,
    );
    const switchRes = await this.service.topUriPriority(
      params.number,
      params.uri,
    );
    if (!switchRes) throw new NotFoundException('Поток или источник не найден');
    await this.journal.execute(req.auth, params.number, 'restart', 'switch');
    return res.redirect(
      `/streams/logs?number=${params.number}&name=${params.name}`,
    );
  }
  /**
   * Создать задание на смену источника.
   * @param params
   * @returns
   *
   */
  @UseGuards(AuthGuard)
  @Post('sheduler/create')
  async sheduleSwitchStream(@Body() params: any): Promise<boolean> {
    if (params.isFlap === true || params.isFlap === 'true') {
      if (!(await this.service.topUriPriority(params.number, params.uri))) {
        throw new NotFoundException('Поток или источник не найден');
      }
      return true;
    }
    return this.service.scheduleSwitch(params.number, params.uri, params.time);
  }
  @UseGuards(AuthGuard)
  @Post('sheduler/cancel')
  async cancelSwitch(
    @Body() params: { number: number; uri: string; time: string },
  ) {
    return this.service.scheduleSwitch(
      params.number,
      params.uri,
      params.time,
      true,
    );
  }
  private prepareStreamForm(
    body: Stream & { outputControls?: string; udpEnabled?: unknown },
  ): Stream {
    const { outputControls, udpEnabled, ...stream } = body;
    if (outputControls === '1') {
      const enabled = checkbox(udpEnabled);
      if (!enabled && !checkbox(stream.httpEnabled))
        throw new BadRequestException('Выберите хотя бы один выход');
      if (
        typeof stream.output !== 'string' ||
        (enabled && !stream.output.trim())
      )
        throw new BadRequestException('Укажите адрес сетевого выхода');
      stream.disabledOutput = enabled ? '' : stream.output.trim();
      stream.output = enabled ? stream.output.trim() : '';
    }
    if (!Array.isArray(stream?.inputs)) {
      throw new BadRequestException('Некорректный список источников');
    }
    const inputs = stream.inputs
      .map((input) => {
        if (!input || typeof input.uri !== 'string') {
          throw new BadRequestException('Некорректный URI источника');
        }
        return { ...input, uri: input.uri.replace(/\s/g, '') };
      })
      .filter((input) => input.uri);
    return {
      ...stream,
      inputs,
      httpEnabled: checkbox(stream.httpEnabled),
    };
  }
}
