import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { OptionsService } from '../options/options.service';
import { FfmpegEngineService } from './ffmpeg.engine.service'
import { Stream, Ffmpeg, FrontStream, StreamInput, StreamOptions } from './stream.interface';
import * as moment from 'moment';
import { Profile } from '../profiles/profiles.interface';
import { AnalyserService } from './analyser.service';

// import delay from 'delay';

/**
 * Задача сервиса - читать конфиг, запускать стримы и контролировать их работу.
 * также тут будем подгружать опции приложения. ВАЖНО!
 * При изменении опций они не изменятся в самих стримах!
 * Для этого нужно будет из раздела options инициировать процесс обновления опций.
 */
@Injectable()
export class StreamsService {
    private readonly prefix = '[StreamsService]'
    private streamOptions: StreamOptions = {
        isFfmpegLogParse: false,
        ffmpegLogParseInterval: 100
    }
    private runningStreams: FfmpegEngineService[] = [];
    constructor(
        private readonly logger: LoggerService,
        private readonly db: DbService,
        private readonly options: OptionsService,
        @Inject(forwardRef(() => AnalyserService))
        private readonly analyser: AnalyserService,

    ) {
        this.db.isDbReady.on('yes', () => {

            this.db.storage.getData('/settings').then(data => {
                if (data) if (typeof data.isFfmpegLogParse == 'boolean') {
                    this.streamOptions.isFfmpegLogParse = data.isFfmpegLogParse
                    if (data.ffmpegLogParseInterval) if (!isNaN(Number(data.ffmpegLogParseInterval))) if (Number(data.ffmpegLogParseInterval) > 0) {
                        this.streamOptions.ffmpegLogParseInterval = Number(data.ffmpegLogParseInterval)
                    }
                }
                return;
            }).then(() => {
                this.starter()
            })

        })
        //Слушаем изменения в конфиге и если они появились - пройти по стримам и актуализировать параметры.
        // пока там 2 параметра: isFfmpegLogParse, ffmpegLogParseInterval
        this.options.optionsEvents.on('configUpd', data => {
            this.logger.warn(data, this.prefix, '[contructror]');
            let streams = this.findAllOnlineStreams().then(streams => {
                streams.forEach(stream => {
                    this.logger.trace(Object.keys(data)[0], this.prefix, '[constructor]');
                    stream.streamOptions[Object.keys(data)[0]] = data[Object.keys(data)[0]];
                })
            })
        })
    }
    public async findAllStreams(): Promise<Stream[]> {
        let streams: Stream[] = await this.db.storage.getData('/streams');
        return streams;
    }
    public async findAllOnlineStreams(): Promise<FfmpegEngineService[]> {
        let onlineStreams: FfmpegEngineService[] = this.runningStreams;
        return onlineStreams;
    }
    /**
     * Для web-интерфейса. Получить список стримов. Будем получать 2 массива. Из конфига и из памяти.
     * Мержить и отдавать.
     */

