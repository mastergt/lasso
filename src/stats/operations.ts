import {
  Controller,
  Get,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { DbService } from '../db/db.service';
import { SchedulerService } from '../scheduler/scheduler.service';
import { AnalyserService } from '../streams/analyser.service';
import { StreamsService } from '../streams/streams.service';

@Injectable()
export class OperationsService {
  constructor(
    private readonly db: DbService,
    private readonly streams: StreamsService,
    private readonly analyser: AnalyserService,
    private readonly scheduler: SchedulerService,
  ) {}

  async ready() {
    return (
      this.scheduler.isReady &&
      this.streams.isReady &&
      (await this.db.storage.ready())
    );
  }

  async metrics() {
    const streams = (await this.streams.findAllOnlineStreams()).map(
      ({ stats }) => ({
        number: stats.number,
        state: stats.state,
        lastProgressTime: stats.lastProgressTime ?? null,
      }),
    );
    return {
      running: streams.filter((s) => s.state === 'running').length,
      errors: streams.filter((s) => s.state === 'error').length,
      saveErrors: this.db.storage.saveErrors,
      ...this.analyser.metrics,
      streams,
    };
  }
}

@Controller('health')
export class HealthController {
  constructor(private readonly operations: OperationsService) {}
  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Public()
  @Get('ready')
  async ready() {
    if (!(await this.operations.ready()))
      throw new ServiceUnavailableException('not ready');
    return { status: 'ok' };
  }
}
