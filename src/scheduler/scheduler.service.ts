import { Injectable } from '@nestjs/common';
import * as sheduler from 'node-schedule';
import { LoggerService } from '../logger/logger.service';
import { StreamsService } from '../streams/streams.service';
import * as moment from 'moment';
import { DbService } from '../db/db.service';
import { OptionsService } from '../options/options.service';
import { AnalyserService } from '../streams/analyser.service';

@Injectable()
export class SchedulerService {
    private readonly prefix = '[ShedulerService]';
    private job;
    constructor(
        private readonly logger: LoggerService,
        private readonly service: StreamsService,
        private readonly db: DbService,
        private readonly optionsService: OptionsService,
        private readonly analyzeService: AnalyserService
    ) {
        this.db.isDbReady.on('yes', () => {
            this.start()
        })
        this.optionsService.optionsEvents.on('inputCheckFfprobe', async data => {
            if (!data) {
                this.logger.error(`no data received in event inputCheckFfprobe`, this.prefix, '[constructor]');
            }
            if (!data.enabled) {
                this.logger.info(`ffprobe sheduler DISABLED`, this.prefix, '[constructor]')
                if (this.job) {
                    this.logger.debug(`job shutdown`, this.prefix, '[constructor]')
                    this.job.cancel();
                }

            } else {
                if (data.interval > 0) {
                    if (this.job) this.job.cancel();
                    this.job = await this.startScheduler(data.interval);
                    this.logger.info(`ffprobe sheduler ENABLED`, this.prefix, '[constructor]')
                }
                else if (this.job) {
                    this.logger.debug(`job shutdown`, this.prefix, '[constructor]')
                    this.job.cancel();
                }
            }
        })
    }
    private async start() {
        let interval = await this.getScheduleInterval();
        if (interval > 0) {
            this.job = await this.startScheduler(interval)
            this.logger.info(`start scheduler service`, this.prefix, '[start]')
        } else {
            this.logger.warn(`ffprobe sheduler is off`, this.prefix, '[start]')
        }

    }
    private async startScheduler(interval: number) {
        this.logger.info(`start ffprobe check inputs scheduler. interval ${interval}`, this.prefix, '[startScheduler]');
        return sheduler.scheduleJob(`*/${interval} * * * *`, async () => {
            this.logger.info(`start`, this.prefix);
            let streams = await this.service.findAllStreams();
            for (let stream of streams) {
                this.analyzeService.checkStream(stream);
            }
        });
    }
    private async executeTask(number: number, uri: string) {
        this.logger.info(`start execute scheduled task for stream:${number}, uri: ${uri}`, this.prefix, '[executeTask]')
        let switchRes: boolean = await this.service.topUriPriority(number, uri);
        let restartRes: boolean = false;
        if (switchRes) restartRes = await this.service.restartRunningStream(number);
        this.logger.info(`execute scheduled task for stream:${number}, uri: ${uri} finished. ${restartRes}`, this.prefix, '[executeTask]')
    }
    private async getScheduleInterval() {
        let interval = 0;
        let settings = await this.db.storage.getData('/settings');
        if (settings) if (settings.refreshStreams) if (settings.refreshStreams.enabled && !isNaN(Number(settings.refreshStreams.interval))) {
            interval = Number(settings.refreshStreams.interval);
        }
        return interval;
    }
}