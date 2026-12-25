import { BadRequestException, ConflictException } from '@nestjs/common';
import { ProfilesService } from './profiles.service';
import { StreamsService } from '../streams/streams.service';
import { EventsService } from '../events/events.service';
import { EventEmitter } from 'events';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { loggerStub } from '../../test/support/logger';

describe('ProfilesService CRUD', () => {
  let memory: ReturnType<typeof memoryDatabase>;
  let service: ProfilesService;

  beforeEach(() => {
    memory = memoryDatabase({
      streams: [],
      profiles: [profileFixture('first'), profileFixture('last')],
    });
    service = new ProfilesService(loggerStub(), memory.db);
  });

  it('does not delete the last profile for an unknown name', async () => {
    await expect(service.deteleProfile('missing')).resolves.toBe(false);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
    expect(memory.saved().profiles.map((profile) => profile.name)).toEqual([
      'first',
      'last',
    ]);
  });

  it('deletes only the named unused profile', async () => {
    await expect(service.deteleProfile('first')).resolves.toBe(true);
    expect(memory.saved().profiles).toEqual([profileFixture('last')]);
  });

  it('rejects empty names without writing', async () => {
    await expect(service.deteleProfile('')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('refuses deletion of a profile referenced by an inactive stream', async () => {
    await memory.storage.push('/streams[]', {
      ...streamFixture(),
      ffmpegProfile: 'first',
    });
    await expect(service.deteleProfile('first')).rejects.toThrow(
      'Профиль используется потоками: 1 (Test stream 1)',
    );
    expect(memory.saved().profiles).toHaveLength(2);
  });

  it('does not update a missing profile', async () => {
    await expect(service.saveProfile(profileFixture('missing'))).resolves.toBe(
      false,
    );
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('replaces parameters instead of merging old array elements', async () => {
    await service.saveProfile({ name: 'first', params: ['-version'] });
    expect(memory.saved().profiles).toEqual([
      { name: 'first', params: ['-version'] },
      profileFixture('last'),
    ]);
  });

  it('rejects duplicate names', async () => {
    await expect(
      service.createProfile(profileFixture('first')),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('allows only one of two concurrent creates for the same name', async () => {
    const results = await Promise.allSettled([
      service.createProfile(profileFixture('new')),
      service.createProfile(profileFixture('new')),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      memory.saved().profiles.filter((row) => row.name === 'new'),
    ).toHaveLength(1);
  });

  it('serializes profile deletion with stream creation', async () => {
    const streams = new StreamsService(loggerStub(), memory.db, {
      eventPipe: new EventEmitter(),
    } as EventsService);
    const results = await Promise.allSettled([
      streams.createStream({ ...streamFixture(), ffmpegProfile: 'first' }),
      service.deteleProfile('first'),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(memory.saved().streams).toHaveLength(1);
    expect(memory.saved().profiles[0].name).toBe('first');
  });
});
