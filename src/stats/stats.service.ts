import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { resolve } from 'path';
import { rejects } from 'assert';
const { exec } = require('child_process');

@Injectable()
export class StatsService {
    private readonly prefix = '[StatsService]'
    constructor(
        private readonly logger: LoggerService
    ) { }
    public async getStats(): Promise<Array<any>> {
        let rows: any[] = [];
        let rawStats = await this.execNvidiaSmi();
        let arr = rawStats.split(/\n/);
        this.logger.debug(`arr length -${arr.length}`, this.prefix, '[getStats]');
        if (arr.length < 3) {
            this.logger.error(`unknown nvidia-smi output`, this.prefix, '[getStats]')
            return [];
        }
        arr.splice(0, 2);
        arr.forEach(row => {
            let digits = row.split(',').map(el => {
                if (!isNaN(Number(el))) return Number(el);
            })
            digits.splice(8, 2);
            digits = digits.filter(el => el >= 0)
            if (digits.length == 9) rows.push(digits);
        })
        return rows;
    }
    /**
     * u - utilisation, p - power (temperature), t - pcie bus (tx rx),
     * @param param 
     * @returns 
     */
    private async execNvidiaSmi(): Promise<string> {
        return new Promise((resolve, reject) => {
            exec(`nvidia-smi dmon -s  put --format csv -c 1`, (err, stdout, stderr) => {
                if (err) {
                    this.logger.error(err, this.prefix, '[execNvidiaSmi]')
                    resolve(err);
                }
                resolve(stdout);
            });
        })

    }
}
