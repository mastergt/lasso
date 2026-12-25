import { Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service';
import { JwtPayload } from '../auth/auth.interface';
import { CommandJournal } from '../streams/command-journal';
import { StreamsService } from '../streams/streams.service';
import { FfmpegStats, FrontStream } from '../streams/stream.interface';
import * as moment from 'moment';

@Injectable()
export class WebService {
  constructor(
    private readonly db: DbService,
    private readonly streamService: StreamsService,
    private readonly journal: CommandJournal,
  ) {}

  async startAllStreams(actor: JwtPayload) {
    for (const stream of await this.streamService.findAllStreams()) {
      if (!this.streamService.findRunningStream(stream.number))
        await this.journal.execute(actor, stream.number, 'start', 'bulk');
    }
  }

  async stopAllStreams(actor: JwtPayload) {
    for (const stream of await this.streamService.findAllStreams()) {
      if (
        stream.isActive ||
        this.streamService.findRunningStream(stream.number)
      )
        await this.journal.execute(actor, stream.number, 'stop', 'bulk');
    }
  }

  async makeFrontStreamList(): Promise<FrontStream[]> {
    const streams = await this.streamService.findAllStreams();
    return streams.map((stream) => {
      const stats = this.streamService.findRunningStream(stream.number)?.stats;
      const ffmpegStats: FfmpegStats = stats
        ? {
            ...stats,
            lastStartTimePretty: stats.lastStartTime
              ? moment.unix(stats.lastStartTime).format('DD.MM.YYYY HH:mm:ss')
              : '',
            lastWorkTimePretty: stats.isRunning
              ? moment.unix(stats.lastStartTime).fromNow(true)
              : '',
          }
        : {
            number: stream.number,
            currentUri: '',
            inputNumber: 0,
            isRunning: false,
            status: 'Остановлен',
          };
      return {
        ...stream,
        ffmpegStats,
        httpMetrics: this.streamService.httpMetrics(stream.number),
      };
    });
  }

  async rewriteConfig(data: Buffer) {
    await this.streamService.importConfiguration(data);
    return true;
  }

  async backupConfig() {
    return Buffer.from(
      JSON.stringify(await this.db.storage.getData('/'), null, 2),
    );
  }
}
