import { hashPassword, isPasswordHash, verifyPassword } from './password';
import { convertFile, hashUsers } from './hash-passwords.cli';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('Password hashes and explicit conversion', () => {
  it('uses random salts and verifies scrypt hashes', async () => {
    const first = await hashPassword('long-password-123');
    const second = await hashPassword('long-password-123');
    expect(first).not.toBe(second);
    expect(isPasswordHash(first)).toBe(true);
    expect(await verifyPassword('long-password-123', first)).toBe(true);
    expect(await verifyPassword('wrong', first)).toBe(false);
  });

  it('allows legacy passwords only when explicitly enabled', async () => {
    expect(await verifyPassword('legacy', 'legacy')).toBe(false);
    expect(await verifyPassword('legacy', 'legacy', true)).toBe(true);
    expect(await verifyPassword('wrong', 'legacy', true)).toBe(false);
    expect(await verifyPassword('scrypt$bad', 'scrypt$bad', true)).toBe(false);
    expect(await verifyPassword('x'.repeat(1025), 'value', true)).toBe(false);
  });

  it('converts users without modifying the input object or existing hashes', async () => {
    const hash = await hashPassword('second-password');
    const data = {
      users: [
        { username: 'first', password: 'legacy' },
        { username: 'second', password: hash },
      ],
      streams: [],
    };
    const converted = await hashUsers(data);
    expect(data.users[0].password).toBe('legacy');
    expect(await verifyPassword('legacy', converted.users[0].password)).toBe(
      true,
    );
    expect(converted.users[1].password).toBe(hash);
  });

  it('writes only a new private output file and refuses overwrites', async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'lasso-password-test-'));
    try {
      const input = join(directory, 'input.json');
      const output = join(directory, 'output.json');
      const original = JSON.stringify({
        users: [{ username: 'test', password: 'legacy' }],
      });
      await fs.writeFile(input, original);
      await expect(convertFile(input, input)).rejects.toThrow();
      await convertFile(input, output);
      expect(await fs.readFile(input, 'utf8')).toBe(original);
      const saved = await fs.readFile(output, 'utf8');
      expect(saved).not.toContain('legacy');
      expect((await fs.stat(output)).mode & 0o777).toBe(0o600);
      await expect(convertFile(input, output)).rejects.toThrow();
      expect(await fs.readFile(output, 'utf8')).toBe(saved);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses ambiguous users and malformed hashes before creating migration output', async () => {
    await expect(
      hashUsers({
        users: [
          { username: 'same', password: 'legacy' },
          { username: 'same', password: 'other' },
        ],
      }),
    ).rejects.toThrow('Invalid user credentials format');
    await expect(
      hashUsers({ users: [{ username: 'test', password: 'scrypt$broken' }] }),
    ).rejects.toThrow('Invalid user credentials format');
  });
});
