import { spawn } from 'child_process';
import { exec } from 'node:child_process';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture, streamFixture } from '../../test/support/fixtures';

describe('Test isolation', () => {
  it('uses real JsonDB indexing and saves only into memory', async () => {
    const memory = memoryDatabase({
      streams: [streamFixture()],
      profiles: [profileFixture()],
    });
    expect(await memory.storage.getIndex('/streams', '1', 'number')).toBe(-1);
    await memory.storage.push('/streams[0]/name', 'Updated');
    await memory.storage.reload();
    expect((await memory.storage.getData('/streams[0]')).name).toBe('Updated');
    expect(memory.saved().streams).toHaveLength(1);
  });

  it('fails before starting a real external process', () => {
    expect(() => spawn('ffmpeg', [])).toThrow(
      'Real child processes are forbidden in tests',
    );
    expect(() => exec('ffprobe')).toThrow(
      'Real child processes are forbidden in tests',
    );
  });
});
