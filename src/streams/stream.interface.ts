export interface Stream {
    name: string;
    number: number;
    inputs?: StreamInput[] // ? - временно. На переходный период.
    output: string;
    ffmpegProfile: string;
    isActive?: boolean;
}

export interface StreamInput {
    uri: string;
    priority: number;
    isBroken: boolean;
    isActive: boolean;
    lastTimeCheck: number;
    streams?: string[];
    scheduled?: {
        at: string
    }
}
export interface LogStream {
    name: string;
    number: number;
    inputs: LogStreamInput[]
}
export interface LogStreamInput extends StreamInput {
    trclass: string;
    status: string;
    buttonDisabled: boolean;
}
export interface Ffmpeg {
    number: number;
    inputNumber: number;
    pid?: number;
    isRunning?: boolean;
    isRunningPretty?: string;
    lastStartTime?: number;
    lastStartTimePretty?: string;
    lastWorkTimePretty?: string;
    lastStopTime?: number;
    restartCount?: number;
    lastError?: string;
    input?: string
    frame?: number
    errorCount?: number;
    isAlerted?: boolean;
    closeEyesCount?: number
}
export interface SaveStream extends Stream {
    method: 'create' | 'edit';
}
export interface FrontStream extends Stream {
    ffmpeg: Ffmpeg
}

export interface StreamStat {
    number: number;
    timestamps: Array<number>
}

export interface StreamRestartEvent {
    stream: number;
    uri: string;
}
export interface FfprobeResult {
    isSuccess: boolean
    data: string[]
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
