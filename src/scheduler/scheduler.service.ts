import { Injectable } from '@nestjs/common';
import * as sheduler from 'node-schedule';
import { LoggerService } from '../logger/logger.service';
import { StreamsService } from '../streams/streams.service';
import * as moment from 'moment';
import { DbService } from '../db/db.service';

@Injectable()
export class SchedulerService {
    private readonly prefix = '[ShedulerService]';
    private periodicInterval: number = 1;
    constructor(
        private readonly logger: LoggerService,
        private readonly service: StreamsService,
        private readonly db: DbService
    ) {
        this.db.isDbReady.on('yes', () => {
            this.start()
        })
    }
    private async start() {
        let settings = await this.db.storage.getData('/settings');
        if (settings) if (settings.refreshStreams) if (settings.refreshStreams.enabled && !isNaN(Number(settings.refreshStreams.interval))) {
            this.periodicInterval = Number(settings.refreshStreams.interval)
        }
        this.logger.trace(settings, this.prefix);
        this.logger.info(`start scheduler service`, this.prefix, '[start]')
        sheduler.scheduleJob(`*/${this.periodicInterval} * * * *`, async () => {
            this.logger.info(`start`, this.prefix);
            let streams = await this.service.findAllStreams();
            let now = moment().unix();
            for (let stream of streams) {
                for (let input of stream.inputs) {
                    if (input.scheduled) {
                        this.logger.trace(input, this.prefix, '[start]');
                        let time = input.scheduled.at;
                        let arr = time.split(':');
                        if (arr.length != 2) {
                            this.logger.error(`incorrect schedule time format ${time}`, this.prefix);
                            return;
                        }
                        let scheduledTime = moment({ hour: Number(arr[0]), minute: Number(arr[1]) }).unix();
                        if (now >= scheduledTime && now - scheduledTime < 300) {
                            this.logger.warn(`EXECUTE SCHEDULER`);
                            this.executeTask(stream.number, input.uri);
                            delete input.scheduled;
                        }

                    }
                }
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
}