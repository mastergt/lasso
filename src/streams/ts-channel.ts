import { ServerResponse } from 'node:http';
import { HttpSettings } from './http-settings';

const TS = 188;
const MAX_BYTES = 8 * 1024 * 1024;
type Block = { data: Buffer; at: number };
type Position = { next: number; offset: number };
type Client = {
  res: ServerResponse;
  ip: string;
  since: number;
  bytes: number;
  next: number;
  offset: number;
  blocked: boolean;
  previous: number;
  mbps: number;
};

// Одна очередь на канал. У клиента только позиция чтения и буфер сокета.
export class TsChannel {
  path: string;
  get receiving() {
    return this.blocks.size > 0 && Date.now() - this.lastData < 3000;
  }
  readonly clients = new Set<Client>();
  private blocks = new Map<number, Block>();
  private first = 0;
  private end = 0;
  private pat?: Position;
  private keyframe?: Position;
  private tail = Buffer.alloc(0);
  private lastData = 0;
  private received = 0;
  private sample = Date.now();
  mbps = 0;
  bytes = 0;
  constructor(
    public name: string,
    private settings: HttpSettings,
  ) {}

  // Граница поколения FFmpeg: обрывок пакета и старые таблицы не переносим.
  reset() {
    this.blocks.clear();
    this.first = this.end;
    this.pat = this.keyframe = undefined;
    this.bytes = 0;
    this.tail = Buffer.alloc(0);
    for (const c of this.clients) {
      c.next = this.end;
      c.offset = 0;
    }
  }

  write(chunk: Buffer) {
    const data = this.tail.length ? Buffer.concat([this.tail, chunk]) : chunk;
    let start = 0,
      pos = 0;
    while (pos + TS <= data.length) {
      if (
        data[pos] !== 0x47 ||
        (pos + TS < data.length && data[pos + TS] !== 0x47)
      ) {
        if (pos > start) this.publish(data.subarray(start, pos));
        start = ++pos;
        continue;
      }
      if (data[pos + 1] & 0x40) {
        if ((data[pos + 1] & 0x1f) === 0 && data[pos + 2] === 0)
          this.pat = { next: this.end, offset: pos - start };
        // random_access_indicator у начала видео PES. У аудио он тоже бывает.
        const pes = pos + 5 + data[pos + 4];
        if (
          (data[pos + 3] & 0x30) === 0x30 &&
          data[pos + 4] > 0 &&
          data[pos + 5] & 0x40 &&
          pes + 4 <= pos + TS &&
          data.readUIntBE(pes, 3) === 1 &&
          (data[pes + 3] & 0xf0) === 0xe0
        )
          this.keyframe = this.pat;
      }
      pos += TS;
    }
    if (pos > start) this.publish(data.subarray(start, pos));
    this.tail = Buffer.from(data.subarray(pos));
  }

  private publish(data: Buffer) {
    const at = (this.lastData = Date.now());
    this.received += data.length;
    this.bytes += data.length;
    this.blocks.set(this.end++, { data, at });
    this.trim(at);
    for (const c of this.clients) if (!c.blocked) this.send(c);
  }

  private trim(now: number) {
    while (this.first < this.end) {
      const b = this.blocks.get(this.first);
      if (
        this.bytes <= MAX_BYTES &&
        this.blocks.size <= 4096 &&
        now - b.at <= this.settings.bufferMs
      )
        break;
      this.bytes -= b.data.length;
      this.blocks.delete(this.first++);
    }
    for (const c of this.clients) if (c.next < this.first) this.drop(c);
  }

  private send(c: Client) {
    while (c.next < this.end && !c.res.destroyed) {
      const b = this.blocks.get(c.next++);
      if (!b) return this.drop(c);
      const bytes = b.data.subarray(c.offset);
      c.offset = 0;
      c.bytes += bytes.length;
      if (!c.res.write(bytes)) {
        c.blocked = true;
        return;
      }
    }
  }

  connect(res: ServerResponse, ip: string) {
    const c: Client = {
      res,
      ip,
      since: Date.now(),
      bytes: 0,
      next: this.end,
      offset: 0,
      blocked: false,
      previous: 0,
      mbps: 0,
    };
    const start = [this.keyframe, this.pat].find(
      (p) => p && p.next >= this.first,
    );
    if (start) Object.assign(c, start);
    this.clients.add(c);
    res.on('drain', () => {
      if (this.clients.has(c)) {
        c.blocked = false;
        this.send(c);
      }
    });
    res.once('close', () => this.clients.delete(c));
    res.once('error', () => this.drop(c));
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.flushHeaders();
    this.send(c);
  }
  drop(c: Client) {
    this.clients.delete(c);
    c.res.destroy();
  }
  close() {
    for (const c of this.clients) this.drop(c);
    this.reset();
  }
  tick(settings: HttpSettings, now: number) {
    this.settings = settings;
    this.trim(now);
    const elapsed = now - this.sample;
    if (elapsed >= 1000) {
      this.mbps = (this.received * 0.008) / elapsed;
      this.received = 0;
      this.sample = now;
      for (const c of this.clients) {
        c.mbps = ((c.bytes - c.previous) * 0.008) / elapsed;
        c.previous = c.bytes;
      }
    }
    for (const c of this.clients) {
      if (
        now - Math.max(this.lastData, c.since) >=
        settings.clientTimeoutSec * 1000
      )
        this.drop(c);
    }
  }
}
