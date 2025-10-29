import { spawn } from 'child_process';
const { exec } = require('node:child_process');
import { Stream, Ffmpeg, FfprobeResult } from './stream.interface';
import { LoggerService } from '../logger/logger.service';
import { EventEmitter } from 'stream';
import * as moment from 'moment';
const controller = new AbortController();
const { signal } = controller;
/**
 * Задача данного класса - просто вызывать cmdline ps для проверки существования
 * процесса с указанными параметрами.
 */
export class ProcessService {
    private prefix = '[ProcessService]'
    private process;
    public readonly events = new EventEmitter();
    constructor(
        private readonly logger: LoggerService,
    ) { }

    public async collect(filter: string): Promise<string> {
        return new Promise(resolve => {
            let globalData = '';
            this.logger.info(`start find process by filter: ${filter}`, this.prefix, '[collect]')
            const ps = spawn(`ps`, ['axf']);
            const grep = spawn('grep', [filter]);
            ps.stdout.on('data', (data) => {
                grep.stdin.write(data);
            });

            ps.stderr.on('data', (data) => {
                this.logger.error(`ps stderr: ${data}`, this.prefix);
            });

            ps.on('close', (code) => {
                if (code !== 0) {
                    this.logger.info(`ps process exited with code ${code}`, this.prefix);
                }
                grep.stdin.end();
            });

            grep.stdout.on('data', (data) => {
                globalData = globalData + data.toString()
            });

            grep.stderr.on('data', (data) => {
                this.logger.error(`grep stderr: ${data}`, this.prefix);
            });

            grep.on('close', (code) => {
                if (code !== 0) {
                    this.logger.info(`grep process exited with code ${code}`, this.prefix);
                }
                this.logger.info(` find process by filter result: ${globalData}`, this.prefix, '[collect]')
                resolve(globalData);
            });
        })

    }
}