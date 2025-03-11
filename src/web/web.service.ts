import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { ConfigService } from '../config/config.service';
import { StreamsService } from '../streams/streams.service';
import * as fs from 'fs';
import { join } from 'path';
import { Ffmpeg, FrontStream, Stream } from '../streams/stream.interface';
import { FfmpegEngineService } from '../streams/ffmpeg.engine.service';
import * as moment from 'moment';

@Injectable()
export class WebService {
    private readonly prefix = '[WebService]'
    constructor(
        private readonly logger: LoggerService,
        private readonly db: DbService,
        private readonly config: ConfigService,
        private readonly stream: StreamsService
    ) { }


    public async makeFrontStreamList(): Promise<FrontStream[]> {
        let frontStreams: FrontStream[] = [];
        let streams: Stream[] = await this.stream.findAllStreams()
        let onlineStreams: FfmpegEngineService[] = await this.stream.findAllOnlineStreams();
        streams.forEach(stream => {
            let frontStream: FrontStream = Object.assign({}, stream) as unknown as FrontStream;
            let onlineStream = onlineStreams.find(r => r.params.number == stream.number);
            if (onlineStream) {
                if (!frontStream.ffmpeg) frontStream.ffmpeg = {} as Ffmpeg;
                moment.locale('ru');
                frontStream.ffmpeg.isRunning = onlineStream.stats.isRunning
                if (frontStream.ffmpeg.isRunning) {
                    frontStream.ffmpeg.isRunningPretty = 'работает';
                    frontStream.ffmpeg.lastWorkTimePretty = moment.unix(onlineStream.stats.lastStartTime).fromNow();
                    frontStream.ffmpeg.lastStartTimePretty = moment.unix(onlineStream.stats.lastStartTime).format('DD-MM-YYYY HH:mm');
                    frontStream.ffmpeg.pid = onlineStream.stats.pid;
                    frontStream.ffmpeg.restartCount = onlineStream.stats.restartCount;
                    frontStream.ffmpeg.inputNumber = onlineStream.inputNumber;
                    frontStream.ffmpeg.input = this.inputPrettier(onlineStream.uri);
                }
                else {
                    frontStream.ffmpeg.isRunningPretty = 'остановлен';
                    frontStream.ffmpeg.lastWorkTimePretty = null;
                    frontStream.ffmpeg.lastStartTimePretty = null;
                }
            }
            else {
                frontStream.ffmpeg = {} as Ffmpeg;
            }
            frontStreams.push(frontStream);
        })
        return frontStreams;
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
    /**
     * Тулза, которая "защищает" от слишком длинного URL потока. Подрезает его для более красивой отрисовки на 
     * главной странице.
     * @param input 
     * @returns 
     */
    private inputPrettier(input: string): string {
        this.logger.debug(input.length, this.prefix, '[inputPrettier]');

        if (input.length > 50) {
            let firstPart: string[] = [];
            let lastPart: string[] = [];

            let arr = input.split("");
            for (let i = 0; i < 30; i++) {
                firstPart.push(arr[i]);
            }
            for (let i = input.length - 10; i < input.length; i++) {
                lastPart.push(arr[i]);
            }
            this.logger.trace(firstPart.join(''), this.prefix, '[inputPrettier]')
            this.logger.trace(lastPart.join(''), this.prefix, '[inputPrettier]')
            input = firstPart.join('') + '...' + lastPart.join('')
        }
        return input
    }
}


