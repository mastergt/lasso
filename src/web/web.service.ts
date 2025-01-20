import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { ConfigService } from '../config/config.service';
import { StreamsService } from '../streams/streams.service';
import * as fs from 'fs';
import { join } from 'path';
@Injectable()
export class WebService {
    private readonly prefix = '[WebService]'
    constructor(
        private readonly logger: LoggerService,
        private readonly db: DbService,
        private readonly config: ConfigService,
        private readonly stream: StreamsService
    ) { }

    public async getListStreams() {
        let streams = await this.stream.getStreamList()
        // this.logger.trace(streams, this.prefix);
        return streams;
    }
    public rewriteConfig(data: Buffer): boolean {
        let isValid = false;
        try {
            if (JSON.parse(data.toString())) isValid = true;
        } catch (error) {
            isValid = false;
        } finally {
            if (isValid) fs.writeFileSync(join(__dirname, '..', '..', 'db.json'), data);
            this.logger.debug(`is config valid: ${isValid}`, this.prefix, '[rewriteConfig]')
            return isValid;
        }

    }
}
