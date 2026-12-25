import { Module } from '@nestjs/common';
import { StatsService } from './stats.service';
import { StatsController } from './stats.controller';
import { StreamsModule } from '../streams/streams.module';
import { ShedulerModule } from '../scheduler/scheduler.module';
import { HealthController, OperationsService } from './operations';

@Module({
  imports: [StreamsModule, ShedulerModule],
  providers: [StatsService, OperationsService],
  controllers: [StatsController, HealthController],
})
export class StatsModule {}
