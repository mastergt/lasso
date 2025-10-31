import { BadRequestException, Body, Controller, Get, Put, Query, Render, UseGuards } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { OptionsService } from './options.service';
import { RefreshStreams } from './options.interface';

@Controller('options')
export class OptionsController {
    private readonly prefix = '[StreamsController]'
    constructor(
        private readonly logger: LoggerService,
        private readonly service: OptionsService
    ) { }
    @UseGuards(AuthGuard)
    @Render('options')
    @Get()
    async renderOptions(): Promise<any> {
        this.logger.debug('start render app options', this.prefix, '[renderOptions]')
        let options = []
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
        val = Boolean(val);
        this.logger.debug(val, this.prefix, '[updateOptFfLogparse]');
        await this.service.setIsFfmpegLogParse(val);
    }
    @Get('options')
    async getOptions() {
        return await this.service.getOptions();
    }
    @Put('ffmpeglogparseinterval')
    async ffmpegLogParseIntrerval(@Body('val') val: number) {
        val = Number(val);
        this.logger.debug(val, this.prefix, '[ffmpegLogParseIntrerval]');
        await this.service.setFfmpegLogInterval(val);
    }


    @Get('inputrefresh')
    async getInputIntervalSettings(): Promise<RefreshStreams> {
        return await this.service.getCheckInputSettings();
    }
    @Put('inputrefresh')
    async updateInputIntervalSettings(@Body() data: RefreshStreams) {
        this.logger.debug(data, this.prefix, '[updateInputIntervalSettings]');
        if (!data) {
            this.logger.error(`no data received`, this.prefix, '[updateInputIntervalSettings]');
            throw new BadRequestException(`no data received`);
        }
        this.logger.trace(data, this.prefix, '[inputrefresh]');
        await this.service.setCheckInputSettings(data);
    }
}
