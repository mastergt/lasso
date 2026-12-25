import { Controller, Get, Render, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { View } from '../auth/access';
import { OperationsService } from './operations';
import { StatsService } from './stats.service';

@Controller('stats')
@UseGuards(AuthGuard)
export class StatsController {
  constructor(
    private readonly service: StatsService,
    private readonly operations: OperationsService,
  ) {}

  @View()
  @Get('metrics')
  metrics() {
    return this.operations.metrics();
  }

  @View()
  @Render('stats')
  @Get()
  async renderStats() {
    const [stats, metrics] = await Promise.all([
      this.service.getStats(),
      this.metrics(),
    ]);
    return {
      stats,
      metrics,
      isFound: stats.length > 0,
      progress: metrics.streams.map((s) => ({
        ...s,
        time: s.lastProgressTime
          ? new Date(s.lastProgressTime * 1000).toISOString()
          : '—',
      })),
    };
  }
}
