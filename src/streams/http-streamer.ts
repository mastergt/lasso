import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';
import { DbService } from '../db/db.service';
import { ConfigService } from '../config/config.service';
import {
  defaults,
  HttpSettings,
  validateHttp,
  validatePaths,
  bindings,
  authority,
  listenConfig,
  sameBindings,
} from './http-settings';
import { HttpListeners } from './http-listeners';
import { TsChannel } from './ts-channel';
import { RustHttp } from './rust-http';
import { MediaCore, CoreHttp, Snapshot } from './media-core';

@Injectable()
export class HttpStreamer {
  private readonly channels = new Map<number, TsChannel>();
  private readonly log = new Logger(HttpStreamer.name);
  private readonly listeners = new HttpListeners((req, res) =>
    this.handle(req, res),
  );
  private coreFamilies?: string[];
  private retryListenersAt = 0;
  private get families() {
    if (!this.running) return [];
    if (this.core?.path) return this.coreFamilies ?? ['ipv4'];
    return this.rust?.families ?? this.listeners.families;
  }
  private rust?: RustHttp;
  private staging?: RustHttp;
  private retry?: NodeJS.Timeout;
  private closing = false;
  private readonly useRust: boolean;
  private coreReports: RustHttp['reports'] = new Map();
  private coreDropped = 0;
  private syncing = false;
  private nextSync = 0;
  private get reports() {
    return this.core?.path ? this.coreReports : this.rust?.reports;
  }
  private get running() {
    return !!(this.rust || this.started);
  }
  private active: HttpSettings = defaults;
  private networks = validateHttp(defaults);
  private started = 0;
  private timer?: NodeJS.Timeout;
  private error = '';
  private recovery?: Snapshot['recovery'];
  private reserve?: Snapshot['reserve'];
  private calendarError = false;
  constructor(
    private readonly db: DbService,
    private readonly config: ConfigService,
    @Optional() private readonly core?: MediaCore,
  ) {
    this.useRust = config.get('httpEngine') === 'rust';
    if (core?.path) core.web = this.snapshot;
  }

