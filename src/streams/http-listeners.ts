import { ConflictException } from '@nestjs/common';
import { createServer, RequestListener, Server } from 'node:http';
import { authority, bindings, HttpSettings } from './http-settings';

type Listener = { server: Server; address: string };

// Keep unchanged listeners and their connected clients while staging replacements.
export class HttpListeners {
  private live = new Map<string, Listener>();
  private closed = false;
  get families() {
    return [...this.live.keys()];
  }
  constructor(private readonly handle: RequestListener) {}

  private close(server: Server) {
    server.close();
    server.closeAllConnections();
  }
  stop() {
    for (const { server } of this.live.values()) this.close(server);
    this.live.clear();
  }
  destroy() {
    this.closed = true;
    this.stop();
  }
  private async bind(host: string, port: number, family: string) {
    const server = createServer((req, res) => {
      if (this.live.get(family)?.server !== server) {
        res.writeHead(503, { Connection: 'close' });
        res.end();
        return;
      }
      this.handle(req, res);
    });
    server.headersTimeout = 10000;
    server.requestTimeout = 15000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port, ipv6Only: family === 'ipv6' }, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('close', () => {
      if (this.live.get(family)?.server === server) this.live.delete(family);
    });
    server.on('error', () => this.close(server));
    return server;
  }
  async apply(settings: HttpSettings, save?: () => Promise<void>) {
    const next = new Map<string, Listener>();
    const staged: Server[] = [];
    try {
      for (const { family, host } of bindings(settings)) {
        const address = authority(host, settings.port);
        const old = this.live.get(family);
        if (old?.address === address) {
          next.set(family, old);
          continue;
        }
        try {
          const server = await this.bind(host, settings.port, family);
          staged.push(server);
          next.set(family, { server, address });
        } catch {
          // A partial dual-stack start is valid; retry the missing family later.
        }
      }
      if (!next.size || this.closed)
        throw new ConflictException(
          'Не удалось открыть HTTP. Проверьте адреса и доступность порта.',
        );
      await save?.();
      if (this.closed) throw new ConflictException('Сервер остановлен');
    } catch (error) {
      for (const server of staged) this.close(server);
      throw error;
    }
    for (const [family, old] of this.live)
      if (next.get(family) !== old) this.close(old.server);
    this.live = next;
  }
}
