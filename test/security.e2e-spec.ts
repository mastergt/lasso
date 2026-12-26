jest.unmock('../src/auth/auth.service');
// ConfigModule создаёт ConfigService при импорте. Здесь заменяется сам модуль,
// чтобы проверить настоящий AuthModule, не читая рабочий .env.
jest.mock('../src/config/config.module', () => {
  const { Global, Module } = jest.requireActual('@nestjs/common');
  const { ConfigService } = jest.requireMock('../src/config/config.service');
  class ConfigModule {}
  Module({
    providers: [
      {
        provide: ConfigService,
        useValue: {
          get: (key: string) =>
            ({
              jwtSecret: 'isolated-security-test-secret-32-bytes-minimum',
              allowedOrigins: 'http://localhost',
              ZITADEL_ISSUER: 'https://issuer.invalid',
              ZITADEL_CLIENT_ID: 'lasso-test',
              ZITADEL_PROJECT_ID: '100',
              ZITADEL_ORG_ID: '200',
              ZITADEL_REDIRECT_URI: 'http://localhost/auth/zitadel/callback',
            })[key],
        },
      },
    ],
    exports: [ConfigService],
  })(ConfigModule);
  Global()(ConfigModule);
  return { ConfigModule };
});

import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as request from 'supertest';
import * as hbs from 'hbs';
import { join } from 'path';
import { EventEmitter } from 'events';
import { io, Socket } from 'socket.io-client';
import { JwtService } from '@nestjs/jwt';
import { AuthModule } from '../src/auth/auth.module';
import { AuthService } from '../src/auth/auth.service';
import { ZitadelService } from '../src/auth/zitadel.service';
import { CsrfService } from '../src/auth/csrf.service';
import { ConfigService } from '../src/config/config.service';
import { DbService } from '../src/db/db.service';
import { LoggerService } from '../src/logger/logger.service';
import { EventsService } from '../src/events/events.service';
import { StreamsService } from '../src/streams/streams.service';
import { StreamsController } from '../src/streams/streams.controller';
import { MediaMonitor, QualityController } from '../src/streams/media-monitor';
import { QualityHistory } from '../src/streams/quality-history';
import { MonitoringController } from '../src/streams/monitoring.controller';
import { SchedulerController } from '../src/scheduler/scheduler.controller';
import {
  InputDiagnostics,
  InputDiagnosticsController,
} from '../src/streams/input-diagnostics';
import { AnalyserService } from '../src/streams/analyser.service';
import { EventsGateway } from '../src/streams/events.gateway';
import { ProfilesModule } from '../src/profiles/profiles.module';
import { OptionsController } from '../src/options/options.controller';
import { HttpStreamer } from '../src/streams/http-streamer';
import { HttpStreamerController } from '../src/streams/http-streamer.controller';
import { defaults } from '../src/streams/http-settings';
import { OptionsService } from '../src/options/options.service';
import { WebController } from '../src/web/web.controller';
import { WebService } from '../src/web/web.service';
import { configureHttpSecurity } from '../src/auth/http-security';
import { SESSION_SECONDS } from '../src/auth/security-settings';
import { memoryDatabase } from './support/database';
import { loggerStub } from './support/logger';
import { temporaryJournal } from './support/journal';
import {
  CommandJournal,
  JournalController,
} from '../src/streams/command-journal';
import { profileFixture, streamFixture } from './support/fixtures';
import { Request, Response } from 'express';
import { AddressInfo } from 'net';

@Module({})
class MemoryModule {}

