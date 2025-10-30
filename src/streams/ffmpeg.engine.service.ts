import { spawn } from 'child_process';
import { Stream, Ffmpeg, FfmpegStreamLog, StreamOptions } from './stream.interface';
import { LoggerService } from '../logger/logger.service';
import { EventEmitter } from 'stream';
import * as moment from 'moment';
import { kill } from 'process';
import { Profile } from '../profiles/profiles.interface';
import { ProcessService } from './process.engine.service';
import { clear } from 'console';
export class FfmpegEngineService {
    private prefix = '[FfmpegEngineService]'
    public stats: Ffmpeg = {
        restartCount: 0,
        frame: 0,
        errorCount: 0,
        isAlerted: false
    } as Ffmpeg
    private stream: any;
    private c: any;
    private waitBetweenRestart: number = 1000;
    private currentUri: string;
    private _inputNumber: number = 0;
    private _timeoutLog;
    public readonly events = new EventEmitter();
    public lastlog: string[] = [];
    private counter: number = 0;
    constructor(
        private readonly logger: LoggerService,
        public readonly params: Stream,
        private readonly profile: Profile,
        private readonly analyserPipe: EventEmitter, // сюда -> льём данные о событиях на потоке. Пока - всё.
        public readonly streamOptions: StreamOptions
    ) {

        this.start()
        this.prefix = this.prefix + `[${params.name}]`
        this.events.on('log', log => {
            if (this.lastlog.length > 100) {
                this.lastlog.shift();
            }
            this.lastlog.push(log);
        })
        // При обнаружении циклических рестартов - пробуем сменить источник.Или хотя бы - замедлить скорость запросов.
        this.analyserPipe.on('cycleRestart', data => {
            if (this.params.number == data.stream) {
                this.logger.debug(`cycle restart detected on this stream! ${data.stream}`, this.prefix, '[constructor]');
                let otherInputs = this.params.inputs.filter(stream => stream.uri != this.currentUri).sort((a, b) => a.priority - b.priority);;
                if (otherInputs.length == 0) {
                    this.logger.info(`no another sources for stream ${this.params.number}`, this.prefix, '[cycleRestart]');
                    this.waitBetweenRestart = 10000; // Увеличиваем время между попытками до 10 секунд.
                } else {
                    let currentStream = this.params.inputs.find(input => input.uri == this.currentUri);
                    this.analyserPipe.emit('updateStream', { stream: data.stream, uri: this.currentUri, isBroken: true });
                    currentStream.isBroken = true;
                    this.analyserPipe.emit('streamUpdate', { stream: this.params.number, uri: this.currentUri })
                }

                /**
                 *  далее, тут может быть принято решение о переходе на другой поток.
                 *  И опционально: 
                 *      - через сколько рестартов (секунд) считать поток нерабочим
                 *      - возвращаться ли обратно на первичный поток после его восстановления. Если не возвращаться, то система будет 
                 *  со временем выходить на самый стабильный поток.
                 *      - если да, то через какое время.
                 *      
                 * Также нужно реазизовать чекера, который раз в N времени будет проверять сломанные потоки,
                 * а также раз в M времени - резервные потоки.
                 */

            }
        })
    }
    public get uri() {
        return this.currentUri
    }
    public get inputNumber() {
        return this._inputNumber
    }
    private async recovery() {
        this.logger.warn(`recovery stream ${this.params.name}`, this.prefix, '[recovery]')
        await new Promise(f => setTimeout(f, this.waitBetweenRestart));
        this.analyserPipe.emit('restart', { stream: this.stats.number, uri: this.currentUri })
        this.stats.restartCount++;
        this.start()
    }
    public async start() {
        this.logger.info(`start stream ${this.params.name}`, this.prefix, '[start]')
        // стартовый "гандикап" - т.е. сначала логи ffmpeg не анализируем. Пусть "прокашляется".
        this.counter = -50;
        this.stats.isAlerted = false;
        this.params.isActive = true;
        let isOutputAvail = await this.checkIfOutputAvail(this.params.output);
        if (!isOutputAvail) {
            this.logger.error(`dublicate ffmpeg process for output ${this.params.output}`);
            // Вот тут бы доработать.... Подумать что делать с существующем процессом.
            return this.stop();
        }
        if (!this.stats) this.stats = {} as Ffmpeg
        this.stats.number = this.params.number;
        this.stats.lastStartTime = moment().unix();
        this.stream = null;
        this.c = new AbortController();
        const { signal } = this.c;
        let filteredInputs = this.params.inputs.filter(el => el.isActive && !el.isBroken).sort((a, b) => a.priority - b.priority);
        if (filteredInputs.length == 0) {
            this.logger.warn(`no avail input! Cant start streaming`, this.prefix, '[start]');
            return;
        }
        this.currentUri = filteredInputs[0].uri;
        this._inputNumber = filteredInputs[0].priority;
        let command = 'ffmpeg';
        if (this.profile.command) command = this.profile.command;
        this.stream = spawn(command, this.paramsParser(this.profile.params, [filteredInputs[0].uri, this.params.output]), {
            signal,
            shell: true
        })
        this.logger.debug(`start ffmpeg with pid ${this.stream.pid}`, this.prefix);
        if (this.stream) if (this.stream.pid) {
            this.stats.pid = this.stream.pid + 1;
        }
        this.heartbeat();
        // В этом обновлении - пока отключить. Потом - подумать.
        // this.rearmTimeout();

    }
    /**
     * Внимание! Согласно документации spawn создает свой процесс, а запущенный внутри него с опцией shell: true - 
     * создаёт свой. Согласно документации spawn.kill()  убивает лишь первичный процесс spawn, а вторичный работает и дальше.
     * опция detach - не помогает.
     * Пока за основу взял то, что spawn создает процесс ffmpeg как pid самого процесса spawn +1.
     * Потому и вызываю обычный kill с параметром pid+1;
     * В будущем, возможно, потребуется дополнительные проверки, прежде чем убивать процесс.
     * @returns 
     */
    public async stop() {
        return new Promise(resolve => {
            this.params.isActive = false;
            if (!this.stream) {
                this.logger.warn(`stream already killed`, this.prefix);
                return;
            }
            let timeout = setTimeout(() => {
                this.logger.error(`something was wrong! not received sigkill`, this.prefix, this.params.number);
                return resolve(true)
            }, 3000)
            try {
                process.kill(this.stats.pid);
                this.stream.kill('SIGKILL');
                this.stream = null;
                this.events.once('close', data => {
                    this.logger.info(`stream properly closed`, this.prefix, this.params.number);
                    clearTimeout(timeout);
                    return resolve(true)
                })
            } catch (error) {
                this.logger.error(error, this.prefix, '[stop]');
                return resolve(true)
            }



        })

    }
    public async restart() {
        this.logger.info(`manual restart stream ${this.params.number}`, this.prefix, '[restart]')
        await this.stop();
        this.stats.restartCount = 0;
        await this.start();
    }
    private heartbeat() {
        if (!this.stream) {
            this.logger.warn(`cant start stream heartbeat! ${this.params.name}`, this.prefix, '[heartbeat]');
        }
        this.stream.stdout.on("data", data => {
            this.logger.debug(`stdout: ${data}`, this.prefix);
            this.events.emit('log', data.toString())
        });

        this.stream.stderr.on("data", data => {
            this.counter++;
            // Т.к. на каждый тик - высокая загрузка CPU, то сделать обработку лога черезстрочной. Раз в N строк.
            if (this.streamOptions.isFfmpegLogParse)
                if (this.counter == this.streamOptions.ffmpegLogParseInterval) {
                    this.counter = 0;
                    let parsedData = this.ffmpegWorkParser(data);
                    this.logger.trace(parsedData, this.prefix, '[stream.stderr]');
                    if (!parsedData.isParsed) {
                        this.stats.errorCount++;
                        if (this.stats.errorCount >= 2) this.alerter('many errors', data);
                    } else {
                        // this.stats.errorCount = 0;
                        if (this.stats.frame == parsedData.frame) {
                            this.alerter(`no increment frames.`, data);
                        }
                    }
                }
            // Сделать этот анализ опциональным. Грузит ЦП.
            // this.ffmpegWorkParser(data);
            // this.logger.trace(`stderr: ${data}`, this.prefix);
            // Пока - отключено.
            // this.rearmTimeout();
            this.stats.isRunning = true;
            this.events.emit('log', data.toString())
        });

        this.stream.on("error", error => {
            this.logger.error(`error: ${error.message}`, this.prefix);
            this.events.emit('log', error.toString())
        });

        this.stream.on("close", code => {
            this.logger.fatal(`child process exited with code ${code}`, this.prefix);
            this.stats.isRunning = false;
            this.stats.lastStopTime = moment().unix();
            this.events.emit('log', { name: this.params.name, number: this.params.number, log: 'close' })
            this.events.emit('close', true);
            if (this.params.isActive) this.recovery()
        });
    }
    private rearmTimeout() {
        if (this._timeoutLog) clearTimeout(this._timeoutLog);
        this._timeoutLog = setTimeout(() => this.timeoutStream, 30000);

    }
    // Действие, которое происходит тогда, когда ffmpeg слишком долги ничего не выдаёт в лог.
    private timeoutStream() {
        this.logger.warn(`time fired!`, this.prefix);
        this.events.emit('log', `timeout for stream ${this.currentUri}`);
        this.recovery()
    }
    private paramsParser(params: any[], vars: any[]) {
        let parsedArr = []
        for (let param of params) {
            if (/^{{.*}}$/.test(param)) {
                parsedArr.push(vars.shift())
                this.logger.warn(param, this.prefix)
                if (!param) {
                    this.logger.error(`missmatch param length`, this.prefix, '[paramsParser]')
                }
            } else parsedArr.push(param)
        }
        return parsedArr;
    }


