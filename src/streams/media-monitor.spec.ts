import { assess } from './media-monitor';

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
