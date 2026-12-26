import { Injectable, Logger } from '@nestjs/common';
import { EventsService } from '../events/events.service';
import {
  ReserveQuality,
  validReserveQuality,
  reserveFor,
} from '../options/options.interface';
import { OptionsService } from '../options/options.service';
import { diagnosticId, InputDiagnostics } from './input-diagnostics';
import { StreamsService } from './streams.service';
import { MediaMonitor } from './media-monitor';
import { CommandJournal } from './command-journal';
import type { Point } from './quality-history';

// Missing diagnostics must never trigger a switch. Require ten consecutive
// fresh measurements of a physically present but degraded output.
export function degraded(points: Point[] | undefined, now: number) {
  const recent = points?.slice(-10);
  return (
    recent?.length === 10 &&
    now - recent[9].at < 2500 &&
    now >= recent[9].at &&
    recent.every(
      (p, i) =>
        p.bps > 0 &&
        !p.dropped &&
        (!i ||
          (p.at - recent[i - 1].at >= 500 &&
            p.at - recent[i - 1].at <= 1800)) &&
        [
          'Ошибки MPEG-TS',
          'Нет данных дорожки',
          'Нет PAT/PMT',
          'Нет PCR',
          'Скремблирование',
        ].includes(p.state),
    )
  );
}

@Injectable()
export class ReserveScheduler {
  private readonly log = new Logger(ReserveScheduler.name);
  private timer?: NodeJS.Timeout;
  private revision = 0;
  private confirmed = new Map<number, symbol>();
  private readonly policies = new Map<number, symbol>();
  private readonly reset = (number: number) => {
    this.confirmed.delete(number);
    this.policies.delete(number);
  };
  constructor(
    private streams: StreamsService,
    private checks: InputDiagnostics,
    private options: OptionsService,
    private events: EventsService,
    private media: MediaMonitor,
    private journal: CommandJournal,
  ) {
    events.eventPipe.on('reserveQuality', this.configure);
    events.eventPipe.on('automationChanged', this.reset);
    events.eventPipe.on('streamDeleted', this.reset);
  }
  async onApplicationBootstrap() {
    const settings = await this.options.getOptions();
    if (!this.revision) this.configure(settings?.reserveQuality);
  }
  onModuleDestroy() {
    this.events.eventPipe.off('reserveQuality', this.configure);
    this.events.eventPipe.off('automationChanged', this.reset);
    this.events.eventPipe.off('streamDeleted', this.reset);
    this.configure();
  }
  private configure = (settings?: ReserveQuality) => {
    const revision = ++this.revision;
    this.confirmed.clear();
    this.policies.clear();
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
      if (revision !== this.revision) return;
      const previous = this.confirmed.get(stream.number);
      this.confirmed.delete(stream.number);
      const profile = reserveFor(settings, stream.number);
      if (!profile || !stream.isActive) continue;
      const preferred = stream.automation?.preferredUri;
      const policyToken = Symbol();
      this.policies.set(stream.number, policyToken);
      const candidates = [...stream.inputs].sort(
        (a, b) =>
          Number(b.uri === preferred) - Number(a.uri === preferred) ||
          a.priority - b.priority,
      );
      for (const input of candidates) {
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
          const engine = this.streams.findRunningStream(stream.number);
          const session = engine.session;
          const policy = current.automation;
          const completed = this.checks.start(current, id, profile.settings);
          seen.add(input.uri);
          await completed;
          if (revision !== this.revision) return;
          if (
            profile.mode === 'observe' ||
            !policy ||
            policy.paused ||
            engine.session !== session ||
            this.policies.get(stream.number) !== policyToken
          )
            continue;
          const result = this.checks
            .list(stream.number)
            .find((r) => r.id === id);
          if (!result?.automatic || !result.eligible) continue;
          const returning = input.uri === policy.preferredUri;
          if (returning) {
            this.confirmed.set(stream.number, session);
            if (previous !== session) {
              result.decision = 'Возврат: первая успешная проверка из двух';
              continue;
            }
          } else if (
            profile.mode !== 'channel' ||
            !policy.failover ||
            !result.samples
          )
            continue;
          if (engine.stableFor < 120000) {
            result.decision = 'Ожидание двух минут работы текущего входа';
            continue;
          }
          const reason = returning ? 'return' : 'quality';
          const valid = () => {
            if (
              revision !== this.revision ||
              this.policies.get(stream.number) !== policyToken ||
              Date.now() - result.finished >= 5000 ||
              !this.checks.list(stream.number).includes(result)
            )
              return false;
            if (returning) return true;
            const output = this.media.snapshot(stream.number);
            return (
              output.online &&
              !!output.current &&
              degraded(output.points, Date.now())
            );
          };
          if (!valid()) continue;
          const accepted = await this.streams.automaticSwitch(
            stream.number,
            session,
            input.uri,
            reason,
            result.started,
            valid,
          );
          if (accepted !== undefined) {
            result.decision = accepted
              ? returning
                ? 'Запрошен возврат'
                : 'Запрошен переход на резерв'
              : 'Переключение не выполнено';
            await this.journal.automatic(
              stream.number,
              stream.name,
              input.priority,
              reason,
              accepted,
            );
            if (accepted) break;
          }
        } catch {
          this.log.warn(
            `Пропуск проверки резерва: канал ${stream.number}, вход ${input.priority}`,
          );
        }
      }
    }
  }
}