    private ffmpegWorkParser(str: string) {
        let data: FfmpegStreamLog = { isParsed: false };
        if (!str) return;
        str = String(str);
        let regex = /\s*(frame)=\s*(\d*)\s*(fps)=\s*(\d*)\s*(q)=(\d*\.\d*)\s*(size)=\s*(\d*)(\D*)\s*(time)=(\d\d:\d\d:\d\d).*(bitrate)=(\d*)\D*\d*(\D*)\s(dup)=(\d*)\s(\D*)=(\d*)\s(speed)=\s*(\d*.*)x/;
        let arr = str.match(regex);
        if (!arr) return data;
        if (arr.length == 0) {
            this.logger.warn(`cant parse ffmpeg log. ${str}`, this.prefix, '[ffmpegWorkParser]');
            return data
        } else if (/^frame/.test(arr[1])) {
            data.isParsed = true;
            data.frame = Number(arr[2]);
            data.fps = Number(arr[4]);
            data.size = Number(arr[8]);
            data.time = arr[11];
            data.bitrate = Number(arr[13]);
            data.dup = Number(arr[16]);
            data.drop = Number(arr[18]);
            data.speed = Number(arr[20]);
            return data;
        }
    }
    private async delay(ms: number) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    private async checkIfOutputAvail(uri: string): Promise<boolean> {
        let obj = new ProcessService(this.logger)
        let data: string = await obj.collect(uri)
        if (/ffmpeg/.test(data)) {
            this.logger.trace(data, this.prefix, '[checkIfOutputAvail]');
            this.logger.warn(`process with same output already exist!`, this.prefix, '[checkIfOutputAvail]')
            return false
        }

        return true;
    }
    /**
     * Срабатывает, если вычислено, что с потоком что-то не так.
     */
    private alerter(message: string, data: string) {
        this.logger.warn(`${this.params.name} maybe  need to restart. ${message}`, this.prefix);
        this.logger.error(data, this.prefix, '[alerter]');
        this.stats.isAlerted = true;
    }
}