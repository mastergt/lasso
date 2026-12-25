export interface Settings {
  settings: {
    refreshStreams?: RefreshStreams;
    isAutostartStream?: boolean;
    isFfmpegLogParse?: boolean;
    ffmpegLogParseInterval?: number;
  };
}

export interface RefreshStreams {
  enabled?: boolean;
  interval?: number;
}

export function validInterval(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 86400;
}
