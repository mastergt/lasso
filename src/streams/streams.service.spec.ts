import { BadRequestException, ConflictException } from '@nestjs/common';
import { EventEmitter } from 'events';
import { StreamsService } from './streams.service';
import { Stream } from './stream.interface';
import { EventsService } from '../events/events.service';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture, streamFixture } from '../../test/support/fixtures';
import { loggerStub } from '../../test/support/logger';

describe('StreamsService CRUD', () => {
  let memory: ReturnType<typeof memoryDatabase>;
  let service: StreamsService;
  let eventPipe: EventEmitter;

  beforeEach(() => {
    memory = memoryDatabase({
      streams: [streamFixture(1), streamFixture(2)],
      profiles: [profileFixture()],
    });
    eventPipe = new EventEmitter();
    service = new StreamsService(loggerStub(), memory.db, {
      eventPipe,
    } as EventsService);
    // isDbReady намеренно не испускается: автозапуск не входит в CRUD-тесты.
  });

  it('keeps the preferred URI across reordering and persists manual pause until resumed', async () => {
    const uri = streamFixture().inputs[0].uri;
    await service.setAutomation(1, false, uri, true);
    await service.topUriPriority(1, streamFixture().inputs[1].uri);
    const saved = memory.saved().streams[0];
    expect(saved.inputs[1].uri).toBe(uri);
    expect(saved.automation).toEqual({
      preferredUri: uri,
      offlineReturn: true,
      paused: true,
      failover: false,
    });
    await expect(
      service.updateStream({ ...saved, inputs: saved.inputs.slice(0, 1) }),
    ).rejects.toThrow('возврат');
    await service.setAutomation(1, false, uri);
    expect(memory.saved().streams[0].automation.paused).toBe(false);
    await service.setAutomation(1, false);
    expect(memory.saved().streams[0].automation).toBeUndefined();
  });
  it('updates a form string ID without overwriting the last stream', async () => {
    const edited = {
      ...streamFixture(),
      number: '1',
      name: 'Changed',
    } as unknown as Stream;
    await expect(service.updateStream(edited)).resolves.toBe(true);
    expect(memory.saved().streams).toEqual([
      { ...streamFixture(1), name: 'Changed' },
      streamFixture(2),
    ]);
    expect(edited.number).toBe('1');
  });

  it('does not update or delete a missing stream', async () => {
    await expect(service.updateStream(streamFixture(3))).resolves.toBe(false);
    await expect(service.deteleStream(3)).resolves.toBe(false);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
    expect(memory.saved().streams).toHaveLength(2);
  });

  it('can disable a legacy misconfigured stream without requiring a profile', async () => {
    await memory.storage.push('/streams[0]', {
      number: 1,
      name: 'Legacy',
      ffmpegProfile: 'missing',
      isActive: true,
    });
    await service.stopStream(1);
    expect(memory.saved().streams[0].isActive).toBe(false);
    expect(memory.saved().streams[1]).toEqual(streamFixture(2));
  });

  it('deletes only the selected stream when a form supplies a string ID', async () => {
    await expect(service.deteleStream('1' as unknown as number)).resolves.toBe(
      true,
    );
    expect(memory.saved().streams).toEqual([streamFixture(2)]);
  });

  it('rejects duplicates including a numeric-string ID', async () => {
    await expect(
      service.createStream({
        ...streamFixture(),
        number: '1',
      } as unknown as Stream),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('supports existing string IDs without creating duplicates', async () => {
    await memory.storage.push('/streams[0]/number', '1');
    await expect(service.createStream(streamFixture())).rejects.toBeInstanceOf(
      ConflictException,
    );
    await service.updateStream({ ...streamFixture(), name: 'Normalized' });
    expect(memory.saved().streams[0].number).toBe(1);
    expect(memory.saved().streams[1]).toEqual(streamFixture(2));
  });

  it('allows only one of two concurrent creates for the same ID', async () => {
    const results = await Promise.allSettled([
      service.createStream(streamFixture(3)),
      service.createStream(streamFixture(3)),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      memory.saved().streams.filter((row) => row.number === 3),
    ).toHaveLength(1);
  });

  it('normalizes input priorities and checkbox values on creation', async () => {
    const stream = streamFixture(3);
    stream.number = '3' as unknown as number;
    stream.inputs[0].priority = '2' as unknown as number;
    stream.inputs[0].isActive = 'on' as unknown as boolean;
    stream.inputs[1].priority = '1' as unknown as number;
    stream.inputs[1].isActive = 'false' as unknown as boolean;
    await service.createStream(stream);
    const saved = memory.saved().streams[2];
    expect(saved.number).toBe(3);
    expect(saved.inputs.map((input) => input.priority)).toEqual([1, 2]);
    expect(saved.inputs.map((input) => input.isActive)).toEqual([false, true]);
  });

  it('rejects a missing profile without creating a stream', async () => {
    await expect(
      service.createStream({ ...streamFixture(3), ffmpegProfile: 'missing' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('persists switching priorities across a storage reload', async () => {
    const backup = streamFixture().inputs[1].uri;
    await expect(service.topUriPriority(1, backup)).resolves.toBe(true);
    await memory.storage.reload();
    const stream = await service.findStream(1);
    expect(stream.inputs.map((input) => input.priority)).toEqual([1, 2]);
    expect(stream.inputs[0].uri).toBe(backup);
    expect(memory.saved().streams[1]).toEqual(streamFixture(2));
  });

  it('keeps the engine configuration current after successive updates', async () => {
    const engine = { params: streamFixture() };
    Object.assign(service, { runningStreams: [engine] });
    await service.topUriPriority(1, streamFixture().inputs[1].uri);
    expect(engine.params.inputs[0].uri).toBe(streamFixture().inputs[1].uri);
    await service.topUriPriority(1, streamFixture().inputs[0].uri);
    expect(engine.params.inputs[0].uri).toBe(streamFixture().inputs[0].uri);
  });

  it('does not save priorities for a missing stream or source', async () => {
    await expect(service.topUriPriority(1, 'missing')).resolves.toBe(false);
    await expect(service.topUriPriority(3, 'missing')).resolves.toBe(false);
    expect(memory.adapter.writeAsync).not.toHaveBeenCalled();
  });

  it('propagates a write failure without emitting a successful update', async () => {
    const updated = jest.fn();
    eventPipe.on('updateStream', updated);
    memory.adapter.writeAsync.mockRejectedValueOnce(new Error('Disk failure'));
    await expect(
      service.updateStream({ ...streamFixture(), name: 'Not saved' }),
    ).rejects.toThrow();
    expect(updated).not.toHaveBeenCalled();
    expect(memory.saved().streams[0]).toEqual(streamFixture());
  });
});
