import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigService } from '../../src/config/config.service';
import { CommandJournal } from '../../src/streams/command-journal';
import { StreamsService } from '../../src/streams/streams.service';
import { loggerStub } from './logger';

export async function temporaryJournal() {
  const directory = await mkdtemp(join(tmpdir(), 'lasso-journal-'));
  const config = {
    get: (key: string) => (key === 'logpathdir' ? directory : undefined),
  } as ConfigService;
  return {
    directory,
    provider: {
      provide: CommandJournal,
      inject: [StreamsService],
      useFactory: (streams: StreamsService) =>
        new CommandJournal(streams, loggerStub(), config),
    },
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