    public async starter() {
        this.delay(1000);
        let profiles: Profile[] = await this.profileLoader();
        let streams: Stream[] = await this.findAllStreams();
        if (Array.isArray(streams)) {
            for (let stream of streams) {
                await this.startStream(stream, profiles);
                await this.delay(100);
            }
        } else {
            this.logger.error(`no streams config! Create empty`, this.prefix, '[starter]')
        }
        this.logger.debug(streams, this.prefix, '[starter]')

    }
    public findRunningStream(streamNumber: number): FfmpegEngineService {
        return this.runningStreams.find(stream => stream.params.number == streamNumber);

    }
    public async restartRunningStream(streamNumber: number): Promise<boolean> {
        this.logger.debug(`try to restart stream ${streamNumber}`, this.prefix, '[restartRunningStream]')
        let stream = this.findRunningStream(streamNumber);
        if (!stream) {
            this.logger.warn(`cant find online stream ${streamNumber}`, this.prefix);
            return false;
        }
        await stream.restart();
        return true;
    }
    public async findStream(streamNumber: number): Promise<Stream> {
        let streams: Stream[] = await this.findAllStreams();
        let stream = streams.find(stream => stream.number == streamNumber);
        if (stream) return stream;
    }
    public async stopStream(number: number) {
        let stream: Stream = await this.findStream(number);
        if (stream) {
            stream.isActive = false;
            await this.updateStream(stream);
        }
        let index = this.runningStreams.findIndex(r => r.params.number == number);
        if (index == -1) {
            this.logger.warn(`cant find stream number ${number} in active ffmpeg streams`, this.prefix, '[stopStream]');
            return;
        }
        let streamActive = this.runningStreams[index];
        if (streamActive) {
            this.logger.debug(`stream is active ${streamActive.inputNumber}`, this.prefix, '[stopStream]')
            if (streamActive.stats.isRunning) await streamActive.stop();
            this.runningStreams.splice(index, 1); // новое. Удаление экземпляра класса после остановки ffmpeg;
        }
        return;
    }
    public async startStreamButton(number: number) {
        let runningStream = this.runningStreams.find(r => r.params.number == number);
        if (runningStream) {
            this.logger.debug(`start already starting stream number ${number}`, this.prefix, '[startStreamButton]')
            runningStream.start();
        }
        else {
            this.logger.debug(`create new stream number ${number} for start`, this.prefix, '[startStreamButton]')
            let stream: Stream = await this.findStream(number);
            if (stream) {
                stream.isActive = true;
                await this.updateStream(stream);
                let profiles: Profile[] = await this.profileLoader();
                this.logger.debug(`start stream number ${number}`, this.prefix, '[startStreamButton]')
                await this.startStream(stream, profiles);
            }
        }
        return;
    }
    public async updateStream(stream: Stream): Promise<boolean> {
        let index = await this.db.storage.getIndex('/streams', stream.number, "number");
        this.logger.debug(index, this.prefix, '[updateStream]')
        stream.inputs.forEach(input => {
            if (!input.isActive) input.isActive = false;
            if (!input.isBroken) input.isBroken = false;
            if (!input.lastTimeCheck) input.lastTimeCheck = 0;
            input.priority = Number(input.priority);
        })
        stream.inputs.sort((a, b) => {
            if (a.priority > b.priority) return 1;
            else return -1;
        })
        this.logger.trace(stream.inputs, this.prefix, '[updateStream]');
        let currStream: Stream = await this.findStream(stream.number);
        if (!currStream) {
            this.logger.error(`failed to update stream ${stream.number} - not found in config`, this.prefix, '[updateStream]');
            return false;
        }
        currStream = Object.assign(currStream, stream);
        await this.db.storage.push(`/streams[${index}]`, currStream, true);
        return true;
    }
    public async createStream(stream: Stream): Promise<boolean> {
        let index = await this.db.storage.getIndex('/streams', stream.number, "number");
        this.logger.debug(index, this.prefix, '[updateStream]')

        if (index != -1) {
            this.logger.error(`failed to create stream ${stream.number} -already exists`, this.prefix, '[updateStream]');
            return false;
        }
        this.logger.warn(stream, this.prefix, '[createStream]')
        await this.db.storage.push(`/streams[]`, stream);
        return true;
    }
    public async deteleStream(number: number): Promise<boolean> {
        let index = await this.db.storage.getIndex('/streams', number, "number");
        this.logger.debug(index, this.prefix, '[deteleStream]')
        let currStream = await this.findStream(number);
        if (!currStream) {
            this.logger.error(`failed to delete stream ${number} - not found in config`, this.prefix, '[deteleStream]');
            return false;
        }
        let runningStreamIndex: number = this.runningStreams.findIndex(stream => stream.params.number == number);
        if (runningStreamIndex != -1) {
            await this.runningStreams[runningStreamIndex].stop();
            this.runningStreams.splice(runningStreamIndex, 1);
        }
        await this.db.storage.delete(`/streams[${index}]`);
        return true;
    }
    public async detectUniqueFreeNumber() {
        let streams: Stream[] = await this.findAllStreams();
        let i = 1;
        while (true) {
            if (streams.find(str => str.number == i)) i++;
            else break;
        }
        return i;
    }
    private async startStream(stream: Stream, profiles: Profile[]) {
        if (!stream.ffmpegProfile || !stream.inputs || !stream.output || !stream.name) {
            this.logger.debug(`wrong stream ${stream.name} configuration.Skip it`)
            return;
        }
        let profileParams = profiles.find(el => el.name == stream.ffmpegProfile);
        if (!profileParams) {
            this.logger.error(`cant find ffmpeg profile for channel ${stream.name}`, this.prefix, '[starter]');
            return;
        } else {
            if (stream.isActive)
                this.runningStreams.push(new FfmpegEngineService(this.logger, stream, profileParams, this.analyser.eventPipe, this.streamOptions))
            else this.logger.info(`${stream.name} is not active`, this.prefix, '[starter]')
        }
    }

    private async profileLoader(): Promise<Profile[]> {
        this.logger.debug(`start profile loader`, this.prefix, '[profileLoader]');
        try {
            let profiles = await this.db.storage.getData('/profiles')
            if (!Array.isArray(profiles)) {
                this.logger.error(`invalid profiles. Create empty one`, this.prefix, '[profileLoader]')

            }
            return profiles;
        } catch (error) {
            this.logger.error(error, this.prefix, '[profileLoader]');
            return [];
        }

    }
    /**
     * Изменить приобритет на первый у источника какого-то канала.
     * @param uri 
     * @param number 
     */
    public async topUriPriority(number: number, uri: string): Promise<boolean> {
        this.logger.debug(`set stream ${number}, input uri ${uri} to top`, this.prefix, '[topUriPriority]')
        let curStream: Stream = await this.findStream(number);
        if (!curStream) {
            this.logger.error(`stream ${number} not found in DB!`, this.prefix, '[topUriPriority]')
            return false;
        }
        let index = curStream.inputs.findIndex(r => r.uri == uri);
        if (index == -1) {
            this.logger.warn(`${uri} for stream ${number} - not found`, this.prefix, '[topUriPriority]')
            return false
        }
        let input = curStream.inputs.splice(index, 1);
        curStream.inputs.unshift(input[0]);
        // Пересчитать priority
        let i = 1;
        curStream.inputs.forEach(input => {
            input.priority = i;
            i++;
        })
        return true;
    }
    public async delay(ms: number) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    public validateStream(stream: Stream) {
        let checkRes = {
            isValid: true,
            message: ''
        }
        if (!stream.name) {
            checkRes.message = "Не задано имя потока. \n";
            checkRes.isValid = false;
        }
        if (!stream.number) {
            checkRes.message += "Не задан номер потока. \n";
            checkRes.isValid = false;
        }
        if (isNaN(Number(stream.number))) {
            checkRes.message += "Не корректный номер потока. Укажите число. \n";
            checkRes.isValid = false;
        } else if (Number(stream.number) < 0) {
            checkRes.message += "Нужно указать число больше нуля. \n";
            checkRes.isValid = false;
        }

        if (!stream.output) {
            checkRes.message += "Не задан URL выходного потока. \n";
            checkRes.isValid = false;
        }
        if (!stream.ffmpegProfile) {
            checkRes.message += "Не выбран ffmpeg профиль \n";
            checkRes.isValid = false;
        }
        if (stream.inputs.length == 0) {
            checkRes.message += "Не добавлен ни один источник. \n";
            checkRes.isValid = false;
        }
        return checkRes;
    }
}
