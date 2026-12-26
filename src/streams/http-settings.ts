import { BadRequestException } from '@nestjs/common';
import { BlockList, isIPv4, isIPv6 } from 'node:net';
import type { Stream } from './stream.interface';
import { outputHost } from './output-dns';

export function livePath(stream: Pick<Stream, 'number' | 'httpPath'>) {
  const path = stream.httpPath;
  if (path === undefined || path === '') return `/live/${stream.number}`;
  if (
    typeof path === 'string' &&
    /^\/(?!\/)/.test(path) &&
    !/[?#\\\p{Cc}]/u.test(path)
  ) {
    try {
      const parts = path.split('/').map(decodeURIComponent);
      if (
        parts.every(
          (part) => part !== '.' && part !== '..' && !/[/\\\p{Cc}]/u.test(part),
        )
      ) {
        // Use the same escaped path that a browser sends, including UTF-8 names.
        return new URL('http://localhost' + path.replaceAll(' ', '%20'))
          .pathname;
      }
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  throw new BadRequestException(
    'Укажите путь от / без параметров, фрагмента и переходов между каталогами, например /channel/mujskoe_kino',
  );
}

export function validatePaths(
  streams: Pick<Stream, 'number' | 'httpEnabled' | 'httpPath'>[],
  playlist?: HttpSettings['playlist'],
) {
  const paths = new Set<string>();
  for (const stream of streams) {
    const path = livePath(stream);
    if (!stream.httpEnabled) continue;
    if (playlist?.enabled && playlist.path === path)
      throw new BadRequestException(`HTTP-путь ${path} занят плейлистом`);
    if (paths.has(path))
      throw new BadRequestException(`HTTP-путь ${path} уже занят`);
    paths.add(path);
  }
}

export const defaults = {
  enabled: false,
  host: '127.0.0.1',
  port: 8080,
  bufferMs: 2000,
  maxClientsPerStream: 10,
  maxClientsTotal: 200,
  clientTimeoutSec: 45,
  access: { enabled: true, allowedNetworks: [] as string[] },
  playlist: { enabled: true, path: '/playlist.m3u' },
};
export type HttpSettings = typeof defaults & {
  publicUrl?: string;
  mode?: 'ipv4' | 'ipv6' | 'dual';
  host6?: string;
};

export function bindings(s: HttpSettings) {
  return [
    ...(s.mode === 'ipv6' ? [] : [{ family: 'ipv4' as const, host: s.host }]),
    ...(s.mode === 'dual' || s.mode === 'ipv6'
      ? [{ family: 'ipv6' as const, host: s.host6 }]
      : []),
  ];
}
export function listenConfig(s: HttpSettings) {
  return {
    host: s.host,
    host6: s.host6 ?? '::1',
    mode: s.mode ?? 'ipv4',
    port: s.port,
  };
}
export function sameBindings(a: HttpSettings, b: HttpSettings) {
  return (
    a.port === b.port &&
    JSON.stringify(bindings(a)) === JSON.stringify(bindings(b))
  );
}
export function authority(host: string, port: number) {
  return `${isIPv6(host) ? `[${host}]` : host}:${port}`;
}
function nativeV6(ip: string) {
  return (
    isIPv6(ip) &&
    !ip.includes('%') &&
    !new URL(`http://[${ip}]`).hostname.startsWith('[::ffff:')
  );
}

// Node's BlockList also matches IPv4 against mapped IPv6 ranges, including ::/0.
class AccessList {
  readonly v4 = new BlockList();
  readonly v6 = new BlockList();
  check(ip: string) {
    return isIPv4(ip)
      ? this.v4.check(ip)
      : nativeV6(ip) && this.v6.check(ip, 'ipv6');
  }
}

export function normalizePublicUrl(value: string = ''): string {
  if (typeof value === 'string') {
    if (!value) return '';
    const match =
      /^([^:/?#@\\%\s]+)(?::(\d{1,5}))?((?:\/[a-zA-Z0-9._~-]+)*)\/*$/u.exec(
        value.replace(/^https?:\/\//i, ''),
      );
    if (
      match &&
      !match[3].split('/').some((part) => part === '.' || part === '..') &&
      (!match[2] || (Number(match[2]) > 0 && Number(match[2]) <= 65535))
    ) {
      const url = /^https?:\/\//i.test(value) ? value : `http://${value}`;
      if (outputHost(url)) {
        const { protocol, hostname } = new URL(url);
        return `${protocol}//${hostname}${match[2] ? ':' + Number(match[2]) : ''}${match[3]}`;
      }
    }
  }
  throw new BadRequestException(
    'Укажите домен с необязательным портом и префиксом, например https://tv.example.ru/media',
  );
}

export function validateHttp(s: HttpSettings) {
  const fail = (field: string) => {
    throw new BadRequestException(`Неверная настройка HTTP: ${field}`);
  };
  if (
    !s ||
    (s.mode !== undefined && !['ipv4', 'ipv6', 'dual'].includes(s.mode))
  )
    fail('режим IP');
  if (s.mode !== 'ipv6' && !isIPv4(s.host)) fail('IPv4');
  if (s.mode === 'ipv6' && !isIPv4(s.host)) s.host = defaults.host;
  if (s.mode !== undefined && s.mode !== 'ipv4' && !nativeV6(s.host6))
    fail('IPv6');
  if (s.host6 !== undefined) {
    if (nativeV6(s.host6))
      s.host6 = new URL(`http://[${s.host6}]`).hostname.slice(1, -1);
    else delete s.host6;
  }
  if (s.publicUrl !== undefined) s.publicUrl = normalizePublicUrl(s.publicUrl);
  for (const flag of [s.enabled, s.access?.enabled, s.playlist?.enabled])
    if (typeof flag !== 'boolean') fail('переключатель');
  for (const [field, min, max] of [
    ['port', 1, 65535],
    ['bufferMs', 100, 10000],
    ['maxClientsPerStream', 1, 1000],
    ['maxClientsTotal', 1, 2000],
    ['clientTimeoutSec', 1, 120],
  ] as const) {
    if (!Number.isInteger(s[field]) || s[field] < min || s[field] > max)
      fail(field);
  }
  if (
    typeof s.playlist.path !== 'string' ||
    !/^\/[\w-]{1,80}\.m3u$/.test(s.playlist.path)
  )
    fail('путь M3U');
  const list = new AccessList();
  const networks = s.access.allowedNetworks;
  if (!Array.isArray(networks) || networks.length > 256) fail('список сетей');
  for (const network of networks) {
    if (typeof network !== 'string') fail('сеть');
    const [ip, prefix, extra] = network.split('/');
    const v4 = isIPv4(ip);
    const max = v4 ? 32 : 128;
    const bits = prefix ?? String(max);
    if (
      (!v4 && !nativeV6(ip)) ||
      extra !== undefined ||
      !/^(0|[1-9]\d{0,2})$/.test(bits) ||
      Number(bits) > max
    )
      fail('IPv4/IPv6/CIDR');
    if (v4) list.v4.addSubnet(ip, Number(bits));
    else list.v6.addSubnet(ip, Number(bits), 'ipv6');
  }
  return list;
}
