import { Injectable, Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import { ConfigService } from '../config/config.service';

export type Point = {
  video?: number;
  audio?: number;
  note?: string;
  counts?: number[];
  at: number;
  bps: number;
  errors: number;
  state: string;
  dropped: number;
};
export type Incident = { at: number; state: string };

// Each flush is one atomic statement. Merge partial windows across restarts.
const save = `WITH input AS (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS
 x(channel bigint, at bigint, bps bigint, errors bigint, state text, dropped bigint, event boolean, video bigint,audio bigint,note text)
), incidents AS (
 INSERT INTO lasso_incident SELECT channel,to_timestamp(at/1000.0),state FROM input WHERE event
 UNION ALL SELECT channel,to_timestamp(at/1000.0),note FROM input WHERE note IS NOT NULL
 ON CONFLICT DO NOTHING
)
INSERT INTO lasso_quality(channel,bucket,period,samples,bits_sum,errors,bad,dropped,video_sum,audio_sum,track_samples,switches)
 SELECT channel,to_timestamp((at/(period*1000))*period),period,count(*),sum(bps),
 sum(errors),count(*) FILTER(WHERE state NOT IN ('Норма','Инициализация')),sum(dropped),
 coalesce(sum(video),0),coalesce(sum(audio),0),count(video),count(*) FILTER(WHERE note LIKE 'Смена входа%')
 FROM input CROSS JOIN (VALUES(10),(60)) periods(period) GROUP BY 1,2,3
 ON CONFLICT(channel,period,bucket) DO UPDATE SET
 samples=lasso_quality.samples+excluded.samples,bits_sum=lasso_quality.bits_sum+excluded.bits_sum,
 errors=lasso_quality.errors+excluded.errors,bad=lasso_quality.bad+excluded.bad,
 video_sum=lasso_quality.video_sum+excluded.video_sum,audio_sum=lasso_quality.audio_sum+excluded.audio_sum,
 track_samples=lasso_quality.track_samples+excluded.track_samples,switches=lasso_quality.switches+excluded.switches,
 dropped=lasso_quality.dropped+excluded.dropped`;

@Injectable()
export class QualityHistory {
  private pool?: Pool;
  private timer?: NodeJS.Timeout;
  private busy = false;
  private nextCleanup = 0;
  private pending: Array<Point & { channel: number; event: boolean }> = [];
  private log = new Logger(QualityHistory.name);
  status = 'Отключена';
  lost = 0;
  constructor(private config: ConfigService) {}
  async onModuleInit() {
    const connectionString = this.config.get('mediaDatabaseUrl');
    if (!connectionString || this.config.get('mediaEnabled') !== 'true') return;
    try {
      const { Pool } = await import('pg');
      this.pool = new Pool({
        connectionString,
        max: 3,
        connectionTimeoutMillis: 1500,
        statement_timeout: 2500,
        query_timeout: 3500,
      });
      this.pool.on('error', () => this.failed());
      this.status = 'Ожидание';
      this.timer = setInterval(() => void this.flush(), 10000);
      this.timer.unref();
    } catch {
      this.failed();
    }
  }
  private failed() {
    if (this.status !== 'Недоступна')
      this.log.warn('История качества PostgreSQL недоступна');
    this.status = 'Недоступна';
  }
  record(channel: number, point: Point, event: boolean) {
    if (!this.pool) return;
    if (this.pending.length >= 4096) {
      this.lost++;
      return;
    }
    this.pending.push({ ...point, channel, event });
  }
  private async flush() {
    if (this.busy || !this.pool) return;
    this.busy = true;
    const batch = this.pending;
    this.pending = [];
    try {
      await this.pool.query(save, [JSON.stringify(batch)]);
      batch.length = 0;
      this.status = 'Доступна';
      if (Date.now() > this.nextCleanup) {
        this.nextCleanup = Date.now() + 3600000;
        await this.pool.query(`DELETE FROM lasso_quality WHERE
     (period=10 AND bucket<now()-interval '24 hours') OR
     (period=60 AND bucket<now()-interval '30 days');
     DELETE FROM lasso_incident WHERE at<now()-interval '90 days'`);
      }
    } catch {
      this.lost += batch.length;
      this.failed();
    } finally {
      this.busy = false;
    }
  }
  async read(channel: number, period: number) {
    if (!this.pool || this.pool.waitingCount >= 4) return;
    try {
      const result = await this.pool.query(
        `SELECT floor(extract(epoch from bucket)/$4)*$4*1000 AS at,
    sum(video_sum)/nullif(sum(track_samples),0) AS video,sum(audio_sum)/nullif(sum(track_samples),0) AS audio,sum(switches) AS switches,
    sum(bits_sum)/sum(samples) AS bps,sum(errors) errors,sum(bad) bad,sum(dropped) dropped,sum(samples) samples FROM lasso_quality
    WHERE channel=$1 AND period=$2 AND bucket>=now()-$3::interval GROUP BY 1 ORDER BY 1`,
        [
          channel,
          period,
          period === 10 ? '24 hours' : '30 days',
          period === 10 ? 120 : 3600,
        ],
      );
      const events = await this.pool.query(
        `SELECT extract(epoch from at)*1000 as at,state
    FROM lasso_incident WHERE channel=$1 ORDER BY lasso_incident.at DESC LIMIT 50`,
        [channel],
      );
      return { points: result.rows, events: events.rows };
    } catch {
      this.failed();
    }
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.flush();
    await this.pool?.end().catch(() => this.failed());
  }
}
