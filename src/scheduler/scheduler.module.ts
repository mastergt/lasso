import { Module } from '@nestjs/common';
import { SchedulerService } from './scheduler.service';
import { SchedulerController } from './scheduler.controller';
import { StreamsModule } from '../streams/streams.module';
import { OptionsModule } from '../options/options.module';

@Module({
  imports: [StreamsModule, OptionsModule],
  providers: [SchedulerService],
  controllers: [SchedulerController],
  exports: [SchedulerService],
})
export class ShedulerModule {}
