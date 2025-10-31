export interface Settings {
    settings: {
        refreshStreams?: RefreshStreams
        isAutostartStream?: boolean;
        isFfmpegLogParse?: boolean;
        ffmpegLogParseInterval?: number;
    }
}

export interface RefreshStreams {
    enabled?: boolean;
    interval?: number
}