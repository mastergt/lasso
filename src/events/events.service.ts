import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'stream';

// глобальная шина событий для всего приложения.
@Injectable()
export class EventsService {
  public readonly eventPipe = new EventEmitter();
}
