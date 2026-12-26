export interface Stream {
  automation?: SourceAutomation;
  name: string;
  number: number;
  inputs?: StreamInput[]; // ? - временно. На переходный период.
  output: string;
  disabledOutput?: string;
  httpPath?: string;
  httpEnabled?: boolean;
  ffmpegProfile: string;
  isActive?: boolean;
}
export interface SourceAutomation {
  offlineReturn?: boolean;
  failover: boolean;
  preferredUri?: string;
  paused: boolean;
}

export interface StreamInput {
  uri: string;
  priority: number;
  isBroken: boolean;
  isActive: boolean;
  lastTimeCheck: number;
  lastSuccess?: number;
  probeStreak?: number;
  streams?: string[];
  scheduled?: SwitchTask;
}
export interface SwitchTask {
  at: string;
  status?:
    | 'requested'
    | 'priority'
    | 'unavailable'
    | 'expired'
    | 'cancelled'
    | 'failed'
    | 'started';
  finishedAt?: string;
}
export interface LogStream {
  reserveLabel?: string;
  failover?: boolean;
  automationPaused?: boolean;
  independentCore?: boolean;
  offlineReturn?: boolean;
  preferredNumber?: number;
  name: string;
  number: number;
  output: string;
  inputs: LogStreamInput[];
}
export interface LogStreamInput extends StreamInput {
  live?: boolean;
  canCheck?: boolean;
  probeLabel?: string;
  preferred?: boolean;
  diagnosticId?: string;
  trclass: string;
  status: string;
  buttonDisabled: boolean;
  taskLabel?: string;
  canCancel?: boolean;
}
export interface FfmpegStats {
  state?: 'stopped' | 'starting' | 'running' | 'stopping' | 'waiting' | 'error';
  desiredRunning?: boolean;
  processAlive?: boolean;
  outTimeUs?: number;
  metrics?: import('./progress').Metrics;
  lastProgressTime?: number;
  number: number;
  inputNumber: number;
  currentUri: string;
  pid?: number;
  isRunning: boolean;
  status: string;
  lastStartTime?: number;
  lastStartTimePretty?: string;
  lastWorkTimePretty?: string;
  lastStopTime?: number;
  restartCount?: number;
  lastError?: string;
  frame?: number;
  errorCount?: number;
  isAlerted?: boolean;
  closeEyesCount?: number;
}
export interface SaveStream extends Stream {
  method: 'create' | 'edit';
}
export interface FrontStream extends Stream {
  ffmpegStats: FfmpegStats;
}

export interface StreamStat {
  number: number;
  timestamps: Array<number>;
}

export interface StreamRestartEvent {
  stream: number;
  uri: string;
}
export interface FfprobeResult {
  reason?:
    | 'unavailable'
    | 'timeout'
    | 'invalid'
    | 'no-media'
    | 'system'
    | 'cancelled';
  isSuccess: boolean;
  data: string[];
}
export interface FfmpegStreamLog {
  isParsed: boolean;
  frame?: number;
  fps?: number;
  size?: number;
  time?: string;
  bitrate?: number;
  dup?: number;
  drop?: number;
  speed?: number;
}
export interface StreamOptions {
  isFfmpegLogParse: boolean;
  ffmpegLogParseInterval: number;
}
