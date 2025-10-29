import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { EventEmitter } from 'stream';

@Injectable()
export class OptionsService {
    private readonly prefix = '[OptionsService]';
    public readonly optionsEvents = new EventEmitter()
    constructor(
        private readonly logger: LoggerService,
        private readonly db: DbService,
    ) { }
    public async isAutostartStream(): Promise<boolean | undefined> {
        try {
            let res = await this.db.storage.getData('/settings/isAutostartStream');
            return Boolean(res);
        } catch (error) {
            return undefined;
        }
    }
    public async setIsAutostartStream(val: boolean) {
        try {
            await this.db.storage.push('/settings/isAutostartStream', val)
        } catch (error) {
            this.logger.error(error, this.prefix, '[setIsAutostartStream]')
        }

    }
    public async setIsFfmpegLogParse(val: boolean) {
        try {
            await this.db.storage.push('/settings/isFfmpegLogParse', val);
            this.optionsEvents.emit('configUpd', { isFfmpegLogParse: val });
        } catch (error) {
            this.logger.error(error, this.prefix, '[setIsFfmpegLogParse]')
        }

    }
    public async setFfmpegLogInterval(val: number) {
        try {
            await this.db.storage.push('/settings/ffmpegLogParseInterval', val);
            this.optionsEvents.emit('configUpd', { ffmpegLogParseInterval: val });
        } catch (error) {
            this.logger.error(error, this.prefix, '[setFfmpegLogInterval]')
        }

    }
    public async getOptions() {
        try {
            let res = await this.db.storage.getData('/settings');
            return res;
        } catch (error) {
            this.logger.error(error, this.prefix, '[getOptions]')
            return null;
        }
    }
}
