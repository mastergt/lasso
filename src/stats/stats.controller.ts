import { Body, Controller, Get, Post, Query, Render, Res, UseGuards } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { AuthGuard } from '../auth/auth.guard';
import { Response } from 'express';
import { StatsService } from './stats.service';

@Controller('stats')
export class StatsController {
    private readonly prefix = '[]'
    constructor(
        private readonly logger: LoggerService,
        private readonly service: StatsService
    ) { }
    @UseGuards(AuthGuard)
    @Render('stats')
    @Get()
    async renderStats(): Promise<any> {
        this.logger.debug('start render stats', this.prefix, '[renderProfiles]')
        let stats: Array<any> = await this.service.getStats();
        let obj: any = { stats: stats };
        if (stats.length > 0) obj.isFound = true;
        return obj;
    }
}
