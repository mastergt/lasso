export interface Settings {
  settings: {
    httpServer?: import('../streams/http-settings').HttpSettings;
    refreshStreams?: RefreshStreams;
    reserveQuality?: ReserveQuality;
    isAutostartStream?: boolean;
    isFfmpegLogParse?: boolean;
    ffmpegLogParseInterval?: number;
  };
}

export interface ReserveQuality {
  enabled: boolean;
  channels: number[];
  interval: number;
  seconds: number;
  minKbps: number;
  maxCc: number;
  maxPes: number;
}

export function validReserveQuality(v: ReserveQuality): boolean {
  const range = (n: number, min: number, max: number) =>
    Number.isInteger(n) && n >= min && n <= max;
  return (
    !!v &&
    typeof v.enabled === 'boolean' &&
    Array.isArray(v.channels) &&
    (!v.enabled || v.channels.length > 0) &&
    v.channels.length <= 256 &&
    new Set(v.channels).size === v.channels.length &&
    v.channels.every((n) => Number.isSafeInteger(n) && n > 0) &&
    range(v.interval, 1, 1440) &&
    range(v.seconds, 5, 30) &&
    range(v.minKbps, 0, 1000000) &&
    range(v.maxCc, 0, 1000000) &&
    range(v.maxPes, 0, 1000000)
  );
}

export interface RefreshStreams {
  enabled?: boolean;
  interval?: number;
}

export function validInterval(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 86400;
}