  async onApplicationBootstrap() {
    if (this.core?.path) {
      await this.reload(true);
      return;
    }
    await this.reload();
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }
  onModuleDestroy() {
    this.closing = true;
    this.listeners.destroy();
    if (this.core?.path) this.core.web = undefined;
    this.staging?.close();
    clearInterval(this.timer);
    this.stop();
    this.channels.clear();
  }
  private async saved(): Promise<HttpSettings> {
    return (await this.db.storage.getData('/settings')).httpServer ?? defaults;
  }
  private snapshot = (snapshot?: Snapshot) => {
    if (this.closing || this.syncing) return;
    this.recovery = snapshot?.recovery;
    this.reserve = snapshot?.reserve;
    this.calendarError = !!snapshot?.calendarError;
    if (!snapshot) {
      this.started = 0;
      this.coreReports.clear();
      this.error = 'Нет связи с lasso-core';
      return;
    }
    const active = new Set<number>();
    for (const row of snapshot.streams) {
      if (!row.path) continue;
      active.add(row.number);
      const channel =
        this.channels.get(row.number) ?? new TsChannel(row.name, this.active);
      channel.name = row.name;
      channel.path = row.path;
      this.channels.set(row.number, channel);
    }
    for (const id of this.channels.keys())
      if (!active.has(id)) this.channels.delete(id);
    this.coreStatus(snapshot.http);
    if (!snapshot.http.settings && Date.now() >= this.nextSync) {
      this.nextSync = Date.now() + 5000;
      void this.db.mutations.run(() => this.reload(true));
    }
  };
  private coreStatus(http: CoreHttp) {
    this.coreFamilies = http.families;
    this.coreDropped = http.dropped;
    if (http.settings) this.active = http.settings;
    this.started = http.started;
    this.error = http.retry ? 'lasso-core восстанавливает HTTP-сервер' : '';
    this.coreReports = new Map(http.channels.map((c) => [c.id, c]));
  }
  private async remote(action: string, settings?: HttpSettings) {
    if (settings) this.check(settings);
    this.syncing = true;
    try {
      // Older cores ignore mode and would silently expose an IPv6-only service on IPv4.
      if (
        settings &&
        (settings.mode === 'dual' ||
          settings.mode === 'ipv6' ||
          settings.access.allowedNetworks.some((network) =>
            network.includes(':'),
          ))
      ) {
        const snapshot = await this.core.call<Snapshot>({ op: 'status' });
        if (!Array.isArray(snapshot.http?.families))
          throw new ConflictException(
            'Для IPv6 обновите lasso-core и lasso-http.',
          );
      }
      const result = await this.core.call<CoreHttp>({
        op: 'http',
        action,
        settings,
      });
      this.coreStatus(result);
    } finally {
      this.syncing = false;
    }
  }
  async reload(ensure = false) {
    try {
      if (this.core?.path) {
        await this.remote(ensure ? 'ensure' : 'apply', await this.saved());
        return;
      }
      await this.apply(await this.saved());
    } catch {
      this.error ||=
        'Не удалось применить настройки HTTP. Проверьте порт и адрес.';
      this.stop();
      this.log.error(this.error || 'Не удалось запустить HTTP-вещание');
    }
  }
  checkPath(id: number, path: string) {
    if (this.active.playlist.enabled && this.active.playlist.path === path)
      throw new ConflictException(`HTTP-путь ${path} занят плейлистом`);
    this.checkChannelPath(path, id);
  }
  private checkChannelPath(path: string, id?: number) {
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
    if (this.useRust) {
      this.rust?.open(id, name, path);
      this.staging?.open(id, name, path);
      return {
        write: (data: Buffer) => this.rust?.write(id, data),
        reset: () => this.rust?.reset(id),
      };
    }
    return channel;
  }
  remove(id: number) {
    this.rust?.remove(id);
    this.staging?.remove(id);
    this.channels.get(id)?.close();
    this.channels.delete(id);
  }
  async endpoint() {
    const settings = this.running ? this.active : await this.saved();
    return {
      ...listenConfig(settings),
      publicUrl: settings.publicUrl,
      started: this.running,
    };
  }
  live(id: number) {
    const ch = this.channels.get(id);
    const report = this.reports?.get(id);
    return {
      path: ch?.path,
      receiving: report?.receiving ?? !!ch?.receiving,
      clients: report?.clients.length ?? ch?.clients.size ?? 0,
      started: this.running,
      ...listenConfig(this.active),
      families: this.families,
      publicUrl: this.active.publicUrl,
    };
  }
  metrics(id: number) {
    const ch = this.channels.get(id);
    if (!ch || !this.running) return;
    const report = this.reports?.get(id);
    const clients = report?.clients ?? Array.from(ch.clients);
    return {
      clients: clients.length,
      input: (report?.mbps ?? ch.mbps).toFixed(2),
      output: clients.reduce((n, c) => n + c.mbps, 0).toFixed(2),
    };
  }
  private stop() {
    clearTimeout(this.retry);
    this.retry = undefined;
    const exited = this.rust?.close();
    this.rust = undefined;
    this.listeners.stop();
    this.started = 0;
    for (const channel of this.channels.values()) channel.close();
    return exited;
  }
  private allowed(ip: string) {
    return !this.active.access.enabled || this.networks.check(ip);
  }
  private tick() {
    if (this.useRust) return this.rust?.tick();
    const now = Date.now();
    if (
      this.started &&
      now >= this.retryListenersAt &&
      this.listeners.families.length < bindings(this.active).length
    ) {
      this.retryListenersAt = now + 3000;
      void this.db.mutations
        .run(async () => {
          if (this.started && !this.closing)
            await this.listeners.apply(this.active);
        })
        .catch(() =>
          this.log.warn('HTTP: повторное открытие сокета не удалось'),
        );
    }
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
    const target = req.url.split('?')[0];
    const prefix = this.active.publicUrl
      ? new URL(this.active.publicUrl).pathname.replace(/\/$/, '')
      : '';
    if (!target.startsWith(prefix)) return fail(404);
    const path = target.slice(prefix.length);
    if (this.active.playlist.enabled && path === this.active.playlist.path) {
      let text = '#EXTM3U\n';
      const base =
        this.active.publicUrl ||
        `http://${authority(req.socket.localAddress, this.active.port)}`;
      for (const ch of this.channels.values()) {
        text += `#EXTINF:-1,${ch.name.replace(/[\r\n]/g, ' ')}\n${base}${ch.path}\n`;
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
  private recover() {
    if (this.closing || this.retry || this.rust) return;
    this.error = 'lasso-http недоступен. Повторный запуск через 3 с.';
    this.log.warn(this.error);
    const timer = (this.retry = setTimeout(() => {
      void this.db.mutations.run(async () => {
        if (this.retry !== timer || this.closing) return;
        this.retry = undefined;
        try {
          await this.apply(this.active);
        } catch {
          this.recover();
        }
      });
    }, 3000));
    timer.unref();
  }
  private async applyRust(s: HttpSettings, save?: () => Promise<void>) {
    if (!s.enabled) {
      await save?.();
      this.stop();
    } else if (
      this.rust &&
      this.active.port === s.port &&
      bindings(this.active).some((a) =>
        bindings(s).some((b) => a.host === b.host),
      )
    ) {
      try {
        await this.rust.configure(s);
        try {
          await save?.();
        } catch (error) {
          await this.rust.configure(this.active);
          throw error;
        }
      } catch {
        throw new ConflictException(
          'Не удалось применить настройки lasso-http',
        );
      }
    } else {
      const next = new RustHttp(() => {
        if (this.rust !== next) return;
        this.rust = undefined;
        this.started = 0;
        this.recover();
      });
      try {
        await next.bind(s);
        if (this.closing) throw new Error();
        await save?.();
        if (this.closing) throw new Error();
        this.staging = next;
        for (const [id, ch] of this.channels) next.open(id, ch.name, ch.path);
        await next.configure(s);
      } catch (error) {
        next.close();
        this.error = `Не удалось открыть ${bindings(s)
          .map((b) => authority(b.host, s.port))
          .join(', ')}. Проверьте lasso-http, адрес и порт.`;
        throw new ConflictException(this.error, { cause: error });
      } finally {
        this.staging = undefined;
      }
      this.stop();
      this.rust = next;
      this.started = Date.now();
    }
    this.active = s;
    this.error = '';
  }
  private async apply(s: HttpSettings, save?: () => Promise<void>) {
    const networks = this.check(s);
    if (this.useRust) return this.applyRust(s, save);
    if (s.enabled) {
      await this.listeners.apply(s, save);
      if (!this.started || !sameBindings(s, this.active))
        this.started = Date.now();
    } else {
      await save?.();
      this.stop();
    }
    this.networks = networks;
    this.active = s;
    this.error = '';
    this.tick();
  }
  async change(action: string, settings?: HttpSettings) {
    return this.db.mutations.run(async () => {
      if (settings && (action === 'apply' || action === 'save')) {
        this.check(settings);
        const { playlist } = settings;
        if (
          playlist.enabled &&
          (!this.active.playlist.enabled ||
            playlist.path !== this.active.playlist.path)
        ) {
          this.checkChannelPath(playlist.path);
          validatePaths(await this.db.storage.getData('/streams'), playlist);
        }
      }
      if (this.core?.path) {
        if (action === 'stop') return this.remote('stop');
        if (action === 'restart') {
          const saved = await this.saved();
          if (!saved.enabled)
            throw new BadRequestException('Сначала включите HTTP-вещание');
          return this.remote('restart', saved);
        }
        if (!settings || !['save', 'apply'].includes(action))
          throw new BadRequestException();
        const previous = { ...this.active, enabled: this.running };
        const next =
          action === 'save'
            ? {
                ...settings,
                ...listenConfig(previous),
                enabled: previous.enabled,
              }
            : settings;
        await this.remote('apply', next);
        try {
          await this.db.storage.push('/settings/httpServer', settings);
        } catch (error) {
          await this.remote('apply', previous);
          throw error;
        }
        return;
      }
      if (action === 'save' || action === 'apply') {
        if (!settings) throw new BadRequestException();
        const save = async () => {
          await this.db.storage.push('/settings/httpServer', settings);
        };
        if (action === 'save') {
          // Применяем лимиты и ACL сразу, смена адреса — по подтверждению.
          await this.apply(
            {
              ...settings,
              ...listenConfig(this.active),
              enabled: this.running || !!this.retry,
            },
            save,
          );
          return;
        }
        await this.apply(settings, save);
      } else if (action === 'restart') {
        const saved = await this.saved();
        if (!saved.enabled)
          throw new BadRequestException('Сначала включите HTTP-вещание');
        if (this.running && sameBindings(this.active, saved)) await this.stop();
        await this.apply(saved);
      } else if (action === 'stop') await this.stop();
      else throw new BadRequestException();
    });
  }
  async status() {
    const settings = await this.saved();
    return {
      settings,
      engine: this.core?.path
        ? 'Rust · lasso-core'
        : this.useRust
          ? 'Rust'
          : 'Node.js',
      droppedBytes: this.rust?.dropped ?? this.coreDropped,
      publicUrl: this.active.publicUrl,
      ...listenConfig(this.active),
      families: this.families,
      started: this.started,
      error: this.error,
      recovery: this.recovery,
      reserve: this.reserve,
      calendarError: this.calendarError,
      pending:
        settings.enabled !== this.running ||
        (settings.enabled && !sameBindings(settings, this.active)),
      channels: Array.from(this.channels, ([number, ch]) => {
        const report = this.reports?.get(number);
        return {
          number,
          path: ch.path,
          name: ch.name,
          bytes: report?.bytes ?? ch.bytes,
          mbps: report?.mbps ?? ch.mbps,
          clients:
            report?.clients ??
            Array.from(ch.clients, ({ ip, since, bytes, mbps }) => ({
              ip,
              since,
              bytes,
              mbps,
            })),
        };
      }),
    };
  }
}
