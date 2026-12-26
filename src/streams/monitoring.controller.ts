import { Controller, Get, Render } from '@nestjs/common';
import { View } from '../auth/access';
import { StreamsService } from './streams.service';
import { MediaMonitor, ChannelQuality } from './media-monitor';
import type { FfmpegStats } from './stream.interface';

const labels = {
  stopped: 'Остановлен',
  starting: 'Запускается',
  running: 'Работает',
  stopping: 'Останавливается',
  waiting: 'Повторный запуск',
  error: 'Ошибка FFmpeg',
};

// Keep process failures separate from unavailable transport measurements.
export function condition(
  active: boolean,
  stats: FfmpegStats | undefined,
  quality: ChannelQuality | undefined,
) {
  const state = stats?.state ?? 'stopped';
  if (state === 'stopping' || (state === 'stopped' && !active))
    return 'stopped';
  if (
    state === 'error' ||
    state === 'waiting' ||
    state === 'stopped' ||
    stats?.isAlerted
  )
    return 'issue';
  if (state === 'starting') return 'starting';
  if (
    !quality?.current ||
    quality.state === 'Пропуск диагностики' ||
    quality.current.limited
  )
    return 'unknown';
  if (quality.state === 'Инициализация') return 'starting';
  if (quality.state === 'Интервал PCR > 100 мс') return 'warning';
  return quality.state === 'Норма' ? 'ok' : 'issue';
}

@Controller('monitoring')
export class MonitoringController {
  constructor(
    private streams: StreamsService,
    private monitor: MediaMonitor,
  ) {}

  @View()
  @Get()
  @Render('monitoring')
  page() {
    return {};
  }

  @View()
  @Get('live')
  async live() {
    const configured = await this.streams.findAllStreams();
    const processes = new Map(
      (await this.streams.findAllOnlineStreams()).map((engine) => [
        engine.number,
        engine,
      ]),
    );
    const { enabled, online, channels } = this.monitor.overview();
    const rows = configured.map(
      ({ number, name, isActive, automation, inputs }) => {
        const engine = processes.get(number);
        const stats = engine?.stats;
        const q =
          enabled && online && stats?.processAlive
            ? channels.get(number)
            : undefined;
        const r = q?.current;
        const http = engine?.httpOutputPath
          ? this.streams.liveHttp(number)
          : undefined;
        return {
          number,
          name,
          group: condition(!!isActive, stats, q),
          process: labels[stats?.state ?? 'stopped'],
          alert: !!stats?.isAlerted,
          input: stats?.inputNumber,
          preferred: automation?.preferredUri
            ? inputs.find((i) => i.uri === automation.preferredUri)?.priority
            : undefined,
          paused: automation?.paused || undefined,
          onPreferred:
            automation?.preferredUri && stats?.processAlive
              ? engine.uri === automation.preferredUri
              : undefined,
          clients: http?.started ? http.clients : undefined,
          source: q?.source,
          state: q?.state,
          measuredAt: q?.measuredAt,
          bps: r?.bps,
          cc: r?.cc,
          tei: r?.tei,
          pes: r?.pes,
          pcr: r?.pcrErrors,
        };
      },
    );
    return {
      enabled,
      online,
      at: Date.now(),
      rows: rows.sort((a, b) => a.number - b.number),
    };
  }
}
