import { execFile } from 'child_process';
import { loggerStub } from '../../test/support/logger';
import { loggingSettings } from '../logger/logger.config';
import { OperationsService, HealthController } from './operations';
import { StatsService } from './stats.service';

describe('Operations', () => {
  it.each(['ENOENT', 'ETIMEDOUT'])('handles nvidia-smi %s', async (code) => {
    (execFile as unknown as jest.Mock).mockImplementationOnce(
      (_, args, options, done) => done({ code }),
    );
    expect(await new StatsService(loggerStub()).getStats()).toEqual([]);
    expect(execFile).toHaveBeenCalledWith(
      'nvidia-smi',
      expect.any(Array),
      expect.objectContaining({ timeout: 5000, shell: false }),
      expect.any(Function),
    );
  });

  it('preserves GPU column positions for unsupported sensors', async () => {
    (execFile as unknown as jest.Mock).mockImplementationOnce(
      (_, args, options, done) =>
        done(
          null,
          '# gpu,pwr,gtemp,sm,mem,enc,dec,rxpci,txpci\n0,23,-,4,5,6,7,8,9',
        ),
    );
    expect(await new StatsService(loggerStub()).getStats()).toEqual([
      [0, 23, '—', 4, 5, 6, 7, 8, 9],
    ]);
  });

  it('rotates both files and parses boolean console settings', () => {
    for (const isLogOut of ['false', '0', 'true', '1']) {
      const settings = loggingSettings({
        get: (key: string) =>
          ({ isLogOut, logsize: '2', logbackups: '4' })[key],
      } as never);
      expect(settings.categories.default.appenders.includes('console')).toBe(
        ['true', '1'].includes(isLogOut),
      );
      for (const file of [settings.appenders.app, settings.appenders.errorFile])
        expect(file).toMatchObject({ backups: 4, maxLogSize: 2097152 });
    }
  });

  it('gates readiness and exposes only operational stream fields', async () => {
    const scheduler = { isReady: false };
    const service = new OperationsService(
      { storage: { ready: async () => true, saveErrors: 2 } } as never,
      {
        isReady: true,
        findAllOnlineStreams: async () =>
          ['running', 'error'].map((state, number) => ({
            stats: {
              state,
              number,
              currentUri: 'private',
              lastProgressTime: 123,
            },
          })),
      } as never,
      { metrics: { restartsLastMinute: 3 } } as never,
      scheduler as never,
    );
    const health = new HealthController(service);
    expect(health.live()).toEqual({ status: 'ok' });
    await expect(health.ready()).rejects.toMatchObject({ status: 503 });
    scheduler.isReady = true;
    expect(await health.ready()).toEqual({ status: 'ok' });
    const metrics = await service.metrics();
    expect(metrics).toMatchObject({
      running: 1,
      errors: 1,
      saveErrors: 2,
      restartsLastMinute: 3,
    });
    expect(metrics.streams[0]).toEqual({
      number: 0,
      state: 'running',
      lastProgressTime: 123,
    });
  });
});
