import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { isPasswordHash } from '../auth/password';
import { roles, User } from '../auth/auth.interface';
import {
  Settings,
  validInterval,
  validReserveQuality,
} from '../options/options.interface';
import { Profile } from '../profiles/profiles.interface';
import { MediaPolicy } from '../streams/media-policy';
import {
  defaults,
  validateHttp,
  validatePaths,
} from '../streams/http-settings';
import { normalizeStreamNumber } from '../streams/stream-number';
import { normalizeOutput } from '../streams/output-dns';
import { Stream } from '../streams/stream.interface';
import { validateTask } from '../streams/switch-time';

export const MAX_IMPORT = 2 * 1024 * 1024;
export interface Configuration extends Settings {
  profiles: Profile[];
  streams: Stream[];
  users: User[];
}

function requireValid(value: unknown, section: string): asserts value {
  if (!value)
    throw new BadRequestException(`Некорректная конфигурация: ${section}`);
}

function record(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): boolean {
  return typeof value === 'string' && !!value.trim();
}

export function checkbox(value: unknown): boolean {
  if (value === true || value === 'true' || value === 'on') return true;
  if (
    value === false ||
    value === 'false' ||
    value === undefined ||
    value === 'off'
  )
    return false;
  throw new BadRequestException('Некорректное значение флага активности');
}

