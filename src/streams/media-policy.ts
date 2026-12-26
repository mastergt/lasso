import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { Profile } from '../profiles/profiles.interface';

const PROTOCOLS = [
  'http',
  'https',
  'tcp',
  'tls',
  'udp',
  'rtp',
  'rtsp',
  'rtmp',
  'srt',
];
// crypto нужен для сетевых HLS-источников с шифрованием; file/data/concat не разрешены.
const PROTOCOL_WHITELIST = [...PROTOCOLS, 'crypto'].join(',');

@Injectable()
export class MediaPolicy {
  constructor(@Optional() private readonly config?: ConfigService) {}

  public command(value?: string): string {
    const command = value || 'ffmpeg';
    const allowed = (this.config?.get('ffmpegCommands') || 'ffmpeg')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!allowed.includes(command) || /[\s\0]/.test(command)) {
      throw new BadRequestException(
        'Команда FFmpeg не разрешена; проверьте ffmpegCommands',
      );
    }
    return command;
  }

  public uri(value: string): string {
    try {
      if (typeof value !== 'string' || /[\s\x00-\x1f\x7f]/.test(value))
        throw new Error();
      const url = new URL(value);
      if (!PROTOCOLS.includes(url.protocol.slice(0, -1)) || !url.hostname)
        throw new Error();
      return value;
    } catch {
      throw new BadRequestException(
        'Разрешены только сетевые URI HTTP(S), UDP, RTP, RTSP, RTMP, SRT, TCP и TLS',
      );
    }
  }

  public validateProfile(profile: Profile): void {
    this.command(profile.command);
    if (
      !Array.isArray(profile.params) ||
      profile.params.length === 0 ||
      profile.params.some(
        (param) =>
          typeof param !== 'string' ||
          /^(?:\|\|?|&&|&|;|[<>]+|\d*[<>]+.*)$/.test(param) ||
          /[`]|\$\(/.test(param) ||
          (/^["']/.test(param) && !/^(['"]).*\1$/s.test(param)) ||
          /^-protocol_(?:white|black)list(?:=|$)/.test(param) ||
          /^['"]?--?(?:progress|stats_period)(?:=|['"]?$)/.test(param),
      )
    ) {
      throw new BadRequestException(
        'Профиль должен содержать аргументы FFmpeg без shell-команд и переопределения протоколов',
      );
    }
  }

  public arguments(
    profile: Profile,
    input: string,
    output: string,
    http = false,
  ): string[] {
    this.validateProfile(profile);
    this.uri(input);
    if (!http || output !== '') this.uri(output);
    let inputCount = 0;
    let outputCount = 0;
    const args: string[] = [];
    for (let param of profile.params) {
      // Совместимость с прежними отдельными маркерами в кавычках.
      if (/^(['"]).*\1$/.test(param)) param = param.slice(1, -1);
      if (param === '{{input}}') {
        inputCount++;
        args.push(input);
      } else if (param === '{{output}}') {
        outputCount++;
        if (!http) args.push('-protocol_whitelist', PROTOCOL_WHITELIST, output);
        else {
          if (
            args.at(-2) !== '-f' ||
            args.at(-1) !== 'mpegts' ||
            outputCount !== 1
          )
            throw new BadRequestException(
              'Для HTTP требуется выход -f mpegts {{output}}',
            );
          if (output) {
            if (
              !args.includes('-map') ||
              !/^udp:\/\//.test(output) ||
              /[|'\\]/.test(output)
            )
              throw new BadRequestException(
                'Для UDP + HTTP нужны UDP URI и явный -map в профиле',
              );
            args.pop();
            args.push(
              'tee',
              '-protocol_whitelist',
              'udp,pipe',
              `[f=mpegts:pat_period=0.1]pipe:4|[f=mpegts]${output}`,
            );
          } else
            args.push(
              '-pat_period',
              '0.1',
              '-protocol_whitelist',
              'pipe',
              'pipe:4',
            );
        }
      } else {
        if (/{{|}}/.test(param))
          throw new BadRequestException(
            'Маркеры {{input}} и {{output}} должны быть отдельными аргументами',
          );
        args.push(param);
      }
    }
    if (inputCount !== 1 || outputCount !== 1) {
      throw new BadRequestException(
        'Для запуска нужны ровно по одному маркеру {{input}} и {{output}}',
      );
    }
    return [
      '-progress',
      'pipe:3',
      '-protocol_whitelist',
      PROTOCOL_WHITELIST,
      ...args,
    ];
  }

  public probeArguments(uri: string): string[] {
    return [
      '-v',
      'error',
      '-protocol_whitelist',
      PROTOCOL_WHITELIST,
      '-show_entries',
      'stream=index,codec_type,codec_name:stream_disposition=attached_pic',
      '-analyzeduration',
      '1000000',
      '-probesize',
      '1048576',
      '-of',
      'json',
      this.uri(uri),
    ];
  }
}

// Разбор кавычек без shell, подстановок переменных и выполнения команд.
export function parseProfileParams(text: string): string[] {
  const args: string[] = [];
  let value = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (
      char === '\\' &&
      quote !== "'" &&
      i + 1 < text.length &&
      /[\s\\"']/.test(text[i + 1])
    ) {
      value += text[++i];
      started = true;
    } else if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? '' : char;
      started = true;
    } else if (/\s/.test(char) && !quote) {
      if (started) {
        args.push(value);
        value = '';
        started = false;
      }
    } else {
      value += char;
      started = true;
    }
  }
  if (quote)
    throw new BadRequestException('Незакрытая кавычка в параметрах FFmpeg');
  if (started) args.push(value);
  return args;
}
