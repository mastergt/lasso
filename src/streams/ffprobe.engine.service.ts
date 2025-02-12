import { spawn } from 'child_process';
const { exec } = require('node:child_process');
import { Stream, Ffmpeg, FfprobeResult } from './stream.interface';
import { LoggerService } from '../logger/logger.service';
import { EventEmitter } from 'stream';
import * as moment from 'moment';
const controller = new AbortController();
const { signal } = controller;
import { ProcessService } from './process.engine.service'
/**
 * Задача данного класса - проверять переденные URL на предмет наличия потока.
 */
export class FfprobeEngineService {
    private prefix = '[FfprobeEngineService]'
    private ffprocess: any;
    private pid: number;
    public readonly events = new EventEmitter();
    constructor(
        private readonly logger: LoggerService,
        public readonly uri: string,

    ) {
        this.start()
    }

    public async start() {
        this.logger.info(`start probe uri: ${this.uri}`, this.prefix, '[start]')
        this.ffprocess = exec(`ffprobe -hide_banner -timeout 5000000 ${this.uri}`, {
            signal,
            timeout: 30000,
            killSignal: 'SIGKILL'
        }, (error, stdout, stderr) => this.collector(error, stdout, stderr));
        this.pid = this.ffprocess.pid + 1;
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
    private collector(error, stdout, stderr) {
        this.ffprobeWorkParser(stderr.toString());

    }
    private async ffprobeWorkParser(data: string) {
        let arr = data.split(/\n/);
        let result: FfprobeResult = { isSuccess: false, data: [] }
        arr.forEach(el => {
            if (/Stream/.test(el)) {
                result.isSuccess = true;
                result.data.push(el)
            }
        });
        this.events.emit('finish', result);
        try {
            // Вот тут бы проверку на предмет существования процесса.
            //TEST
            let obj = new ProcessService(this.logger)
            let data: string = await obj.collect(String(this.pid))
            if (/ffprobe/.test(data)) {
                this.logger.warn(`need to kill ffprobe process!`)
                process.kill(this.pid);
            }
            this.logger.trace(data, this.prefix, '[ffprobeWorkParser]');

        } catch (error) {
            this.logger.debug(error, this.prefix);
        }

    }
}