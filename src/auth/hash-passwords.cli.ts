import { promises as fs } from 'fs';
import { resolve } from 'path';
import { hashPassword, isPasswordHash } from './password';

export async function hashUsers(data: {
  users?: unknown;
  [key: string]: unknown;
}) {
  if (!data || !Array.isArray(data.users))
    throw new Error('Invalid users section');
  const users = [];
  const names = new Set<string>();
  for (const user of data.users) {
    const externalOnly =
      user?.password === undefined &&
      typeof user?.zitadel_id === 'string' &&
      !!user.zitadel_id.trim();
    if (
      !user ||
      typeof user.username !== 'string' ||
      !user.username ||
      user.username.length > 128 ||
      names.has(user.username) ||
      (!externalOnly &&
        (typeof user.password !== 'string' ||
          !user.password ||
          user.password.length > 1024 ||
          (user.password.startsWith('scrypt$') &&
            !isPasswordHash(user.password))))
    ) {
      throw new Error('Invalid user credentials format');
    }
    names.add(user.username);
    if (externalOnly) {
      users.push(user);
      continue;
    }
    users.push({
      ...user,
      password: isPasswordHash(user.password)
        ? user.password
        : await hashPassword(user.password),
    });
  }
  return { ...data, users };
}

export async function convertFile(
  input: string,
  output: string,
): Promise<void> {
  if (resolve(input) === resolve(output))
    throw new Error('Input and output must be different files');
  const data = JSON.parse(await fs.readFile(input, 'utf8'));
  const converted = await hashUsers(data);
  // Только новый файл, без перезаписи рабочей БД и с закрытыми правами доступа.
  await fs.writeFile(output, JSON.stringify(converted, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--input' || args[2] !== '--output') {
    throw new Error(
      'Usage: npm run passwords:hash -- --input db.json --output NEW_FILE',
    );
  }
  await convertFile(args[1], args[3]);
  console.log(
    'Created a new configuration file with password hashes. The input file was not changed.',
  );
}

if (require.main === module) {
  main().catch(() => {
    console.error(
      'Password conversion failed. Check arguments, data format and output-file availability.',
    );
    process.exitCode = 1;
  });
}
