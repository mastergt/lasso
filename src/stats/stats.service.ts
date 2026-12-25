import { Injectable } from '@nestjs/common';
import { execFile } from 'child_process';
import { LoggerService } from '../logger/logger.service';

type GpuRow = (number | string)[];
const columns = [
  'gpu',
  'pwr',
  'gtemp',
  'sm',
  'mem',
  'enc',
  'dec',
  'rxpci',
  'txpci',
];

function parseCsv(stdout: string): GpuRow[] {
  const rows: GpuRow[] = [];
  let indices: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cells = line
      .replace(/^\s*#/, '')
      .split(',')
      .map((cell) => cell.trim().toLowerCase());
    if (cells[0] === 'gpu') indices = columns.map((key) => cells.indexOf(key));
    if (!indices.length || !/^\d+$/.test(cells[0])) continue;
    rows.push(
      indices.map((i) =>
        /^\d+(\.\d+)?$/.test(cells[i]) ? Number(cells[i]) : '—',
      ),
    );
  }
  return rows;
}

@Injectable()
export class StatsService {
  constructor(private readonly logger: LoggerService) {}

  async getStats(): Promise<GpuRow[]> {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          'nvidia-smi',
          ['dmon', '-s', 'put', '--format', 'csv', '-c', '1'],
          {
            shell: false,
            timeout: 5000,
            killSignal: 'SIGKILL',
            maxBuffer: 256 * 1024,
          },
          (error, output) => (error ? reject(error) : resolve(output)),
        );
      });
      return parseCsv(stdout);
    } catch (error) {
      this.logger.warn(
        `nvidia-smi: ${error.code || 'unavailable'}`,
        '[StatsService]',
      );
      return [];
    }
  }
}
