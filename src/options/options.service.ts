import { BadRequestException, Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';

import {
  RefreshStreams,
  validInterval,
  ReserveQuality,
  validReserveQuality,
} from './options.interface';
import { EventsService } from '../events/events.service';

@Injectable()
export class OptionsService {
  private readonly prefix = '[OptionsService]';
  constructor(
    private readonly logger: LoggerService,
    private readonly db: DbService,
    private readonly eventService: EventsService,
  ) {}
  public async isAutostartStream(): Promise<boolean | undefined> {
    try {
      const res = await this.db.storage.getData('/settings/isAutostartStream');
      return Boolean(res);
    } catch (error) {
      return undefined;
    }
  }
  public async setIsAutostartStream(val: boolean) {
    if (typeof val !== 'boolean')
      throw new BadRequestException('Некорректный флаг автозапуска');
    await this.db.mutations.run(() =>
      this.db.storage.push('/settings/isAutostartStream', val),
    );
  }
  public async setIsFfmpegLogParse(val: boolean) {
    if (typeof val !== 'boolean')
      throw new BadRequestException('Некорректный флаг журнала');
    await this.db.mutations.run(async () => {
      await this.db.storage.push('/settings/isFfmpegLogParse', val);
      this.eventService.eventPipe.emit('configUpd', { isFfmpegLogParse: val });
    });
  }
  public async setFfmpegLogInterval(val: number) {
    if (!validInterval(val))
      throw new BadRequestException('Интервал журнала: 1–86400');
    await this.db.mutations.run(async () => {
      await this.db.storage.push('/settings/ffmpegLogParseInterval', val);
      this.eventService.eventPipe.emit('configUpd', {
        ffmpegLogParseInterval: val,
      });
    });
  }
  public async getOptions() {
    return await this.getAllSettings();
  }
  public async getCheckInputSettings() {
    const settings = await this.getAllSettings();
    if (settings)
      if (settings.refreshStreams) return settings.refreshStreams;
      else {
        this.logger.warn(
          `cant find refreshStreams settings in config`,
          this.prefix,
          'getResheshInputSettings',
        );
        return {};
      }
  }
  public async setCheckInputSettings(data: RefreshStreams) {
    if (typeof data?.enabled !== 'boolean' || !validInterval(data.interval))
      throw new BadRequestException('Некорректная настройка FFprobe');
    await this.db.mutations.run(async () => {
      await this.db.storage.push('/settings/refreshStreams', data);
      this.eventService.eventPipe.emit('inputCheckFfprobe', data);
    });
  }
  async setReserveQuality(value: ReserveQuality) {
    if (!validReserveQuality(value))
      throw new BadRequestException(
        'Проверьте параметры FFprobe и каналы. Имена профилей должны быть уникальны, канал из расписания можно назначить только одному профилю.',
      );
    const { enabled, channels, interval, seconds, minKbps, maxCc, maxPes } =
      value;
    const settings = {
      timeout: value.timeout,
      failures: value.failures,
      successes: value.successes,
      ...(value.profiles?.length
        ? {
            profiles: value.profiles.map((p) => ({
              ...p,
              name: p.name.trim(),
            })),
          }
        : {}),
      enabled,
      channels,
      interval,
      seconds,
      minKbps,
      maxCc,
      maxPes,
    };
    await this.db.mutations.run(async () => {
      if (enabled) {
        const streams = await this.db.storage.getData('/streams');
        const known = new Set(streams.map((s) => s.number));
        if (channels.some((n) => !known.has(n)))
          throw new BadRequestException('Указан несуществующий канал');
      }
      await this.db.storage.push('/settings/reserveQuality', settings);
      this.eventService.eventPipe.emit('reserveQuality', settings);
    });
  }
  private async getAllSettings() {
    try {
      const res = await this.db.storage.getData('/settings');
      return res;
    } catch (error) {
      this.logger.error(error, this.prefix, '[getAllSettings]');
      return null;
    }
  }
}
