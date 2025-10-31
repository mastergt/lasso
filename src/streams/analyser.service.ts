import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { FfmpegEngineService } from './ffmpeg.engine.service'
import { Stream, Ffmpeg, FrontStream, StreamStat, FfprobeResult } from './stream.interface';
import * as moment from 'moment';
import { Profile } from '../profiles/profiles.interface';
import { StreamsService } from './streams.service';
import { EventEmitter } from 'stream';
import { FfprobeEngineService } from './ffprobe.engine.service';
import * as sheduler from 'node-schedule';

/**
 * Задача сервиса - анализировать работу процессов ffmpeg:
 * - вычислять качество входного потока (по соотношению количества рестартов в единицу времени)
 * - вычислять циклические рестарты (много рестартов в малый объем времени). Возможно, останавливать такой поток.
 * - позже - принимать решение о смене источника.
 * - еще позже - возможно, анализатор ffprobe для определения состояния резервных потоков.
 * Пока анализатор лишь замедляет скорость рестартов.
 */



@Injectable()
export class AnalyserService {
    private readonly prefix = '[AnalyserService]'
    public readonly eventPipe = new EventEmitter();
    private readonly streamStats: StreamStat[] = [];
    constructor(
        private readonly logger: LoggerService,
        @Inject(forwardRef(() => StreamsService))
        private readonly service: StreamsService
    ) {
        this.eventListener();
        // this.sheduler()
        // this.checkUri('http://95.174.96.23:7001/iptv/orig/channel/2x2_dev')
        // this.checkUri('udp://233.233.25.2')
    }
    private async eventListener() {
        this.logger.debug(`start event listener`, this.prefix, '[AnalyserService]');
        this.eventPipe.on('restart', data => {
            this.logger.debug(`restart stream detected`, this.prefix, '[eventListener]');
            this.logger.trace(data, this.prefix, '[AnalyserService]')
            let streamStat = this.streamStats.find(st => st.number == data.stream);
            if (!streamStat) {
                this.logger.debug(`stats for stream ${data.stream} not found. Create one`, this.prefix, '[eventListener]');
                streamStat = { number: data.stream, timestamps: [moment().unix()] };
                this.streamStats.push(streamStat);
            } else {
                this.logger.debug(`stats for stream ${data.stream} found.`, this.prefix, '[eventListener]');
                streamStat.timestamps.push(moment().unix());
                if (streamStat.timestamps.length > 1000) {
                    this.logger.warn(`too many restart count on stream ${streamStat.number}!`, this.prefix, '[eventListener]')
                    streamStat.timestamps.shift();
                }
                if (streamStat.timestamps[0] < moment().subtract(1, 'days').unix()) {
                    this.logger.debug(`remove record older then 1 day ${streamStat.number}.`, this.prefix, '[eventListener]')
                    streamStat.timestamps.shift();
                }
                // анализатор циклических рестартов.
                let isCycleRestart = this.cycleRestartDetector(streamStat.timestamps, streamStat.number);
                if (isCycleRestart) this.eventPipe.emit('cycleRestart', { stream: streamStat.number })
                this.logger.trace(streamStat, this.prefix, '[eventListener]');
            }
        })
        // отметить в БД поломанный поток.
        this.eventPipe.on('streamUpdate', async data => {
            let stream: Stream = await this.service.findStream(data.stream);
            if (!stream) {
                this.logger.warn(`cant find stream ${data.stream} in DB!`, this.prefix, '[streamUpdate]');
                return;
            }
            let inputRowIndex = stream.inputs.findIndex(i => i.uri == data.uri);
            if (inputRowIndex == -1) {
                this.logger.warn(`cant find input row for uri: ${data.uri}, stream ${data.stream}`, this.prefix, '[streamUpdate]');
                return;
            }
            stream.inputs[inputRowIndex].isBroken = true;
            stream.inputs[inputRowIndex].lastTimeCheck = moment().unix();
            this.logger.trace(stream.inputs, this.prefix, '[streamUpdate]');
            await this.service.updateStream(stream);
        })
    }
    private cycleRestartDetector(timestamps: Array<number>, stream: number): boolean {
        let now = moment().unix();
        let tenSecsAgo = moment().subtract(10, 'second').unix()
        this.logger.debug(`NOW: ${now}`, this.prefix, '[cycleRestartDetector]');
        this.logger.debug(`ten secs ago ${tenSecsAgo}`, this.prefix, '[cycleRestartDetector]');
        let restartsTenSecs = 0;

        timestamps.forEach(el => {
            if (el > tenSecsAgo) restartsTenSecs++;
        });
        if (restartsTenSecs > 5) {
            this.logger.warn(`CYCLE restart count detected on stream ${stream}`, this.prefix, '[cycleRestartDetector]')
            return true;
        } else return false;
    }
    /**
     * Далее. Планировщик проверок URI на всех потоках.
     * работать будет так: будем создавать некоторое количество процессов. От каждого - получать ответ через какое то время. 
     * После чего обновлять данные в БД, а также уничтожать экземпляр класса ffprobe.
     * Скорее всего тут будет иметь смысл брать из памяти информацию о текущем потоке, если он запущен и НЕ проверять URI
     * который и так работает.
     */
    // private sheduler() {
    //     sheduler.scheduleJob('*/1 * * * *', async () => {
    //         this.logger.info(`start check inputs`, this.prefix);
    //         let streams: Stream[] = await this.service.findAllStreams();
    //         for (let stream of streams) {
    //             this.checkStream(stream);
    //         }
    //     });
    // }
    private async checkUri(uri: string): Promise<FfprobeResult> {
        return new Promise(resolve => {
            let obj = new FfprobeEngineService(this.logger, uri);
            obj.events.once('finish', data => {
                obj = null;
                resolve(data);
            })
        })
    }
    public async checkStream(stream: Stream) {
        let onlineStreams = await this.service.findAllOnlineStreams()
        let onlineStream = onlineStreams.find(str => str.params.number == stream.number);
        for (let input of stream.inputs) {
            if (onlineStream) if (onlineStream.uri) {
                if (input.uri == onlineStream.uri) {
                    continue;
                }
                if (!input.isActive) continue;
            }
            let result: FfprobeResult = await this.checkUri(input.uri);
            input.isBroken = !result.isSuccess;
            input.streams = result.data;
            input.lastTimeCheck = moment().unix();
        }
        await this.service.updateStream(stream);
    }

}