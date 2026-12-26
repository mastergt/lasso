import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { HttpSettings, authority, bindings } from './http-settings';

type ChannelReport = {
  id: number;
  bytes: number;
  mbps: number;
  receiving: boolean;
  clients: { ip: string; since: number; bytes: number; mbps: number }[];
};

// Single ordered pipe: u32 payload length, u64 channel (0 = JSON), payload.
// Never pause FFmpeg or let a slow HTTP child grow the Node queue indefinitely.
export class RustHttp {
  private child: ChildProcessWithoutNullStreams;
  private closed = false;
  private partial = '';
  private sequence = 0;
  private pending?: { seq: number; finish: (ok: boolean) => void };
  private gaps = new Set<number>();
  private blockedTicks = 0;
  private readonly progress = () => {
    this.blockedTicks = 0;
  };
  private lastReport = 0;
  reports = new Map<number, ChannelReport>();
  dropped = 0;
  families: string[] = [];

  constructor(private readonly failed: () => void) {}
  async bind(settings: HttpSettings) {
    const child = (this.child = spawn(
      resolve('http-engine/target/release/lasso-http'),
      [
        bindings(settings)
          .map((b) => authority(b.host, settings.port))
          .join(','),
      ],
      { stdio: 'pipe', env: {} },
    ));
    child.stderr.resume();
    child.on('error', this.fail);
    child.once('exit', this.fail);
    child.stdin.on('error', this.fail);
    // Telemetry and logging are not required to deliver media.
    child.stdout.on('error', () => this.reports.clear());
    child.stderr.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      this.partial += text;
      if (this.partial.length > 2 * 1024 * 1024) {
        this.partial = '';
        return;
      }
      const lines = this.partial.split('\n');
      this.partial = lines.pop();
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (Array.isArray(row.families)) this.families = row.families;
          if (row.ready && this.pending?.seq === 0) this.pending.finish(true);
          else if (this.pending && row.seq === this.pending.seq)
            this.pending.finish(row.ok !== false);
          else if (Array.isArray(row.channels)) {
            const reports = new Map<number, ChannelReport>();
            for (const r of row.channels) {
              if (
                Number.isSafeInteger(r.id) &&
                Number.isFinite(r.mbps) &&
                Number.isFinite(r.bytes) &&
                Array.isArray(r.clients) &&
                r.clients.every(
                  (c) =>
                    typeof c?.ip === 'string' &&
                    Number.isFinite(c.mbps) &&
                    Number.isFinite(c.bytes) &&
                    Number.isFinite(c.since),
                )
              )
                reports.set(r.id, r);
            }
            this.reports = reports;
            this.lastReport = Date.now();
          }
        } catch {
          /* Ignore malformed telemetry without interrupting delivery. */
        }
      }
    });
    await this.wait(0);
  }
  private wait(seq: number) {
    return new Promise<void>((accept, reject) => {
      if (this.closed) return reject(new Error('lasso-http unavailable'));
      const timer = setTimeout(() => this.fail(), 4000);
      this.pending = {
        seq,
        finish: (ok) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (ok) accept();
          else reject(new Error('lasso-http unavailable'));
        },
      };
    });
  }
  configure(settings: HttpSettings) {
    const seq = ++this.sequence;
    const ack = this.wait(seq);
    this.command({ op: 'configure', seq, settings });
    return ack;
  }
  private fail = () => {
    if (this.closed) return;
    this.close();
    this.failed();
  };
  close() {
    this.closed = true;
    this.pending?.finish(false);
    this.child?.stdin.destroy();
    const child = this.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
      return;
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    child.kill('SIGKILL');
    return exited;
  }
  tick() {
    if (Date.now() - this.lastReport > 3500) this.reports.clear();
    // Only a blocked media pipe triggers recovery, never a missing report.
    if (this.child.stdin.writableLength && ++this.blockedTicks >= 6)
      this.fail();
  }
  private frame(id: number, data: Buffer) {
    if (this.closed) return;
    try {
      if (
        !data.length ||
        data.length > 1048576 ||
        this.child.stdin.writableLength > 5 * 1024 * 1024
      )
        return this.fail();
      const frame = Buffer.allocUnsafe(12 + data.length);
      frame.writeUInt32BE(data.length);
      frame.writeBigUInt64BE(BigInt(id), 4);
      data.copy(frame, 12);
      this.child.stdin.write(frame, this.progress);
    } catch {
      this.fail();
    }
  }
  private command(message: object) {
    this.frame(0, Buffer.from(JSON.stringify(message)));
  }
  open(id: number, name: string, path: string) {
    this.command({ op: 'open', id, name, path });
  }
  reset(id: number) {
    this.command({ op: 'reset', id });
  }
  remove(id: number) {
    this.gaps.delete(id);
    this.reports.delete(id);
    this.command({ op: 'remove', id });
  }
  write(id: number, data: Buffer) {
    if (this.closed || !data.length) return;
    if (this.child.stdin.writableLength >= 4 * 1024 * 1024) {
      this.dropped += data.length;
      this.gaps.add(id);
      return;
    }
    if (this.gaps.delete(id)) this.reset(id);
    this.frame(id, data);
  }
}
