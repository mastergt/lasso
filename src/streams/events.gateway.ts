import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { OnModuleDestroy } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import * as cookieParser from 'cookie-parser';
import { Request, Response } from 'express';
import { TLSSocket } from 'tls';
import { StreamsService } from './streams.service';
import { AuthService } from '../auth/auth.service';
import { CsrfService } from '../auth/csrf.service';
import { ConfigService } from '../config/config.service';
import { isAllowedOrigin } from '../auth/security-settings';
import { redact } from '../logger/redact';
import { EventsService } from '../events/events.service';

@WebSocketGateway({ cors: { origin: false }, maxHttpBufferSize: 16384 })
export class EventsGateway implements OnModuleDestroy {
  @WebSocketServer() server: Server;
  private readonly subscriptions = new Map<string, () => void>();
  private readonly expirations = new Map<string, NodeJS.Timeout>();
  private readonly revoke = (revoked: { username?: string; jti?: string }) => {
    for (const socket of this.server.sockets.sockets.values()) {
      if (
        (revoked.username &&
          socket.data.session?.username === revoked.username) ||
        (revoked.jti && socket.data.session?.jti === revoked.jti)
      )
        socket.disconnect(true);
    }
  };

  constructor(
    private readonly streams: StreamsService,
    private readonly auth: AuthService,
    private readonly csrf: CsrfService,
    private readonly config: ConfigService,
    private readonly events: EventsService,
  ) {}

  private readonly disconnectAll = () => this.server.disconnectSockets(true);

  afterInit(): void {
    this.server.use(async (socket, next) => {
      try {
        const request = socket.request as Request;
        if (
          !isAllowedOrigin(
            request.headers.origin,
            request.headers.host,
            (request.socket as TLSSocket).encrypted === true,
            this.config,
          )
        )
          throw new Error();
        cookieParser()(request, {} as Response, () => undefined);
        const token = request.cookies?.token;
        socket.data.session = await this.auth.authenticateToken(token);
        this.csrf.assertPair(
          socket.handshake.auth?.csrfToken,
          request.cookies?.csrf,
          token,
        );
        socket.data.token = token;
        next();
      } catch {
        next(new Error('Unauthorized'));
      }
    });
    this.auth.sessions.on('revoke', this.revoke);
    this.events.eventPipe.on('configurationReplaced', this.disconnectAll);
    this.server.on('connection', (socket) => {
      const timer = setTimeout(
        () => socket.disconnect(true),
        Math.max(0, socket.data.session.exp * 1000 - Date.now()),
      );
      timer.unref();
      this.expirations.set(socket.id, timer);
      socket.once('disconnect', () => this.cleanup(socket.id));
    });
  }

  @SubscribeMessage('stream')
  async streamLog(
    @MessageBody('number') number: unknown,
    @ConnectedSocket() client: Socket,
  ): Promise<void> {
    const revision = Symbol();
    client.data.subscription = revision;
    try {
      await this.auth.authenticateToken(client.data.token);
      if (!client.connected || client.data.subscription !== revision) return;
      this.subscriptions.get(client.id)?.();
      this.subscriptions.delete(client.id);
      const stream = this.streams.findRunningStream(number as number);
      if (!stream) {
        client.emit('streamError', 'Запущенный поток не найден');
        return;
      }
      const listener = (log: unknown) => client.emit('log', redact(log));
      stream.logPipe.on('log', listener);
      const disposed = () => {
        unsubscribe();
        client.emit('streamError', 'Поток остановлен');
      };
      const unsubscribe = () => {
        stream.logPipe.off('log', listener);
        stream.logPipe.off('dispose', disposed);
        this.subscriptions.delete(client.id);
      };
      stream.logPipe.once('dispose', disposed);
      this.subscriptions.set(client.id, unsubscribe);
    } catch {
      client.disconnect(true);
    }
  }

  @SubscribeMessage('streamKeepalive')
  async keepalive(@ConnectedSocket() client: Socket): Promise<void> {
    try {
      await this.auth.authenticateToken(client.data.token);
    } catch {
      client.disconnect(true);
    }
  }

  private cleanup(id: string): void {
    this.subscriptions.get(id)?.();
    this.subscriptions.delete(id);
    clearTimeout(this.expirations.get(id));
    this.expirations.delete(id);
  }

  onModuleDestroy(): void {
    this.events.eventPipe.off('configurationReplaced', this.disconnectAll);
    this.auth.sessions.removeListener('revoke', this.revoke);
    for (const id of this.expirations.keys()) this.cleanup(id);
  }
}
