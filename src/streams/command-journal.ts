import {
  ConflictException,
  Controller,
  Get,
  Injectable,
  Query,
  Render,
} from '@nestjs/common';
import { appendFile, mkdir, readFile, rename, stat } from 'fs/promises';
import { dirname, join } from 'path';
import { JwtPayload } from '../auth/auth.interface';
import { ConfigService } from '../config/config.service';
import { MutationQueue } from '../db/mutation-queue';
import { loggingSettings } from '../logger/logger.config';
import { LoggerService } from '../logger/logger.service';
import { normalizeStreamNumber } from './stream-number';
import { StreamsService } from './streams.service';

const actions = {
  start: 'Старт',
  stop: 'Стоп',
  restart: 'Рестарт',
  save: 'Настройки HTTP и доступа',
  apply: 'Сохранить и применить HTTP',
};
const sources = {
  quality: 'Ухудшение качества',
  return: 'Возврат на выбранный вход',
  streaming: 'HTTP-сервер',
  single: 'Вручную',
  bulk: 'Все потоки',
  create: 'При создании',
  switch: 'Смена источника',
};
type Action = keyof typeof actions;
type Source = keyof typeof sources;
interface Entry {
  at: string;
  username: string;
  login?: string;
  provider: JwtPayload['provider'] | 'system';
  role: JwtPayload['role'] | 'system';
  number: number;
  name: string;
  action: Action;
  source: Source;
  accepted: boolean;
}

@Injectable()
export class CommandJournal {
  private readonly queue = new MutationQueue();
  private readonly file: string;
  private writeFailed = false;

  constructor(
    private readonly streams: StreamsService,
    private readonly logger: LoggerService,
    config: ConfigService,
  ) {
    this.file = join(loggingSettings(config).directory, 'commands.jsonl');
  }

  async execute(
    actor: JwtPayload,
    id: number,
    action: 'start' | 'stop' | 'restart',
    source: Source = 'single',
  ) {
    const number = normalizeStreamNumber(id);
    const entry: Entry = {
      at: new Date().toISOString(),
      username: actor.username,
      login: actor.login,
      provider: actor.provider,
      role: actor.role,
      number,
      name: '',
      action,
      source,
      accepted: false,
    };
    try {
      const stream = await this.streams.findStream(number);
      entry.name = stream?.name?.slice(0, 256) ?? '';
      if (action === 'start') await this.streams.startStreamButton(number);
      else if (action === 'stop') await this.streams.stopStream(number);
      else if (!(await this.streams.restartRunningStream(number))) {
        throw new ConflictException(
          source === 'switch'
            ? 'Поток не запущен; приоритет источника сохранён'
            : 'Поток остановлен. Сначала запустите его.',
        );
      }
      entry.accepted = true;
    } finally {
      // Ошибка журнала не должна провоцировать повтор уже отправленной команды.
      await this.record(entry);
    }
  }

  async streaming(actor: JwtPayload, action: string, accepted: boolean) {
    if (!['save', 'apply', 'restart', 'stop'].includes(action)) return;
    await this.record({
      at: new Date().toISOString(),
      username: actor.username,
      login: actor.login,
      provider: actor.provider,
      role: actor.role,
      number: 0,
      name: 'web-сервер стримминга',
      source: 'streaming',
      action: action as Action,
      accepted,
    });
  }
  async automatic(
    number: number,
    name: string,
    priority: number,
    source: 'return' | 'quality',
    accepted: boolean,
  ) {
    await this.record({
      at: new Date().toISOString(),
      username: 'Lasso',
      role: 'system',
      provider: 'system',
      number,
      name: `${name.slice(0, 200)} → вход ${priority}`,
      action: 'restart',
      source,
      accepted,
    });
  }
  private async record(entry: Entry) {
    await this.queue.run(async () => {
      try {
        await mkdir(dirname(this.file), { recursive: true });
        const size = await stat(this.file).then(
          (s) => s.size,
          (error) => {
            if (error.code !== 'ENOENT') throw error;
            return 0;
          },
        );
        if (size >= 2 * 1024 * 1024) await rename(this.file, this.file + '.1');
        await appendFile(this.file, JSON.stringify(entry) + '\n', {
          mode: 0o600,
          flush: true,
        });
        this.writeFailed = false;
      } catch {
        this.writeFailed = true;
        this.logger.error('Не удалось записать команду в журнал', entry);
      }
    });
  }

  async page(page: number) {
    return this.queue.run(async () => {
      const rows: Entry[] = [];
      let warning = this.writeFailed;
      for (const file of [this.file + '.1', this.file]) {
        let text: string;
        try {
          text = await readFile(file, 'utf8');
        } catch (error) {
          if (error.code !== 'ENOENT') warning = true;
          continue;
        }
        for (const line of text.split('\n')) {
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (typeof entry?.at !== 'string') throw new Error();
            rows.push(entry);
          } catch {
            warning = true;
          }
        }
      }
      rows.sort((a, b) => b.at.localeCompare(a.at));
      const pages = Math.max(1, Math.ceil(rows.length / 50));
      const current =
        Number.isSafeInteger(page) && page > 0 ? Math.min(page, pages) : 1;
      return {
        warning,
        current,
        pages,
        total: rows.length,
        previous: current > 1 ? current - 1 : null,
        next: current < pages ? current + 1 : null,
        entries: rows.slice((current - 1) * 50, current * 50).map((row) => ({
          ...row,
          action: actions[row.action],
          source: sources[row.source],
          time: row.at.replace('T', ' ').replace('Z', ''),
        })),
      };
    });
  }
}

// Закрытые маршруты без @View / @Operate доступны только admin через AuthGuard.
@Controller('journal')
export class JournalController {
  constructor(private readonly journal: CommandJournal) {}
  @Get()
  @Render('journal')
  index(@Query('page') page: string) {
    return this.journal.page(Number(page));
  }
}
