import { Injectable } from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { StreamsService } from '../streams/streams.service';
import { DbService } from '../db/db.service';
import {
  RefreshStreams,
  validInterval,
  reserveFor,
} from '../options/options.interface';
import { AnalyserService } from '../streams/analyser.service';
import { EventsService } from '../events/events.service';
import { Stream } from '../streams/stream.interface';
import { utcTime } from '../streams/switch-time';

@Injectable()
export class SchedulerService {
  private readonly prefix = '[ShedulerService]';
  private timer?: NodeJS.Timeout;
  private intervalMs = 0;
  private running = false;
  private configured = false;
  private closing = false;
  private readonly switches = new Map<number, NodeJS.Timeout>();
  private restoredAt = Date.now();
  private revision = 0;
  get isReady() {
    return (
      !this.closing &&
      this.configured &&
      this.revision > 0 &&
      (!this.intervalMs || this.running || !!this.timer)
    );
  }
  constructor(
    private readonly logger: LoggerService,
    private readonly service: StreamsService,
    private readonly db: DbService,
    private readonly analyzeService: AnalyserService,
    private readonly eventsService: EventsService,
  ) {
    this.db.isDbReady.once('yes', this.ready);
    this.eventsService.eventPipe.on('inputCheckFfprobe', this.configure);
    this.eventsService.eventPipe.on('updateStream', this.register);
    this.eventsService.eventPipe.on('streamDeleted', this.remove);
    this.eventsService.eventPipe.on('configurationReplaced', this.restore);
  }
  private readonly ready = () => {
    void this.db.mutations
      .run(async () => {
        const streams = await this.service.findAllStreams();
        if (!this.closing) this.restore(streams);
      })
      .catch((error) => this.logger.error(error, this.prefix));
    this.db.storage
      .getData('/settings')
      .then((settings) => {
        if (!this.configured && !this.closing)
          this.configure(settings?.refreshStreams);
      })
      .catch((error) => this.logger.error(error, this.prefix));
  };
  private readonly configure = (data?: RefreshStreams) => {
    this.configured = true;
    clearTimeout(this.timer);
    const minutes = Number(data?.interval);
    this.intervalMs =
      data?.enabled === true && validInterval(minutes) ? minutes * 60000 : 0;
    if (!this.running) this.schedule(this.intervalMs);
  };
  onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
    this.db.isDbReady.off('yes', this.ready);
    this.eventsService.eventPipe.off('inputCheckFfprobe', this.configure);
    this.eventsService.eventPipe.off('updateStream', this.register);
    this.eventsService.eventPipe.off('streamDeleted', this.remove);
    this.eventsService.eventPipe.off('configurationReplaced', this.restore);
    for (const id of this.switches.keys()) this.remove(id);
  }
  private schedule(remaining: number) {
    if (this.closing || !remaining) return;
    // Верхняя граница setTimeout меньше 86 400 минут.
    const delay = Math.min(remaining, 2147483647);
    this.timer = setTimeout(() => {
      if (remaining > delay) this.schedule(remaining - delay);
      else void this.sweep();
    }, delay);
  }
  private async sweep() {
    if (this.running || this.closing || !this.intervalMs) return;
    this.running = true;
    try {
      const revision = this.revision;
      const streams = await this.service.findAllStreams();
      if (this.closing || !this.intervalMs || revision !== this.revision)
        return;
      const settings = await this.db.storage
        .getData('/settings')
        .catch(() => undefined);
      const results = await Promise.allSettled(
        streams
          .filter(
            (s) =>
              !s.isActive || !reserveFor(settings?.reserveQuality, s.number),
          )
          .map((stream) => this.analyzeService.checkStream(stream)),
      );
      for (const result of results) {
        if (result.status === 'rejected')
          this.logger.error(result.reason, this.prefix);
      }
    } catch (error) {
      this.logger.error(error, this.prefix);
    } finally {
      this.running = false;
      this.schedule(this.intervalMs);
    }
  }
  private readonly remove = (number: number) => {
    clearTimeout(this.switches.get(number));
    this.switches.delete(number);
  };
  private readonly restore = (streams: Stream[]) => {
    this.revision++;
    this.restoredAt = Date.now();
    for (const id of this.switches.keys()) this.remove(id);
    streams.forEach(this.register);
  };
  // На поток нужен только ближайший таймер. После записи результата
  // updateStream выберет следующее ещё не исполненное задание.
  private readonly register = (stream: Stream) => {
    const number = Number(stream.number);
    this.remove(number);
    if (this.closing) return;
    const next = stream.inputs
      ?.filter(
        (i) =>
          i.scheduled &&
          !i.scheduled.status &&
          Number.isFinite(utcTime(i.scheduled.at)),
      )
      .sort((a, b) => utcTime(a.scheduled.at) - utcTime(b.scheduled.at))[0];
    if (!next) return;
    const at = next.scheduled.at;
    const due = utcTime(at);
    const arm = (delay: number) => {
      const timer = setTimeout(
        () => {
          if (this.closing || this.switches.get(number) !== timer) return;
          if (Date.now() < due) return arm(due - Date.now());
          this.service
            .executeSwitch(number, next.uri, at, due <= this.restoredAt)
            .then((result) => {
              if (
                result === false &&
                !this.closing &&
                this.switches.get(number) === timer
              )
                return arm(1000);
              if (this.switches.get(number) === timer)
                this.switches.delete(number);
            })
            .catch((error) => {
              this.logger.error(error, this.prefix);
              if (!this.closing && this.switches.get(number) === timer)
                arm(10000);
            });
        },
        Math.min(Math.max(0, delay), 2147483647),
      );
      this.switches.set(number, timer);
    };
    arm(due - Date.now());
  };
}
