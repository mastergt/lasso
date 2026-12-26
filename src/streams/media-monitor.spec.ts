import { assess, trackInfo } from './media-monitor';
import { ErrorWindow, ProgressReader, FrameWindow } from './progress';
import { condition } from './monitoring.controller';
import { FfmpegStats } from './stream.interface';

const sample = {
  id: 1,
  bps: 6000000,
  cc: 0,
  tei: 0,
  pes: 0,
  psi: 0,
  syncBytes: 0,
  scrambled: 0,
  pcrErrors: 0,
  pat: true,
  pmt: true,
  sdt: false,
  pcr: true,
  limited: false,
  missing: [],
  pids: [],
};
describe('MPEG-TS diagnostics', () => {
  it('only reports observed frame deltas for a continuous minute', () => {
    jest.useFakeTimers();
    try {
      const frames = new FrameWindow();
      for (let n = 0; n <= 60; n++) {
        frames.record({ dropped: 100 + n, duplicated: 500 + 2 * n });
        jest.advanceTimersByTime(1000);
      }
      expect(frames.delta('dropped')).toBe('+60');
      expect(frames.delta('duplicated')).toBe('+120');
      jest.advanceTimersByTime(5000);
      expect(frames.delta('dropped')).toBe('—');
      frames.record({ dropped: 0, duplicated: 0 });
      expect(frames.delta('duplicated')).toBe('—');
    } finally {
      jest.useRealTimers();
    }
  });
  it('distinguishes bitrate fluctuations from a format change or removed track', () => {
    const video = {
      pid: 256,
      type: 'video',
      codec: 'H.264',
      format: { width: 1920, height: 1080 },
      bps: 5000000,
    };
    const audio = {
      pid: 257,
      type: 'audio',
      codec: 'AAC',
      language: 'rus',
      bps: 192000,
    };
    const first = trackInfo({
      ...sample,
      pids: [video, audio, { ...audio, pid: 258 }],
    });
    expect(first).toMatchObject({ video: 5000000, audio: 384000, note: '' });
    const next = trackInfo(
      { ...sample, pids: [{ ...video, bps: 4000000 }, audio] },
      first.formats,
    );
    expect(next.note).toBe('Исчезла дорожка PID 258');
    video.format.height = 720;
    expect(
      trackInfo({ ...sample, pids: [video, audio] }, next.formats).note,
    ).toBe('Изменение параметров PID 256');
  });
  it('reads split progress fields and forgets metrics absent from the next record', () => {
    const report = jest.fn();
    const reader = new ProgressReader(report);
    reader.write('fps=25.0\nspeed= 1.');
    reader.write(
      '01x\ndrop_frames=2\ndup_frames=4\nframe=13\nprogress=continue\nspeed=N/A\nprogress=end\n',
    );
    expect(report.mock.calls).toEqual([
      [13, 0, { fps: 25, speed: 1.01, dropped: 2, duplicated: 4 }],
      [0, 0, {}],
    ]);
  });
  it('expires diagnostic log entries after a minute', () => {
    jest.useFakeTimers();
    try {
      const w = new ErrorWindow();
      w.add('frame=500');
      w.add('Invalid data found');
      expect(w.count()).toBe(1);
      jest.advanceTimersByTime(60000);
      expect(w.count()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
  it('distinguishes lost diagnostics from an empty output', () => {
    expect(assess({ ...sample, bps: 0 }, 188).state).toBe(
      'Пропуск диагностики',
    );
    expect(assess({ ...sample, bps: 0 }, 0).state).toBe('Нет данных');
  });
  it('does not require SDT for an otherwise healthy SPTS', () => {
    expect(assess(sample, 0).state).toBe('Норма');
    expect(assess({ ...sample, missing: [257] }, 0).state).toBe(
      'Нет данных дорожки',
    );
  });
  it('identifies isolated PCR gaps and counts sync loss once per interval', () => {
    expect(assess({ ...sample, pcrErrors: 1 }, 0).state).toContain('PCR');
    expect(
      assess({ ...sample, pcrErrors: 1, cc: 2, syncBytes: 500 }, 0),
    ).toEqual({ errors: 4, state: 'Ошибки MPEG-TS' });
  });
});

describe('channel overview', () => {
  const running: FfmpegStats = {
    number: 1,
    inputNumber: 1,
    currentUri: '',
    isRunning: true,
    state: 'running',
    processAlive: true,
    status: 'Работает',
  };
  const quality = { source: 'HTTP MPEG-TS', current: sample, state: 'Норма' };
  it('keeps FFmpeg failures visible during initialization and separates PCR warnings', () => {
    const starting = { ...quality, state: 'Инициализация' };
    expect(condition(true, running, starting)).toBe('starting');
    expect(condition(true, { ...running, state: 'error' }, starting)).toBe(
      'issue',
    );
    expect(
      condition(true, running, { ...quality, state: 'Интервал PCR > 100 мс' }),
    ).toBe('warning');
  });
  it('distinguishes intentionally stopped streams from failed starts', () => {
    expect(condition(false, undefined, undefined)).toBe('stopped');
    expect(condition(true, undefined, undefined)).toBe('issue');
    expect(condition(true, { ...running, state: 'starting' }, undefined)).toBe(
      'starting',
    );
    expect(condition(true, { ...running, state: 'waiting' }, quality)).toBe(
      'issue',
    );
    expect(condition(true, { ...running, isAlerted: true }, quality)).toBe(
      'issue',
    );
  });
  it('never classifies absent, stale or incomplete diagnostics as healthy', () => {
    expect(condition(true, running, undefined)).toBe('unknown');
    expect(condition(true, running, { ...quality, current: undefined })).toBe(
      'unknown',
    );
    expect(
      condition(true, running, { ...quality, state: 'Пропуск диагностики' }),
    ).toBe('unknown');
    expect(condition(true, running, quality)).toBe('ok');
    expect(condition(true, running, { ...quality, state: 'Нет данных' })).toBe(
      'issue',
    );
  });
});
