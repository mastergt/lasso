import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';

@Injectable()
export class OptionsService {
    constructor(
        private readonly logger: LoggerService,
        private readonly db: DbService
    ) { }
    public async isAutostartStream(): Promise<boolean> {
        try {
            let res = await this.db.storage.getData('/settings/isAutostartStream');
            return Boolean(res);
        } catch (error) {
            return false;
        }
    }
    public async setIsAutostartStream(val: boolean) {
        await this.db.storage.push('/settings/isAutostartStream', val)
    }
}
