import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Put,
  Render,
  UseGuards,
} from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { OptionsService } from './options.service';
import {
  RefreshStreams,
  validInterval,
  ReserveQuality,
} from './options.interface';

@Controller('options')
export class OptionsController {
  private readonly prefix = '[StreamsController]';
  constructor(
    private readonly logger: LoggerService,
    private readonly service: OptionsService,
  ) {}
  @UseGuards(AuthGuard)
  @Render('options')
  @Get()
  async renderOptions(): Promise<any> {
    this.logger.debug(
      'start render app options',
      this.prefix,
      '[renderOptions]',
    );
    const options = [];
    // this.logger.trace(profileNames, this.prefix, '[renderOptions]')
    return { options: options };
  }
  @Get('isautostartstream')
  async isAutoStartStreamGet() {
    return await this.service.isAutostartStream();
  }
  @Put('isautostartstream')
  async updateOptAutoStart(@Body('val') val: any) {
    this.logger.debug(val, this.prefix, '[updateOptAutoStart]');
    await this.service.setIsAutostartStream(val);
  }
  @Put('isffmpeglogparse')
  async updateOptFfLogparse(@Body('val') val: boolean) {
    this.logger.debug(val, this.prefix, '[updateOptFfLogparse]');
    await this.service.setIsFfmpegLogParse(val);
  }
  @Get('options')
  async getOptions() {
    return await this.service.getOptions();
  }
  @Put('ffmpeglogparseinterval')
  async ffmpegLogParseIntrerval(@Body('val') val: number) {
    this.logger.debug(val, this.prefix, '[ffmpegLogParseIntrerval]');
    await this.service.setFfmpegLogInterval(val);
  }

  @Get('inputrefresh')
  async getInputIntervalSettings(): Promise<RefreshStreams> {
    return await this.service.getCheckInputSettings();
  }
  @Put('reserve-quality')
  async reserveQuality(@Body() settings: ReserveQuality) {
    await this.service.setReserveQuality(settings);
    return { saved: true };
  }
  @Put('inputrefresh')
  async updateInputIntervalSettings(@Body() data: RefreshStreams) {
    this.logger.debug(data, this.prefix, '[updateInputIntervalSettings]');
    if (
      typeof data?.enabled !== 'boolean' ||
      (data.enabled && !validInterval(data.interval))
    ) {
      throw new BadRequestException('Укажите целое число минут от 1 до 86400');
    }
    this.logger.trace(data, this.prefix, '[inputrefresh]');
    await this.service.setCheckInputSettings({
      enabled: data.enabled,
      interval: validInterval(data.interval) ? data.interval : 1,
    });
  }
}
