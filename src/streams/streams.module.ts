import { Module } from '@nestjs/common';
import { MediaMonitor, QualityController } from './media-monitor';
import { QualityHistory } from './quality-history';
import { MonitoringController } from './monitoring.controller';
import { HttpStreamer } from './http-streamer';
import { HttpStreamerController } from './http-streamer.controller';
import { StreamsService } from './streams.service';
import { StreamsController } from './streams.controller';
import { ProfilesModule } from '../profiles/profiles.module';
import { EventsGateway } from './events.gateway';
import { AnalyserService } from './analyser.service';
import { OptionsModule } from '../options/options.module';
import { CommandJournal, JournalController } from './command-journal';

@Module({
  imports: [ProfilesModule, OptionsModule],
  providers: [
    QualityHistory,
    MediaMonitor,
    StreamsService,
    EventsGateway,
    AnalyserService,
    CommandJournal,
    HttpStreamer,
  ],
  controllers: [
    StreamsController,
    JournalController,
    HttpStreamerController,
    QualityController,
    MonitoringController,
  ],
  exports: [StreamsService, AnalyserService, CommandJournal],
})
export class StreamsModule {}
