// FFmpeg writes key=value blocks, not necessarily aligned with pipe reads.
export class ProgressReader {
  private line = '';
  private frame = 0;
  private time = 0;
  private overflow = false;

  constructor(
    private readonly report: (frame: number, timeUs: number) => void,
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
      this.report(this.frame, this.time);
      this.frame = this.time = 0;
      return;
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
