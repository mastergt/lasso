import { MutationQueue } from './mutation-queue';

describe('MutationQueue', () => {
  it('keeps later operations available after a rejected operation', async () => {
    const queue = new MutationQueue();
    const first = queue.run(async () => {
      throw new Error('Write failed');
    });
    const second = queue.run(async () => 'saved');
    await expect(first).rejects.toThrow('Write failed');
    await expect(second).resolves.toBe('saved');
  });
});
