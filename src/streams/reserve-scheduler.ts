import { Injectable, Logger } from '@nestjs/common';
import { EventsService } from '../events/events.service';
import {
  ReserveQuality,
  validReserveQuality,
} from '../options/options.interface';
import { OptionsService } from '../options/options.service';
import { diagnosticId, InputDiagnostics } from './input-diagnostics';
import { StreamsService } from './streams.service';

@Injectable()
export class ReserveScheduler {
  private readonly log = new Logger(ReserveScheduler.name);
  private timer?: NodeJS.Timeout;
  private revision = 0;
  constructor(
    private streams: StreamsService,
    private checks: InputDiagnostics,
    private options: OptionsService,
    private events: EventsService,
  ) {
    events.eventPipe.on('reserveQuality', this.configure);
  }
  async onApplicationBootstrap() {
    const settings = await this.options.getOptions();
    if (!this.revision) this.configure(settings?.reserveQuality);
  }
  onModuleDestroy() {
    this.events.eventPipe.off('reserveQuality', this.configure);
    this.configure();
  }
  private configure = (settings?: ReserveQuality) => {
    const revision = ++this.revision;
    clearTimeout(this.timer);
    this.checks.cancelAutomatic();
    if (!settings?.enabled || !validReserveQuality(settings)) return;
    const schedule = (delay: number) => {
      if (revision !== this.revision) return;
      this.timer = setTimeout(() => {
        void this.sweep(settings, revision)
          .catch(() => this.log.warn('Не удалось завершить проверку резервов'))
          .finally(() => schedule(settings.interval * 60000));
      }, delay);
      this.timer.unref();
    };
    schedule(10000);
  };
  private async sweep(settings: ReserveQuality, revision: number) {
    const configured = await this.streams.findAllStreams();
    const seen = new Set<string>();
    for (const stream of configured) {
      if (!settings.channels.includes(stream.number) || !stream.isActive)
        continue;
      for (const input of stream.inputs) {
        if (revision !== this.revision) return;
        if (!input.isActive || seen.has(input.uri)) continue;
        const id = diagnosticId(stream.number, input);
        // Earlier checks can take minutes. Re-read the configuration and live
        // selection just before opening each individual connection.
        const current = await this.streams.findStream(stream.number);
        const online = await this.streams.findAllOnlineStreams();
        if (revision !== this.revision) return;
        if (
          !current?.isActive ||
          !this.streams.findRunningStream(stream.number)?.stats.isRunning ||
          online.some(
            (engine) => engine.stats.processAlive && engine.uri === input.uri,
          )
        )
          continue;
        try {
          const completed = this.checks.start(current, id, settings);
          seen.add(input.uri);
          await completed;
        } catch {
          this.log.warn(
            `Пропуск проверки резерва: канал ${stream.number}, вход ${input.priority}`,
          );
        }
      }
    }
  }
}
