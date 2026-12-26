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
  profiles?: ReserveProfile[];
  enabled: boolean;
  channels: number[];
  interval: number;
  timeout?: number;
  failures?: number;
  successes?: number;
  // Legacy snapshot fields accepted for compatibility.
  seconds?: number;
  minKbps?: number;
  maxCc?: number;
  maxPes?: number;
}
export type ReserveProfile = Pick<
  ReserveQuality,
  | 'channels'
  | 'timeout'
  | 'failures'
  | 'successes'
  | 'seconds'
  | 'minKbps'
  | 'maxCc'
  | 'maxPes'
> & {
  name: string;
  mode: 'observe' | 'return' | 'channel';
};

function validProfiles(plan: ReserveQuality) {
  if (plan.profiles === undefined) return true;
  if (!Array.isArray(plan.profiles) || plan.profiles.length > 64) return false;
  const names = new Set<string>(),
    assigned = new Set<number>();
  return plan.profiles.every((p) => {
    if (
      !p ||
      typeof p.name !== 'string' ||
      !p.name.trim() ||
      p.name.length > 64 ||
      /[\x00-\x1f\x7f]/.test(p.name) ||
      !['observe', 'return', 'channel'].includes(p.mode) ||
      Object.keys(p).some(
        (k) =>
          ![
            'name',
            'mode',
            'channels',
            'timeout',
            'failures',
            'successes',
            'seconds',
            'minKbps',
            'maxCc',
            'maxPes',
          ].includes(k),
      ) ||
      !validReserveQuality({
        enabled: false,
        interval: plan.interval,
        channels: p.channels,
        timeout: p.timeout,
        failures: p.failures,
        successes: p.successes,
        seconds: p.seconds,
        minKbps: p.minKbps,
        maxCc: p.maxCc,
        maxPes: p.maxPes,
      })
    )
      return false;
    const name = p.name.trim().toLowerCase();
    if (names.has(name)) return false;
    names.add(name);
    for (const n of p.channels) {
      if (!plan.channels.includes(n) || assigned.has(n)) return false;
      assigned.add(n);
    }
    return true;
  });
}

export function reserveFor(plan: ReserveQuality | undefined, number: number) {
  if (
    !plan?.enabled ||
    !validReserveQuality(plan) ||
    !plan.channels.includes(number)
  )
    return;
  const profile = plan.profiles?.find((p) => p.channels.includes(number));
  return {
    settings: {
      ...plan,
      timeout: profile?.timeout ?? plan.timeout ?? 5,
      failures: profile?.failures ?? plan.failures ?? 2,
      successes: profile?.successes ?? plan.successes ?? 2,
    },
    name: profile?.name,
    mode: profile?.mode ?? 'channel',
  };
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
    range(v.timeout ?? 5, 2, 15) &&
    range(v.failures ?? 2, 1, 10) &&
    range(v.successes ?? 2, 1, 10) &&
    range(v.seconds ?? 5, 5, 30) &&
    range(v.minKbps ?? 0, 0, 1000000) &&
    range(v.maxCc ?? 0, 0, 1000000) &&
    range(v.maxPes ?? 0, 0, 1000000) &&
    validProfiles(v)
  );
}

export interface RefreshStreams {
  enabled?: boolean;
  interval?: number;
}

export function validInterval(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 86400;
}