export function readConfiguration(
  bytes: Buffer,
  policy: MediaPolicy,
  importing: boolean,
  legacy = true,
): Configuration {
  if (importing && bytes.length > MAX_IMPORT)
    throw new PayloadTooLargeException('Максимальный размер — 2 МиБ');
  let data: Configuration;
  try {
    data = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      (key, value) => {
        if (['__proto__', 'prototype', 'constructor'].includes(key))
          throw new Error();
        return value;
      },
    );
  } catch {
    throw new BadRequestException('Повреждён или недопустим JSON конфигурации');
  }
  requireValid(record(data), 'корневой объект');
  if (!importing) {
    data = { profiles: [], streams: [], users: [], settings: {}, ...data };
  }
  requireValid(
    Array.isArray(data.profiles) &&
      Array.isArray(data.streams) &&
      Array.isArray(data.users) &&
      record(data.settings),
    'profiles, streams, users, settings',
  );
  const { settings } = data;
  if (settings.reserveQuality !== undefined)
    requireValid(
      validReserveQuality(settings.reserveQuality),
      'проверка резервов',
    );
  if (settings.httpServer !== undefined) validateHttp(settings.httpServer);
  for (const flag of [settings.isAutostartStream, settings.isFfmpegLogParse]) {
    requireValid(
      flag === undefined || typeof flag === 'boolean',
      'флаг настроек',
    );
  }
  requireValid(
    settings.ffmpegLogParseInterval === undefined ||
      validInterval(settings.ffmpegLogParseInterval),
    'интервал журнала',
  );
  const refresh = settings.refreshStreams;
  if (refresh !== undefined) {
    requireValid(
      record(refresh) &&
        typeof refresh.enabled === 'boolean' &&
        (validInterval(refresh.interval) ||
          (!refresh.enabled &&
            (refresh.interval === undefined || refresh.interval === 0))),
      'интервал FFprobe',
    );
  }
  const users = new Set<string>();
  const subjects = new Set<string>();
  for (const user of data.users) {
    requireValid(
      text(user?.username) &&
        user.username.length <= 128 &&
        !users.has(user.username) &&
        (user.role === undefined || roles.includes(user.role)) &&
        (user.zitadel_id === undefined ||
          (text(user.zitadel_id) &&
            user.zitadel_id.trim() === user.zitadel_id &&
            user.zitadel_id.length <= 255 &&
            !subjects.has(user.zitadel_id))) &&
        (user.password === undefined
          ? !!user.zitadel_id
          : text(user.password) &&
            user.password.length <= 1024 &&
            (isPasswordHash(user.password) ||
              (legacy && !user.password.startsWith('scrypt$')))),
      'пользователи',
    );
    users.add(user.username);
    if (user.zitadel_id) subjects.add(user.zitadel_id);
  }
  requireValid(
    !importing ||
      data.users.some((user) => user.role === 'admin' && user.password),
    'нужен администратор с локальным паролем',
  );
  const profiles = new Map<string, Profile>();
  for (const profile of data.profiles) {
    requireValid(
      text(profile?.name) &&
        !profiles.has(profile.name) &&
        (profile.command === undefined || text(profile.command)),
      'имя или команда профиля',
    );
    policy.validateProfile(profile);
    profiles.set(profile.name, profile);
  }
  const numbers = new Set<number>();
  for (const stream of data.streams) {
    const number = normalizeStreamNumber(stream?.number);
    const profile = profiles.get(stream.ffmpegProfile);
    requireValid(
      !numbers.has(number) &&
        text(stream.name) &&
        profile &&
        Array.isArray(stream.inputs) &&
        stream.inputs.length,
      `поток ${number}`,
    );
    numbers.add(number);
    stream.number = number;
    stream.isActive = checkbox(stream.isActive);
    if (stream.httpEnabled !== undefined)
      requireValid(typeof stream.httpEnabled === 'boolean', 'HTTP-выход');
    if (stream.disabledOutput !== undefined && stream.disabledOutput !== '') {
      requireValid(stream.output === '', 'отключённый выход');
      policy.uri(stream.disabledOutput);
    }
    const uris = new Set<string>();
    const priorities = new Set<number>();
    const times = new Set<string>();
    for (const input of stream.inputs) {
      const priority = normalizeStreamNumber(input?.priority);
      requireValid(
        !priorities.has(priority) &&
          !uris.has(input.uri) &&
          (input.isBroken === undefined ||
            typeof input.isBroken === 'boolean') &&
          (input.lastTimeCheck === undefined ||
            (Number.isSafeInteger(input.lastTimeCheck) &&
              input.lastTimeCheck >= 0)) &&
          (input.lastSuccess === undefined ||
            (Number.isSafeInteger(input.lastSuccess) &&
              input.lastSuccess >= 0)) &&
          (input.probeStreak === undefined ||
            (Number.isInteger(input.probeStreak) &&
              Math.abs(input.probeStreak) <= 10)) &&
          (input.streams === undefined ||
            (Array.isArray(input.streams) &&
              input.streams.every((s) => typeof s === 'string'))),
        `источники потока ${number}`,
      );
      priorities.add(priority);
      uris.add(input.uri);
      input.priority = priority;
      input.isActive = checkbox(input.isActive);
      policy.uri(input.uri);
      if (input.scheduled !== undefined) {
        // Старые HH:mm без даты никогда не исполняются автоматически.
        if (!importing && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.scheduled?.at))
          continue;
        validateTask(input.scheduled);
        if (!input.scheduled.status) {
          requireValid(
            !times.has(input.scheduled.at),
            `одновременные задания потока ${number}`,
          );
          times.add(input.scheduled.at);
        }
      }
    }
    if (stream.automation !== undefined) {
      const a = stream.automation;
      requireValid(
        record(a) &&
          typeof a.failover === 'boolean' &&
          typeof a.paused === 'boolean' &&
          (a.offlineReturn === undefined ||
            (typeof a.offlineReturn === 'boolean' &&
              (!a.offlineReturn || !!a.preferredUri))) &&
          (a.preferredUri === undefined ||
            stream.inputs.some((i) => i.isActive && i.uri === a.preferredUri)),
        'автоматический выбор источника',
      );
    }
    stream.output = normalizeOutput(stream.output);
    policy.arguments(
      profile,
      stream.inputs[0].uri,
      stream.output,
      stream.httpEnabled,
    );
  }
  validatePaths(data.streams, (settings.httpServer ?? defaults).playlist);
  return data;
}
