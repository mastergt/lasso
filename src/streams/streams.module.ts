import { Module } from '@nestjs/common';
import { StreamsService } from './streams.service';
import { StreamsController } from './streams.controller';
import { ProfilesModule } from '../profiles/profiles.module';
import { EventsGateway } from './events.gateway';
import { AnalyserService } from './analyser.service';
import { OptionsModule } from '../options/options.module';
import { CommandJournal, JournalController } from './command-journal';

@Module({
  imports: [ProfilesModule, OptionsModule],
  providers: [StreamsService, EventsGateway, AnalyserService, CommandJournal],
  controllers: [StreamsController, JournalController],
  exports: [StreamsService, AnalyserService, CommandJournal],
})
export class StreamsModule {}