describe('HTTP and WebSocket security with real AuthModule/JWT', () => {
  let app: NestExpressApplication;
  let memory: ReturnType<typeof memoryDatabase>;
  let auth: AuthService;
  let journal: Awaited<ReturnType<typeof temporaryJournal>>;
  let clients: Socket[];
  const options = {
    getOptions: jest.fn(async () => ({})),
    getCheckInputSettings: jest.fn(async () => ({})),
    setIsAutostartStream: jest.fn(),
    setIsFfmpegLogParse: jest.fn(),
    setFfmpegLogInterval: jest.fn(),
    setCheckInputSettings: jest.fn(),
    isAutostartStream: jest.fn(async () => false),
  };
  const web = {
    startAllStreams: jest.fn(),
    stopAllStreams: jest.fn(),
    rewriteConfig: jest.fn(() => true),
    makeFrontStreamList: jest.fn(async () => []),
  };

  beforeEach(async () => {
    journal = await temporaryJournal();
    jest.clearAllMocks();
    clients = [];
    memory = memoryDatabase({
      settings: {},
      streams: [streamFixture()],
      profiles: [profileFixture()],
      users: [
        { username: 'alice', password: 'old-password-123', role: 'admin' },
        { username: 'bob', password: 'bob-password-123' },
      ],
    });
    const module = await Test.createTestingModule({
      imports: [
        {
          module: MemoryModule,
          global: true,
          providers: [
            { provide: DbService, useValue: memory.db },
            { provide: LoggerService, useValue: loggerStub() },
          ],
          exports: [DbService, LoggerService],
        },
        AuthModule,
        ProfilesModule,
      ],
      controllers: [
        WebController,
        OptionsController,
        StreamsController,
        QualityController,
        MonitoringController,
        SchedulerController,
        InputDiagnosticsController,
        JournalController,
        HttpStreamerController,
      ],
      providers: [
        journal.provider,
        QualityHistory,
        MediaMonitor,
        AnalyserService,
        InputDiagnostics,
        HttpStreamer,
        { provide: EventsService, useValue: { eventPipe: new EventEmitter() } },
        { provide: OptionsService, useValue: options },
        { provide: WebService, useValue: web },
        StreamsService,
        EventsGateway,
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.useLogger(false);
    configureHttpSecurity(app, app.get(ConfigService), app.get(CsrfService));
    app.setBaseViewsDir(join(__dirname, '../views'));
    app.setViewEngine('hbs');
    hbs.registerHelper('toJSON', (value) => JSON.stringify(value));
    hbs.registerHelper('option', (value) => value);
    hbs.registerPartials(join(__dirname, '../views/partials'));
    await app.init();
    auth = app.get(AuthService);
  });

  afterEach(async () => {
    for (const client of clients) client.disconnect();
    if (app) await app.close();
    await journal.cleanup();
  });

  function credentials(token: string) {
    const cookies: Record<string, string> = {};
    const response = {
      locals: {},
      cookie: (key: string, value: string) => {
        cookies[key] = value;
      },
    } as unknown as Response;
    const csrf = app
      .get(CsrfService)
      .issue(
        { cookies: { token }, secure: false } as unknown as Request,
        response,
      );
    return { csrf, cookie: `token=${token}; csrf=${csrf}` };
  }

  async function session() {
    const token = await auth.login('alice', 'old-password-123', 'test');
    return { token, ...credentials(token) };
  }

  async function connect(
    cookie: string,
    csrf: string,
    origin = 'http://localhost',
  ): Promise<Socket> {
    if (!app.getHttpServer().listening) await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const client = io(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      timeout: 2000,
      extraHeaders: { Origin: origin, Cookie: cookie },
      auth: { csrfToken: csrf },
    });
    clients.push(client);
    return new Promise((resolve, reject) => {
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });
  }

  it.each([
    ['get', '/options/options'],
    ['get', '/options/inputrefresh'],
    ['get', '/options/isautostartstream'],
    ['get', '/db.json'],
    ['put', '/options/isautostartstream'],
    ['put', '/options/isffmpeglogparse'],
    ['put', '/options/ffmpeglogparseinterval'],
    ['put', '/options/inputrefresh'],
    ['put', '/options/reserve-quality'],
    ['put', '/streams/1/automation'],
    ['post', '/all/stream/start'],
    ['post', '/all/stream/stop'],
    ['post', '/upload/config'],
    ['post', '/streams/sheduler/create'],
    ['post', '/streams/sheduler/cancel'],
    ['post', '/auth/password/update'],
  ])('rejects anonymous %s %s', async (method, path) => {
    await request(app.getHttpServer())[method](path).expect(401);
    expect(web.rewriteConfig).not.toHaveBeenCalled();
    expect(web.startAllStreams).not.toHaveBeenCalled();
    expect(web.stopAllStreams).not.toHaveBeenCalled();
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('redirects an unauthenticated browser to the login page', async () => {
    await request(app.getHttpServer())
      .get('/')
      .set('Accept', 'text/html')
      .expect(302)
      .expect('Location', '/auth/login');
    const page = await request(app.getHttpServer())
      .get('/auth/login')
      .expect(200);
    expect(page.text).toContain('name="csrf-token"');
  });

  it('requires CSRF even on public login', async () => {
    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ username: 'alice', password: 'old-password-123' })
      .expect(403);
  });

  it('sets expiring HttpOnly/SameSite session cookies after a valid login', async () => {
    const agent = request.agent(app.getHttpServer());
    const page = await agent.get('/auth/login');
    const csrf = page.text.match(/name="csrf-token" content="([^"]+)"/)[1];
    const response = await agent
      .post('/auth/login')
      .type('form')
      .send({ username: 'alice', password: 'old-password-123', _csrf: csrf })
      .expect(302);
    const cookie = (response.headers['set-cookie'] as unknown as string[]).find(
      (value) => value.startsWith('token='),
    );
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain(`Max-Age=${SESSION_SECONDS}`);
    const payload = app
      .get(JwtService)
      .decode(cookie.match(/^token=([^;]+)/)[1]) as {
      exp: number;
      iat: number;
    };
    expect(payload.exp - payload.iat).toBe(SESSION_SECONDS);
    await agent.get('/options/options').expect(200);
  });

  it('rejects missing, forged and mismatched CSRF without changing settings', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', valid.cookie)
      .send({ val: true })
      .expect(403);
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', `token=${valid.token}; csrf=forged`)
      .set('X-CSRF-Token', 'forged')
      .send({ val: true })
      .expect(403);
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', `token=${valid.token}; csrf=other`)
      .set('X-CSRF-Token', valid.csrf)
      .send({ val: true })
      .expect(403);
    expect(options.setIsAutostartStream).not.toHaveBeenCalled();
  });

  it('binds CSRF to the session token', async () => {
    const first = await session();
    const second = await session();
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', `token=${second.token}; csrf=${first.csrf}`)
      .set('X-CSRF-Token', first.csrf)
      .send({ val: true })
      .expect(403);
  });

  it('rejects cross-origin POSTs even when a signed CSRF pair is supplied', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .set('Origin', 'http://attacker.invalid')
      .send({ val: true })
      .expect(403);
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ val: true })
      .expect(403);
    expect(options.setIsAutostartStream).not.toHaveBeenCalled();
  });

  it('accepts header CSRF for AJAX and body CSRF for forms without persisting it', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .put('/options/isautostartstream')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .set('Origin', 'http://localhost')
      .send({ val: true })
      .expect(200);
    expect(options.setIsAutostartStream).toHaveBeenCalledWith(true);
    await request(app.getHttpServer())
      .post('/streams/create')
      .type('form')
      .set('Cookie', valid.cookie)
      .send({ ...streamFixture(2), _csrf: valid.csrf })
      .expect(302);
    expect(memory.saved().streams[1]).not.toHaveProperty('_csrf');
  });

  it('protects multipart upload before processing the file and accepts header CSRF', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .post('/upload/config')
      .set('Cookie', valid.cookie)
      .attach('file', Buffer.from('{}'), 'config.json')
      .expect(403);
    expect(web.rewriteConfig).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post('/upload/config')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .attach('file', Buffer.from('{}'), 'config.json')
      .expect(201)
      .expect({ isSuccess: true });
    expect(web.rewriteConfig).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized uploads before handing the file to the service', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .post('/upload/config')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .attach('file', Buffer.alloc(2 * 1024 * 1024 + 1), 'config.json')
      .expect(413);
    expect(web.rewriteConfig).not.toHaveBeenCalled();
  });

  it('uses project grants without a local account and isolates password changes', async () => {
    const oidc = app.get(ZitadelService);
    const callback = () =>
      request(app.getHttpServer()).get(
        '/auth/zitadel/callback?code=test&state=test',
      );
    await callback().expect(401);
    await request(app.getHttpServer()).post('/auth/zitadel').expect(403);
    expect(await auth.login('ops', '123456789012345678', 'test')).toBeNull();
    jest
      .spyOn(oidc, 'finish')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        subject: 'alice',
        role: 'operator',
        expires: Math.floor(Date.now() / 1000) + 300,
      });
    await callback().expect(403);
    const response = await callback().expect(200);
    const cookies = response.headers['set-cookie'] as unknown as string[];
    const token = cookies
      .find((c) => c.startsWith('token='))
      .split(';')[0]
      .slice(6);
    expect(await auth.authenticateToken(token)).toMatchObject({
      username: 'ZITADEL:alice',
      role: 'operator',
      hasPassword: false,
    });
    const { cookie, csrf } = credentials(token);
    await request(app.getHttpServer())
      .post('/auth/password/update')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', csrf)
      .send({})
      .expect(403);
    expect(memory.saved().users).toHaveLength(2);
    expect((await auth.authenticateToken(token)).exp).toBeLessThanOrEqual(
      Math.floor(Date.now() / 1000) + 300,
    );
    expect(
      auth.loginZitadel({ subject: 'alice', role: 'admin', expires: 1 }),
    ).toBeNull();
  });

  it.each(['operator', 'monitor'])(
    'enforces %s permissions on the UI and direct requests',
    async (role) => {
      const operator = role === 'operator';
      const token = auth.loginZitadel({
        subject: '123456789012345678',
        role: operator ? 'operator' : 'monitor',
        expires: Math.floor(Date.now() / 1000) + 300,
      });
      const { cookie, csrf } = credentials(token);
      const server = app.getHttpServer();
      const post = (path: string) =>
        request(server)
          .post(path)
          .set('Cookie', cookie)
          .set('X-CSRF-Token', csrf)
          .send({ number: 1, role: 'admin' });
      const get = (path: string) =>
        request(server).get(path).set('Cookie', cookie);
      const logs = await get('/streams/logs?number=1').expect(200);
      expect(logs.text).not.toContain('data-check-input');
      await get('/streams/1/input-quality').expect(200, []);
      await post('/streams/1/input-quality').expect(403);
      expect(logs.text).not.toContain('id="automationForm"');
      await request(server)
        .put('/streams/1/automation')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', csrf)
        .send({ failover: false, preferred: '' })
        .expect(403);
      await request(server)
        .put('/options/reserve-quality')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', csrf)
        .send({ enabled: true })
        .expect(403);
      await get('/streams/1/quality').expect(200);
      await get('/monitoring').expect(200);
      await get('/scheduler').expect(200);
      await post('/scheduler').expect(403);
      await post('/streams/1/output-dns').expect(403);
      await request(server).get('/scheduler').expect(401);
      const live = await get('/monitoring/live').expect(200);
      expect(live.body.rows).toEqual([
        expect.objectContaining({ number: 1, group: 'stopped' }),
      ]);
      expect(live.text).not.toContain('example.invalid');
      expect(live.text).not.toContain('udp://');
      await request(server).get('/monitoring/live').expect(401);
      await get('/streams/invalid/quality').expect(400);
      await request(server).get('/streams/1/quality').expect(401);
      expect(logs.text.includes('restartButton')).toBe(operator);
      expect(logs.text).not.toContain('switchModal');
      expect(logs.text).not.toContain('example.invalid/primary');
      const home = await get('/').expect(200);
      expect(home.text.includes('allStartBtn')).toBe(operator);
      expect(home.text).not.toContain('/streams/create');
      expect(home.text).not.toContain('/journal');
      await get('/journal').expect(403);
      for (const path of [
        '/profiles',
        '/streaming',
        '/streaming/status',
        '/options',
        '/db.json',
        '/streams/edit?number=1',
      ])
        await get(path).expect(403);
      for (const path of [
        '/upload/config',
        '/streaming',
        '/streams/edit',
        '/streams/switch',
        '/streams/sheduler/create',
        '/profiles/create',
        '/streams/delete/confirm',
      ])
        await post(path).expect(403);
      const service = app.get(StreamsService);
      const restart = jest
        .spyOn(service, 'restartRunningStream')
        .mockResolvedValue(true);
      jest.spyOn(service, 'startStreamButton').mockResolvedValue(undefined);
      jest.spyOn(service, 'stopStream').mockResolvedValue(undefined);
      for (const action of ['start', 'stop']) {
        await post('/streams/' + action).expect(operator ? 302 : 403);
        await post('/all/stream/' + action).expect(operator ? 201 : 403);
      }
      await request(server)
        .put('/streams/restart')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', csrf)
        .send({ number: 1 })
        .expect(operator ? 204 : 403);
      expect(restart).toHaveBeenCalledTimes(operator ? 1 : 0);
    },
  );

  it('protects streaming settings and records changes', async () => {
    const server = app.getHttpServer();
    const admin = await session();
    await request(server)
      .get('/streaming')
      .set('Cookie', admin.cookie)
      .expect(200)
      .expect(/web-сервер стримминга/);
    await request(server)
      .post('/streaming')
      .set('Cookie', admin.cookie)
      .send({ action: 'stop' })
      .expect(403);
    const response = await request(server)
      .post('/streaming')
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', admin.csrf)
      .send({ action: 'save', settings: { ...defaults, enabled: true } })
      .expect(201);
    expect(response.body.pending).toBe(true);
    expect(response.body.started).toBe(0);
    await request(server)
      .get('/journal')
      .set('Cookie', admin.cookie)
      .expect(/Настройки HTTP/);
  });
  it('restricts the journal to admins and records trusted operators, channels and failures', async () => {
    const server = app.getHttpServer();
    await request(server).get('/journal').expect(401);
    const admin = await session();
    const operatorToken = auth.loginZitadel({
      subject: '123456789012345678',
      login: 'shift-1',
      role: 'operator',
      expires: Math.floor(Date.now() / 1000) + 300,
    });
    const operator = credentials(operatorToken);
    const streams = app.get(StreamsService);
    jest.spyOn(streams, 'restartRunningStream').mockResolvedValue(false);
    await request(server)
      .put('/streams/restart')
      .set('Cookie', operator.cookie)
      .set('X-CSRF-Token', operator.csrf)
      .send({ number: 1, username: 'forged', name: 'forged', role: 'admin' })
      .expect(409);
    await request(server)
      .post('/streams/stop')
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', admin.csrf)
      .send({ number: 1 })
      .expect(302);
    const { text } = await request(server)
      .get('/journal')
      .set('Cookie', admin.cookie)
      .expect(200);
    for (const value of [
      'alice',
      'admin',
      'operator',
      'shift-1',
      'ZITADEL:123456789012345678',
      '№1 · Test stream 1',
      'Рестарт',
      'Стоп',
      'Ошибка',
      'Принято',
    ])
      expect(text).toContain(value);
    expect(text).not.toContain('forged');
    expect(text).not.toContain('example.invalid');
    expect(text).not.toContain(operatorToken);
    const reopened = journal.provider.useFactory(streams);
    expect((await reopened.page(1)).total).toBe(2);
  });

  it('records each channel affected by bulk actions', async () => {
    const streams = app.get(StreamsService);
    const actor = await auth.authenticateToken((await session()).token);
    const commands = app.get(CommandJournal);
    const service = new WebService(memory.db, streams, commands);
    await memory.storage.push('/streams', [streamFixture(1), streamFixture(2)]);
    jest.spyOn(streams, 'startStreamButton').mockResolvedValue(undefined);
    await service.startAllStreams(actor);
    const page = await commands.page(1);
    expect(page.entries.map((row) => row.number).sort()).toEqual([1, 2]);
    expect(
      page.entries.every(
        (row) => row.source === 'Все потоки' && row.username === 'alice',
      ),
    ).toBe(true);
  });

  it('shows the read-only output from the running snapshot or saved stream', async () => {
    const valid = await session();
    const output = async () => {
      const { text } = await request(app.getHttpServer())
        .get('/streams/logs?number=1')
        .set('Cookie', valid.cookie)
        .expect(200);
      return text.match(/<input [^>]*id="outputUri"[^>]*>/)?.[0];
    };
    const stopped = await output();
    expect(stopped).toContain('readonly');
    expect(stopped).toContain(streamFixture().output);
    jest.spyOn(app.get(StreamsService), 'findRunningStream').mockReturnValue({
      outputUri: 'udp://239.1.1.9:1234',
      stats: { processAlive: true },
    } as never);
    expect(await output()).toContain('udp://239.1.1.9:1234');
  });

  it('allows only registered input checks with CSRF and rejects unconfigured URLs', async () => {
    const admin = await session();
    const server = app.getHttpServer();
    const path = '/streams/1/input-quality';
    await request(server).get(path).expect(401);
    const page = await request(server)
      .get('/streams/logs?number=1')
      .set('Cookie', admin.cookie)
      .expect(200);
    const id = page.text.match(/data-check-input="([a-f0-9]+)"/)[1];
    const post = () => request(server).post(path).set('Cookie', admin.cookie);
    await post().send({ action: 'start', id }).expect(403);
    await post()
      .set('X-CSRF-Token', admin.csrf)
      .send({ action: 'start', id: 'https://example.invalid/other' })
      .expect(409);
    await post()
      .set('X-CSRF-Token', admin.csrf)
      .send({ action: 'start', id })
      .expect(201);
  });

  it('shows active UDP and HTTP while saved changes wait for restart', async () => {
    const admin = await session();
    const service = app.get(StreamsService);
    jest.spyOn(service, 'findRunningStream').mockReturnValue({
      outputUri: 'udp://239.1.1.5:1234',
      httpOutputPath: '/live/actual',
      stats: { processAlive: true, status: 'Работает' },
    } as never);
    const live = {
      started: true,
      host: '127.0.0.1',
      port: 8081,
      publicUrl: '',
      mode: 'dual' as const,
      host6: '2001:db8::1',
      families: ['ipv4', 'ipv6'],
      path: '/live/actual',
      clients: 2,
      receiving: true,
    };
    jest.spyOn(service, 'liveHttp').mockReturnValue(live);
    const get = () => request(app.getHttpServer()).get('/streams/1/outputs');
    await get().expect(401);
    const { text } = await get().set('Cookie', admin.cookie).expect(200);
    expect(text).toContain('udp://239.1.1.5:1234');
    expect(text).toContain('http://127.0.0.1:8081/live/actual');
    expect(text).toContain('http://[2001:db8::1]:8081/live/actual');
    live.publicUrl = 'http://http.stream.example.ru/media';
    await get()
      .set('Cookie', admin.cookie)
      .expect(200)
      .expect(/http:\/\/http\.stream\.example\.ru\/media\/live\/actual/);
    expect(text).toContain('Клиентов: 2');
    expect(text).toContain('после перезапуска');
    expect(text).not.toContain(streamFixture().output);
    const monitor = credentials(
      auth.loginZitadel({
        subject: '42',
        role: 'monitor',
        expires: Math.floor(Date.now() / 1000) + 300,
      }),
    );
    await get()
      .set('Cookie', monitor.cookie)
      .expect(200)
      .expect((res) => expect(res.text).not.toContain('/live/actual'));
  });
  it('shows a scheduled switch and its cancellation on the logs page', async () => {
    const valid = await session();
    const payload = {
      number: 1,
      uri: streamFixture().inputs[1].uri,
      time: new Date(Date.now() + 600000).toISOString(),
    };
    const post = (action: string) =>
      request(app.getHttpServer())
        .post(`/streams/sheduler/${action}`)
        .set('Cookie', valid.cookie)
        .set('X-CSRF-Token', valid.csrf)
        .send(payload);
    const logs = () =>
      request(app.getHttpServer())
        .get('/streams/logs?number=1')
        .set('Cookie', valid.cookie);
    await post('create').expect(201);
    await logs()
      .expect(200)
      .expect(/Запланировано/);
    await post('cancel').expect(201);
    await logs()
      .expect(200)
      .expect(/Отменено/);
    await post('cancel').expect(409);
  });

  it.each([
    '/all/stream/start',
    '/all/stream/stop',
    '/streams/sheduler/create',
    '/auth/logout',
  ])('does not change state through GET %s', async (path) => {
    const valid = await session();
    await request(app.getHttpServer())
      .get(path)
      .set('Cookie', valid.cookie)
      .expect(404);
    expect(web.startAllStreams).not.toHaveBeenCalled();
    expect(web.stopAllStreams).not.toHaveBeenCalled();
  });

  it('limits incorrect login attempts', async () => {
    const agent = request.agent(app.getHttpServer());
    const page = await agent.get('/auth/login');
    const csrf = page.text.match(/name="csrf-token" content="([^"]+)"/)[1];
    for (let i = 0; i < 10; i++) {
      await agent
        .post('/auth/login')
        .send({ username: 'alice', password: 'wrong', _csrf: csrf })
        .expect(401);
    }
    await agent
      .post('/auth/login')
      .send({ username: 'alice', password: 'wrong', _csrf: csrf })
      .expect(429);
  });

  it('ignores a forged username on password change and revokes all old sessions', async () => {
    const first = await session();
    const second = await session();
    await request(app.getHttpServer())
      .post('/auth/password/update')
      .set('Cookie', first.cookie)
      .set('X-CSRF-Token', first.csrf)
      .send({
        username: 'bob',
        oldpass: 'old-password-123',
        newpass: 'new-password-123',
        passconfirm: 'new-password-123',
      })
      .expect(302);
    const users = memory.saved().users;
    expect(users[0].password).toMatch(/^scrypt\$v1\$/);
    expect(users[1].password).toBe('bob-password-123');
    await request(app.getHttpServer())
      .get('/options/options')
      .set('Cookie', second.cookie)
      .expect(401);
    expect(await auth.login('alice', 'new-password-123', 'test')).toBeTruthy();
  });

  it('revokes the current JWT on logout', async () => {
    const valid = await session();
    await request(app.getHttpServer())
      .post('/auth/logout')
      .set('Cookie', valid.cookie)
      .set('X-CSRF-Token', valid.csrf)
      .expect(302);
    await request(app.getHttpServer())
      .get('/options/options')
      .set('Cookie', valid.cookie)
      .expect(401);
  });

  it('rejects expired JWTs and JWTs signed with a different algorithm', async () => {
    const valid = await session();
    const payload = app.get(JwtService).decode(valid.token) as Record<
      string,
      unknown
    >;
    delete payload.iat;
    delete payload.exp;
    const jwt = app.get(JwtService);
    const expired = jwt.sign(payload, { expiresIn: -1 });
    const wrongAlgorithm = jwt.sign(payload, {
      algorithm: 'HS384',
      expiresIn: 30,
    });
    for (const token of [expired, wrongAlgorithm]) {
      await request(app.getHttpServer())
        .get('/options/options')
        .set('Cookie', `token=${token}`)
        .expect(401);
    }
  });

  it('rejects anonymous, cross-origin and missing-CSRF WebSocket connections', async () => {
    const valid = await session();
    await expect(connect('', valid.csrf)).rejects.toThrow('Unauthorized');
    await expect(
      connect(valid.cookie, valid.csrf, 'http://attacker.invalid'),
    ).rejects.toThrow('Unauthorized');
    await expect(connect(valid.cookie, '')).rejects.toThrow('Unauthorized');
  });

  it('clones all saved sources and rejects missing streams and profiles', async () => {
    const valid = await session();
    const post = (path: string, number: number) =>
      request(app.getHttpServer())
        .post(path)
        .set('Cookie', valid.cookie)
        .set('X-CSRF-Token', valid.csrf)
        .send({ number, name: 'missing', input: 'forged' });
    const result = await post('/streams/clone/start', 1).expect(201);
    for (const input of streamFixture().inputs)
      expect(result.text).toContain(input.uri);
    expect(result.text).not.toContain('forged');
    for (const prefix of ['streams', 'profiles']) {
      for (const action of ['clone/start', 'delete/unconfirm'])
        await post(`/${prefix}/${action}`, 999).expect(404);
    }
  });

  it('authenticates WebSocket logs, redacts secrets and removes the subscription on disconnect', async () => {
    const logPipe = new EventEmitter();
    jest
      .spyOn(app.get(StreamsService), 'findRunningStream')
      .mockReturnValue({ logPipe } as never);
    const valid = await session();
    const client = await connect(valid.cookie, valid.csrf);
    const subscribed = new Promise<void>((resolve) =>
      logPipe.once('newListener', () => resolve()),
    );
    client.emit('stream', { number: 1 });
    await subscribed;
    for (let i = 0; i < 30; i++) {
      const subscribedAgain = new Promise<void>((resolve) =>
        logPipe.once('newListener', () => resolve()),
      );
      client.emit('stream', { number: 1 });
      await subscribedAgain;
      expect(logPipe.listenerCount('dispose')).toBe(1);
    }
    expect(logPipe.listenerCount('log')).toBe(1);
    const log = new Promise<string>((resolve) => client.once('log', resolve));
    logPipe.emit('log', 'http://user:secret@example.invalid/live?token=hidden');
    const message = await log;
    expect(message).not.toContain('secret');
    expect(message).not.toContain('hidden');
    const disconnected = new Promise<void>((resolve) => {
      app
        .get(EventsGateway)
        .server.sockets.sockets.values()
        .next()
        .value.once('disconnect', () => resolve());
    });
    client.disconnect();
    await disconnected;
    expect(logPipe.listenerCount('log')).toBe(0);
    expect(logPipe.listenerCount('dispose')).toBe(0);
  });

  it('disconnects WebSocket sessions after a password change', async () => {
    const valid = await session();
    const client = await connect(valid.cookie, valid.csrf);
    const disconnected = new Promise<void>((resolve) =>
      client.once('disconnect', () => resolve()),
    );
    await auth.changePassword(
      'alice',
      'old-password-123',
      'new-password-123',
      'test',
    );
    await disconnected;
    expect(client.connected).toBe(false);
  });

  it('disconnects WebSocket sessions when the JWT expires', async () => {
    const valid = await session();
    const payload = app.get(JwtService).decode(valid.token) as Record<
      string,
      unknown
    >;
    delete payload.iat;
    delete payload.exp;
    const token = app.get(JwtService).sign(payload, { expiresIn: 2 });
    const short = credentials(token);
    const client = await connect(short.cookie, short.csrf);
    await new Promise<void>((resolve) =>
      client.once('disconnect', () => resolve()),
    );
    expect(client.connected).toBe(false);
  });
});
