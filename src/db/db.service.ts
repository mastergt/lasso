import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';
import { resolve } from 'path';
import { ConfigService } from '../config/config.service';
import { LoggerService } from '../logger/logger.service';
import { MediaPolicy } from '../streams/media-policy';
import { JsonStore } from './json-store';
import { MutationQueue } from './mutation-queue';

@Injectable()
export class DbService {
  readonly isDbReady = new EventEmitter();
  readonly mutations = new MutationQueue();
  readonly storage: JsonStore;

  constructor(
    private readonly logger: LoggerService,
    config: ConfigService,
  ) {
    this.storage = new JsonStore(
      resolve('db.json'),
      new MediaPolicy(config),
      config.get('allowLegacyPasswords') !== 'false',
    );
  }

  async onModuleInit() {
    try {
      await this.storage.initialize();
    } catch (error) {
      this.logger.error(
        `Не удалось открыть db.json: ${error.code || error.message}`,
        '[DbService]',
      );
      throw error;
    }
  }

  onApplicationBootstrap() {
    this.isDbReady.emit('yes');
  }
}
