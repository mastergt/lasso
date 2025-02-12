import { Module } from '@nestjs/common';
import { StreamsService } from './streams.service';
import { StreamsController } from './streams.controller';
import { ProfilesModule } from '../profiles/profiles.module';
import { EventsGateway } from './events.gateway';
import { AnalyserService } from './analyser.service';

@Module({
    imports: [ProfilesModule],
    providers: [
        StreamsService,
        EventsGateway,
        AnalyserService
    ],
    controllers: [StreamsController],
    exports: [
        StreamsService
    ]
})
export class StreamsModule { }
