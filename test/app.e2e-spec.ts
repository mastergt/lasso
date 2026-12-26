import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { StreamsController } from '../src/streams/streams.controller';
import { StreamsService } from '../src/streams/streams.service';
import { ProfilesService } from '../src/profiles/profiles.service';
import { OptionsService } from '../src/options/options.service';
import { AuthGuard } from '../src/auth/auth.guard';
import { LoggerService } from '../src/logger/logger.service';
import { DbService } from '../src/db/db.service';
import { EventsService } from '../src/events/events.service';
import { ProfilesController } from '../src/profiles/profiles.controller';
import { FfmpegEngineService } from '../src/streams/ffmpeg.engine.service';
import { EventEmitter } from 'events';
import { loggerStub } from './support/logger';
import { temporaryJournal } from './support/journal';
import { memoryDatabase } from './support/database';
import { profileFixture, streamFixture } from './support/fixtures';

// Реальные CRUD-сервисы и HTTP-контроллеры; файловое хранилище, запуск
// приложения и проверка авторизации здесь намеренно не используются.
describe('Streams and profiles HTTP (isolated)', () => {
  let app: INestApplication;
  let journal: Awaited<ReturnType<typeof temporaryJournal>>;
  let memory: ReturnType<typeof memoryDatabase>;
  let streams: StreamsService;
  let profiles: ProfilesService;
  const options = { isAutostartStream: jest.fn(async () => false) };

  beforeEach(async () => {
    journal = await temporaryJournal();
    options.isAutostartStream.mockClear();
    memory = memoryDatabase({
      streams: [streamFixture(1), streamFixture(2)],
      profiles: [profileFixture(), profileFixture('unused')],
    });
    const moduleFixture = await Test.createTestingModule({
      controllers: [StreamsController, ProfilesController],
      providers: [
        journal.provider,
        { provide: LoggerService, useValue: loggerStub() },
        { provide: DbService, useValue: memory.db },
        { provide: EventsService, useValue: { eventPipe: new EventEmitter() } },
        { provide: OptionsService, useValue: options },
        StreamsService,
        ProfilesService,
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (context) => {
          context.switchToHttp().getRequest().auth = {
            username: 'test',
            role: 'admin',
            provider: 'local',
          };
          return true;
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.useLogger(false);
    await app.init();
    streams = moduleFixture.get(StreamsService);
    profiles = moduleFixture.get(ProfilesService);
  });

  afterEach(async () => {
    if (app) await app.close();
    await journal.cleanup();
  });

  it('returns the stream status through the real HTTP controller', async () => {
    const stats = { number: 1, isRunning: false, status: 'Остановлен' };
    jest.spyOn(streams, 'findRunningStream').mockReturnValue({
      stats,
    } as FfmpegEngineService);
    await request(app.getHttpServer())
      .get('/streams/1/status')
      .expect(200)
      .expect(stats);
  });

  it('updates a stream from a form without overwriting another stream', async () => {
    await request(app.getHttpServer())
      .post('/streams/edit')
      .type('form')
      .send({ ...streamFixture(), number: '1', name: 'Edited via HTTP' })
      .expect(302)
      .expect('Location', '/');
    expect(memory.saved().streams).toEqual([
      { ...streamFixture(), name: 'Edited via HTTP' },
      streamFixture(2),
    ]);
  });

  it('saves HTTP-only mode and restores the original output', async () => {
    const edit = () =>
      request(app.getHttpServer()).post('/streams/edit').type('form');
    await edit()
      .send({ ...streamFixture(), output: '', httpEnabled: 'on' })
      .expect(302);
    expect(memory.saved().streams[0]).toMatchObject({
      httpEnabled: true,
      output: '',
    });
    await edit()
      .send({ ...streamFixture(), httpEnabled: 'on' })
      .expect(400);
    await edit().send(streamFixture()).expect(302);
    expect(memory.saved().streams[0]).toMatchObject({
      httpEnabled: false,
      output: streamFixture().output,
    });
  });

  it('keeps disabled UDP and validates HTTP routes and both switches', async () => {
    const edit = (values: object) =>
      request(app.getHttpServer())
        .post('/streams/edit')
        .type('form')
        .send({ ...streamFixture(), outputControls: '1', ...values });
    await edit({}).expect(400);
    await edit({ httpEnabled: 'on', httpPath: '/live/../x' }).expect(400);
    await edit({ httpEnabled: 'on', httpPath: '/live/ntv' }).expect(302);
    expect(memory.saved().streams[0]).toMatchObject({
      output: '',
      disabledOutput: streamFixture().output,
      httpPath: '/live/ntv',
      httpEnabled: true,
    });
    await edit({ number: 2, httpEnabled: 'on', httpPath: '/live/ntv' }).expect(
      400,
    );
    await edit({ udpEnabled: 'on', httpPath: '/live/ntv' }).expect(302);
    expect(memory.saved().streams[0]).toMatchObject({
      output: streamFixture().output,
      disabledOutput: '',
      httpEnabled: false,
    });
  });
  it('returns 409 for a duplicate stream without trying autostart', async () => {
    await request(app.getHttpServer())
      .post('/streams/create')
      .send({ ...streamFixture(), number: '1' })
      .timeout({ deadline: 3000 })
      .expect(409);
    expect(options.isAutostartStream).not.toHaveBeenCalled();
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('creates an HTTP channel with a custom path from the form', async () => {
    const httpPath = '/channel/mujskoe_kino';
    await request(app.getHttpServer())
      .post('/streams/create')
      .type('form')
      .send({
        ...streamFixture(3),
        outputControls: '1',
        httpEnabled: 'on',
        httpPath,
      })
      .expect(302);
    expect(memory.saved().streams[2]).toMatchObject({
      httpEnabled: true,
      httpPath,
    });
  });

  it('creates a stream with a numeric ID from a form', async () => {
    await request(app.getHttpServer())
      .post('/streams/create')
      .type('form')
      .send({ ...streamFixture(3), number: '3' })
      .expect(302);
    expect(memory.saved().streams[2].number).toBe(3);
    expect(options.isAutostartStream).toHaveBeenCalledTimes(1);
  });

  it('returns 400 for a malformed form without writing', async () => {
    await request(app.getHttpServer())
      .post('/streams/edit')
      .send({ number: 1 })
      .expect(400);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid stream number', async () => {
    await request(app.getHttpServer())
      .post('/streams/delete/confirm')
      .send({ number: '1.5' })
      .expect(400);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing stream on update', async () => {
    await request(app.getHttpServer())
      .post('/streams/edit')
      .send(streamFixture(3))
      .expect(404);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing stream on deletion', async () => {
    await request(app.getHttpServer())
      .post('/streams/delete/confirm')
      .send({ number: '3' })
      .expect(404);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 404 when the requested stream is not running', async () => {
    await request(app.getHttpServer()).get('/streams/3/status').expect(404);
  });

  it('completes the restart HTTP response after service operations', async () => {
    const restart = jest
      .spyOn(streams, 'restartRunningStream')
      .mockResolvedValue(true);
    await request(app.getHttpServer())
      .put('/streams/restart')
      .send({ number: 1 })
      .timeout({ deadline: 3000 })
      .expect(204);
    expect(restart).toHaveBeenCalledWith(1);
  });

  it('does not resurrect a stopped stream on restart', async () => {
    await request(app.getHttpServer())
      .put('/streams/restart')
      .send({ number: 1 })
      .expect(409);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 409 for a duplicate profile instead of leaving the request open', async () => {
    await request(app.getHttpServer())
      .post('/profiles/create')
      .send({ name: 'test-profile', params: '-version' })
      .timeout({ deadline: 3000 })
      .expect(409);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('returns 404 when editing a missing profile', async () => {
    await request(app.getHttpServer())
      .post('/profiles/edit')
      .send({ name: 'missing', params: '-version' })
      .timeout({ deadline: 3000 })
      .expect(404);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('uses the profile name rather than a supplied number for deletion', async () => {
    await request(app.getHttpServer())
      .post('/profiles/delete/confirm')
      .type('form')
      .send({ name: 'unused', number: 'test-profile' })
      .expect(302)
      .expect('Location', '/profiles');
    expect(memory.saved().profiles).toEqual([profileFixture()]);
  });

  it('refuses deletion of a referenced profile with the dependent streams', async () => {
    const response = await request(app.getHttpServer())
      .post('/profiles/delete/confirm')
      .send({ name: 'test-profile' })
      .expect(409);
    expect(response.body.message).toContain('1 (Test stream 1)');
    expect(response.body.message).toContain('2 (Test stream 2)');
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('does not report success after a storage write failure', async () => {
    memory.adapter.writeAsync.mockRejectedValueOnce(new Error('Disk failure'));
    await request(app.getHttpServer())
      .post('/streams/edit')
      .send({ ...streamFixture(), name: 'Not saved' })
      .expect(500);
    expect(memory.saved().streams[0]).toEqual(streamFixture());
  });

  it('completes a negative profile-service result as an error response', async () => {
    jest.spyOn(profiles, 'createProfile').mockResolvedValue(false);
    await request(app.getHttpServer())
      .post('/profiles/create')
      .send({ name: 'new', params: '-version' })
      .timeout({ deadline: 3000 })
      .expect(409);
  });
});
