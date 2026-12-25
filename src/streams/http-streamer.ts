import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  createServer,
  Server,
  IncomingMessage,
  ServerResponse,
} from 'node:http';
import { DbService } from '../db/db.service';
import { ConfigService } from '../config/config.service';
import { defaults, HttpSettings, validateHttp } from './http-settings';
import { TsChannel } from './ts-channel';

@Injectable()
export class HttpStreamer {
  private readonly channels = new Map<number, TsChannel>();
  private readonly log = new Logger(HttpStreamer.name);
  private server?: Server;
  private active = defaults;
  private networks = validateHttp(defaults);
  private started = 0;
  private timer?: NodeJS.Timeout;
  private error = '';
  constructor(
    private readonly db: DbService,
    private readonly config: ConfigService,
  ) {}

  async onApplicationBootstrap() {
    await this.reload();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
    this.stop();
    this.channels.clear();
  }
  private async saved(): Promise<HttpSettings> {
    return (await this.db.storage.getData('/settings')).httpServer ?? defaults;
  }
  async reload() {
    try {
      await this.apply(await this.saved());
    } catch {
      this.error ||=
        'Не удалось применить настройки HTTP. Проверьте порт и адрес.';
      this.stop();
      this.log.error(this.error || 'Не удалось запустить HTTP-вещание');
    }
  }
  checkPath(id: number, path: string) {
    for (const [other, ch] of this.channels)
      if (other !== id && ch.path === path)
        throw new ConflictException(
          `HTTP-путь ${path} ещё используется каналом ${other}`,
        );
  }
  open(id: number, name: string, path = `/live/${id}`) {
    this.checkPath(id, path);
    const channel = this.channels.get(id) ?? new TsChannel(name, this.active);
    if (channel.path && channel.path !== path) channel.close();
    channel.path = path;
    channel.name = name;
    channel.reset();
    this.channels.set(id, channel);
    return channel;
  }
  remove(id: number) {
    this.channels.get(id)?.close();
    this.channels.delete(id);
  }
  async endpoint() {
    const { host, port } = this.server ? this.active : await this.saved();
    return { host, port, started: !!this.server };
  }
  live(id: number) {
    const ch = this.channels.get(id);
    return {
      path: ch?.path,
      receiving: !!ch?.receiving,
      clients: ch?.clients.size ?? 0,
      started: !!this.server,
      host: this.active.host,
      port: this.active.port,
    };
  }
  metrics(id: number) {
    const ch = this.channels.get(id);
    if (!ch || !this.server) return;
    return {
      clients: ch.clients.size,
      input: ch.mbps.toFixed(2),
      output: Array.from(ch.clients)
        .reduce((n, c) => n + c.mbps, 0)
        .toFixed(2),
    };
  }
  private stop() {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.started = 0;
    for (const channel of this.channels.values()) channel.close();
  }
  private allowed(ip: string) {
    return !this.active.access.enabled || this.networks.check(ip);
  }
  private tick() {
    const now = Date.now();
    let total = 0;
    for (const channel of this.channels.values()) {
      channel.tick(this.active, now);
      let count = 0;
      for (const c of channel.clients) {
        if (
          !this.allowed(c.ip) ||
          count >= this.active.maxClientsPerStream ||
          total >= this.active.maxClientsTotal
        )
          channel.drop(c);
        else {
          count++;
          total++;
        }
      }
    }
  }
  private handle(req: IncomingMessage, res: ServerResponse) {
    const fail = (status: number) => {
      res.writeHead(status, { Connection: 'close' });
      res.end();
    };
    const ip = req.socket.remoteAddress;
    if (!ip || !this.allowed(ip)) return fail(403);
    if (req.method !== 'GET') return fail(405);
    const path = req.url.split('?')[0];
    if (this.active.playlist.enabled && path === this.active.playlist.path) {
      let text = '#EXTM3U\n';
      for (const ch of this.channels.values()) {
        text += `#EXTINF:-1,${ch.name.replace(/[\r\n]/g, ' ')}\nhttp://${req.socket.localAddress}:${this.active.port}${ch.path}\n`;
      }
      res.writeHead(200, {
        'Content-Type': 'audio/x-mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(text);
      return;
    }
    const channel = Array.from(this.channels.values()).find(
      (ch) => ch.path === path,
    );
    if (!channel) return fail(404);
    let total = 0;
    for (const ch of this.channels.values()) total += ch.clients.size;
    if (
      total >= this.active.maxClientsTotal ||
      channel.clients.size >= this.active.maxClientsPerStream
    )
      return fail(503);
    channel.connect(res, ip);
  }
  private check(s: HttpSettings) {
    const networks = validateHttp(s);
    if (s.enabled && s.port === Number(this.config.get('port')))
      throw new BadRequestException('Порт занят административным интерфейсом');
    return networks;
  }
  private async apply(s: HttpSettings, save?: () => Promise<void>) {
    const networks = this.check(s);
    if (
      s.enabled &&
      (!this.server ||
        s.host !== this.active.host ||
        s.port !== this.active.port)
    ) {
      // Занятый адрес не должен обрывать действующие соединения.
      const next = createServer((req, res) => {
        if (this.server !== next) {
          res.writeHead(503, { Connection: 'close' });
          res.end();
          return;
        }
        this.handle(req, res);
      });
      next.headersTimeout = 10000;
      next.requestTimeout = 15000;
      try {
        await new Promise<void>((resolve, reject) => {
          next.once('error', reject);
          next.listen(s.port, s.host, () => {
            next.off('error', reject);
            resolve();
          });
        });
      } catch {
        this.error = `Не удалось открыть ${s.host}:${s.port}. Проверьте адрес и доступность порта.`;
        throw new ConflictException(this.error);
      }
      next.on('error', () => this.log.error('Ошибка HTTP-сервера вещания'));
      try {
        await save?.();
      } catch (error) {
        next.close();
        next.closeAllConnections();
        throw error;
      }
      this.stop();
      this.server = next;
      this.started = Date.now();
    } else {
      await save?.();
      if (!s.enabled) this.stop();
    }
    this.networks = networks;
    this.active = s;
    this.error = '';
    this.tick();
  }
  async change(action: string, settings?: HttpSettings) {
    return this.db.mutations.run(async () => {
      if (action === 'save' || action === 'apply') {
        if (!settings) throw new BadRequestException();
        this.check(settings);
        const save = async () => {
          await this.db.storage.push('/settings/httpServer', settings);
        };
        if (action === 'save') {
          // Применяем лимиты и ACL сразу, смена адреса — по подтверждению.
          const { host, port } = this.active;
          await this.apply(
            { ...settings, host, port, enabled: !!this.server },
            save,
          );
          return;
        }
        await this.apply(settings, save);
      } else if (action === 'restart') {
        const saved = await this.saved();
        if (!saved.enabled)
          throw new BadRequestException('Сначала включите HTTP-вещание');
        if (
          this.server &&
          this.active.host === saved.host &&
          this.active.port === saved.port
        )
          this.stop();
        await this.apply(saved);
      } else if (action === 'stop') this.stop();
      else throw new BadRequestException();
    });
  }
  async status() {
    const settings = await this.saved();
    const { host, port } = this.active;
    return {
      settings,
      host,
      port,
      started: this.started,
      error: this.error,
      pending:
        settings.enabled !== !!this.server ||
        (settings.enabled &&
          (host !== settings.host || port !== settings.port)),
      channels: Array.from(this.channels, ([number, ch]) => ({
        number,
        path: ch.path,
        name: ch.name,
        bytes: ch.bytes,
        mbps: ch.mbps,
        clients: Array.from(ch.clients, ({ ip, since, bytes, mbps }) => ({
          ip,
          since,
          bytes,
          mbps,
        })),
      })),
    };
  }
}
