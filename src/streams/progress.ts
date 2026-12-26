export type Metrics = {
  fps?: number;
  speed?: number;
  dropped?: number;
  duplicated?: number;
};

// Keep the last reading per second. A newly attached controller has no
// baseline for earlier frames, and counters belong to a single process.
export class FrameWindow {
  private samples: { at: number; metrics: Metrics }[] = [];
  reset() {
    this.samples = [];
  }
  record(metrics?: Metrics) {
    const now = Math.floor(Date.now() / 1000);
    const last = this.samples.at(-1);
    if (
      !metrics ||
      (last &&
        (now < last.at ||
          now - last.at > 4 ||
          metrics.dropped < last.metrics.dropped ||
          metrics.duplicated < last.metrics.duplicated))
    )
      this.reset();
    if (!metrics) return;
    if (this.samples.at(-1)?.at === now) this.samples.pop();
    while (this.samples.length && this.samples[0].at < now - 60)
      this.samples.shift();
    this.samples.push({ at: now, metrics });
  }
  delta(key: 'dropped' | 'duplicated') {
    const first = this.samples[0],
      last = this.samples.at(-1);
    if (
      !first ||
      last.at - first.at < 59 ||
      Math.floor(Date.now() / 1000) - last.at > 4 ||
      first.metrics[key] == null ||
      last.metrics[key] == null
    )
      return '—';
    return `+${last.metrics[key] - first.metrics[key]}`;
  }
}

// Count matching diagnostic lines in a bounded window, independent of retries.
export class ErrorWindow {
  private buckets = new Map<number, number>();
  add(line: string) {
    if (!/\b(error|failed|invalid|corrupt|failure)\b/i.test(line)) return;
    const now = Math.floor(Date.now() / 1000);
    this.buckets.set(now, (this.buckets.get(now) ?? 0) + 1);
    if (this.buckets.size > 60) this.count();
  }
  count() {
    const now = Math.floor(Date.now() / 1000);
    let total = 0;
    for (const [at, n] of this.buckets)
      if (at <= now - 60 || at > now) this.buckets.delete(at);
      else total += n;
    return total;
  }
}
// FFmpeg writes key=value blocks, not necessarily aligned with pipe reads.
export class ProgressReader {
  private metrics: Metrics = {};
  private line = '';
  private frame = 0;
  private time = 0;
  private overflow = false;

  constructor(
    private readonly report: (
      frame: number,
      timeUs: number,
      metrics: Metrics,
    ) => void,
  ) {}

  write(chunk: Buffer | string) {
    const lines = String(chunk).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!this.overflow) this.line += lines[i];
      if (this.line.length > 256) this.overflow = true;
      if (i === lines.length - 1) break;
      if (!this.overflow) this.parse(this.line.trim());
      this.overflow = false;
      this.line = '';
    }
  }

  private parse(line: string) {
    if (/^progress=(continue|end)$/.test(line)) {
      this.report(this.frame, this.time, this.metrics);
      this.metrics = {};
      this.frame = this.time = 0;
      return;
    }
    const metric =
      /^(fps|speed|drop_frames|dup_frames)=\s*(\d+(?:\.\d+)?)x?$/.exec(line);
    if (metric && Number.isFinite(+metric[2])) {
      const key = {
        fps: 'fps',
        speed: 'speed',
        drop_frames: 'dropped',
        dup_frames: 'duplicated',
      } as const;
      this.metrics[key[metric[1]]] = +metric[2];
    }
    const field = /^(frame|out_time_us|out_time_ms)=\s*(\d+)$/.exec(line);
    if (field && Number.isSafeInteger(Number(field[2]))) {
      // FFmpeg's legacy out_time_ms also contains microseconds.
      if (field[1] === 'frame') this.frame = Number(field[2]);
      else this.time = Number(field[2]);
    }
    const clock = /^out_time=(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?$/.exec(
      line,
    );
    if (clock) {
      const us =
        (+clock[1] * 3600 + +clock[2] * 60 + +clock[3]) * 1000000 +
        Number((clock[4] || '').padEnd(6, '0'));
      if (Number.isSafeInteger(us)) this.time = us;
    }
  }
}
