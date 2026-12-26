import { BadRequestException } from '@nestjs/common';
import { BlockList, isIPv4 } from 'node:net';
import type { Stream } from './stream.interface';
import { outputHost } from './output-dns';

export function livePath(stream: Stream) {
  const path = stream.httpPath;
  if (path === undefined || path === '') return `/live/${stream.number}`;
  if (typeof path !== 'string' || !/^\/live\/[a-zA-Z0-9_-]{1,80}$/.test(path))
    throw new BadRequestException(
      'Укажите путь /live/имя (латиница, цифры, дефис, подчёркивание)',
    );
  return path;
}

export function validatePaths(streams: Stream[]) {
  const paths = new Set<string>();
  for (const stream of streams) {
    const path = livePath(stream);
    if (!stream.httpEnabled) continue;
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
export type HttpSettings = typeof defaults & { publicUrl?: string };

// Only an origin is published. Channel and playlist paths remain local settings.
export function publicOrigin(value: string = ''): string {
  if (typeof value === 'string') {
    if (!value) return '';
    const match = /^(?:https?:\/\/)?([^:/?#@\\%\s]+)(?::(\d{1,5}))?\/?$/iu.exec(
      value,
    );
    if (
      match &&
      (!match[2] || (Number(match[2]) > 0 && Number(match[2]) <= 65535))
    ) {
      const url = /^https?:\/\//i.test(value) ? value : `http://${value}`;
      if (outputHost(url)) return new URL(url).origin;
    }
  }
  throw new BadRequestException(
    'Укажите домен или публичный адрес HTTP(S) без пути, логина и параметров',
  );
}

export function validateHttp(s: HttpSettings) {
  const fail = (field: string) => {
    throw new BadRequestException(`Неверная настройка HTTP: ${field}`);
  };
  if (!s || !isIPv4(s.host)) fail('IPv4');
  if (s.publicUrl !== undefined) s.publicUrl = publicOrigin(s.publicUrl);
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
  const list = new BlockList();
  const networks = s.access.allowedNetworks;
  if (!Array.isArray(networks) || networks.length > 256) fail('список сетей');
  for (const network of networks) {
    if (typeof network !== 'string') fail('сеть');
    const [ip, bits = '32', extra] = network.split('/');
    if (
      !isIPv4(ip) ||
      extra !== undefined ||
      !/^(?:[0-9]|[12]\d|3[0-2])$/.test(bits)
    )
      fail('IPv4/CIDR');
    list.addSubnet(ip, Number(bits));
  }
  return list;
}
