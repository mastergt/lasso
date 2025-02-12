import { Module } from '@nestjs/common';
import { SchedulerService } from './scheduler.service';
import { StreamsModule } from '../streams/streams.module';

@Module({
    imports: [StreamsModule],
    providers: [SchedulerService]
})
export class ShedulerModule { }
