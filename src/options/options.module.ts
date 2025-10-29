import { Module } from '@nestjs/common';
import { OptionsController } from './options.controller';
import { OptionsService } from './options.service';
import { StreamsModule } from '../streams/streams.module';

@Module({
    controllers: [OptionsController],
    providers: [OptionsService],
    exports: [
        OptionsService
    ]
})
export class OptionsModule { }
