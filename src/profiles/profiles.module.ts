import { Module } from '@nestjs/common';
import { ProfilesController } from './profiles.controller';
import { ProfilesService } from './profiles.service';
import { MediaPolicy } from '../streams/media-policy';

@Module({
  controllers: [ProfilesController],
  providers: [ProfilesService, MediaPolicy],
  exports: [ProfilesService, MediaPolicy],
})
export class ProfilesModule {}
