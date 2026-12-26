import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';

// Keep the original URL (including options) in the launch plan. FFmpeg uses
// the system resolver at launch; the diagnostic lookup never gates delivery.
export function outputHost(uri: string) {
  if (!uri) return;
  try {
    const host = new URL(uri).hostname;
    if (isIP(host) || host.startsWith('[')) return;
    const name = domainToASCII(host).replace(/\.$/, '');
    if (
      name.length > 253 ||
      !name
        .split('.')
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    )
      return;
    return domainToASCII(host);
  } catch {
    return;
  }
}
// Normalize only the authority. Re-serializing the URL can alter FFmpeg options.
export function normalizeOutput(uri: string) {
  if (typeof uri !== 'string' || !/^udp:\/\//i.test(uri)) return uri;
  const host = outputHost(uri);
  if (!host) return uri;
  return uri.replace(
    /^udp:\/\/([^@/?#]*@)?([^:/?#]+)/i,
    (_, user) => `udp://${user ?? ''}${host}`,
  );
}
const active = new Map<string, Promise<string[]>>();
export async function inspectOutput(uri: string) {
  const host = outputHost(uri);
  if (!host) throw new BadRequestException('У сетевого выхода нет DNS-имени');
  let task = active.get(host);
  if (!task) {
    if (active.size >= 2)
      throw new ServiceUnavailableException(
        'Дождитесь завершения проверок DNS',
      );
    task = lookup(domainToASCII(host), { all: true })
      .then((rows) =>
        Array.from(new Set(rows.map((r) => r.address))).slice(0, 16),
      )
      .finally(() => active.delete(host));
    active.set(host, task);
  }
  let timer: NodeJS.Timeout;
  try {
    const addresses = await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(reject, 3000);
      }),
    ]);
    return { host, addresses };
  } catch {
    throw new ServiceUnavailableException(
      'Системный резолвер не вернул адрес за 3 секунды. Проверьте имя и DNS сервера.',
    );
  } finally {
    clearTimeout(timer);
  }
}
