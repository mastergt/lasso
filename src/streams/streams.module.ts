import { Module } from '@nestjs/common';
import { StreamsService } from './streams.service';
import { StreamsController } from './streams.controller';
import { ProfilesModule } from '../profiles/profiles.module';
import { EventsGateway } from './events.gateway';
import { AnalyserService } from './analyser.service';
import { OptionsModule } from '../options/options.module';

@Module({
    imports: [
        ProfilesModule,
        OptionsModule
    ],
    providers: [
        StreamsService,
        EventsGateway,
        AnalyserService
    ],
    controllers: [StreamsController],
    exports: [
        StreamsService,
        AnalyserService
    ]
})
export class StreamsModule { }
