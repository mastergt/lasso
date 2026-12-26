import { EventEmitter, once } from 'node:events';
import { ServerResponse } from 'node:http';
import { AddressInfo, createServer } from 'node:net';
import { memoryDatabase } from '../../test/support/database';
import { profileFixture } from '../../test/support/fixtures';
import { ConfigService } from '../config/config.service';
import { HttpStreamer } from './http-streamer';
import {
  authority,
  bindings,
  livePath,
  validatePaths,
  defaults,
  normalizePublicUrl,
  validateHttp,
} from './http-settings';
import { TsChannel } from './ts-channel';
import { MediaPolicy } from './media-policy';

function packet(pid: number) {
  const b = Buffer.alloc(188);
  b.set([71, 64, pid, 16]);
  return b;
}
function client(ch: TsChannel, slow = false) {
  const res = Object.assign(new EventEmitter(), {
    writeHead: jest.fn(),
    flushHeaders: jest.fn(),
    destroy: jest.fn(),
    write: jest.fn(() => !slow),
  });
  ch.connect(res as unknown as ServerResponse, '127.0.0.1');
  return res;
}

describe('MPEG-TS HTTP', () => {
  it('accepts custom paths and escapes names for HTTP delivery', () => {
    const path = (httpPath: string) => livePath({ number: 42, httpPath });
    expect(path('')).toBe('/live/42');
    for (const value of [
      '/kino',
      '/channel/mujskoe_kino',
      '/tv/a/b-2.ts',
      '/film+1',
      '/a%20b',
    ])
      expect(path(value)).toBe(value);
    expect(path('/Моё кино')).toBe('/' + encodeURIComponent('Моё кино'));
    for (const value of [
      '//host/x',
      'x',
      '/a/..',
      '/%2e%2e/b',
      '/a%2fb',
      '/a?x',
      '/x#y',
      '/a\\b',
      '/bad%',
      '/x%0a',
    ])
      expect(() => path(value)).toThrow();
    expect(() =>
      validatePaths(
        [{ number: 1, httpEnabled: true, httpPath: '/playlist.m3u' }],
        defaults.playlist,
      ),
    ).toThrow(/плейлистом/);
  });
  it('keeps old configurations IPv4-only and uses separate ACLs', () => {
    expect(bindings(defaults)).toEqual([{ family: 'ipv4', host: '127.0.0.1' }]);
    const config = { ...defaults, mode: 'dual' as const, host6: '::1' };
    expect(bindings(config).map((b) => authority(b.host, config.port))).toEqual(
      ['127.0.0.1:8080', '[::1]:8080'],
    );
    expect(bindings({ ...config, mode: 'ipv6' })).toEqual([
      { family: 'ipv6', host: '::1' },
    ]);
    const acl = (...allowedNetworks: string[]) =>
      validateHttp({ ...config, access: { enabled: true, allowedNetworks } });
    expect(acl('::/0').check('127.0.0.1')).toBe(false);
    expect(acl('0.0.0.0/0').check('::1')).toBe(false);
    expect(acl('::/0').check('::ffff:127.0.0.1')).toBe(false);
    const mixed = acl('127.0.0.1', '2001:db8:ffff::/48', '::1');
    expect(mixed.check('::1')).toBe(true);
    expect(mixed.check('::2')).toBe(false);
    expect(mixed.check('2001:db8:ffff::abc')).toBe(true);
    expect(mixed.check('2001:db8:fffe::1')).toBe(false);
    expect(mixed.check('127.0.0.1')).toBe(true);
    for (const bad of [
      '::1/129',
      '::/',
      'fe80::a%lo',
      '::ffff:127.0.0.1',
      '::/01',
      '::/1/1',
    ])
      expect(() => acl(bad)).toThrow();
    for (const host6 of ['127.0.0.1', '::ffff:c000:201', '[::1]', ''])
      expect(() => validateHttp({ ...config, host6 })).toThrow();
  });
  it.each([
    ['tv.ru', 'http://tv.ru'],
    ['tv.ru:8080/media/', 'http://tv.ru:8080/media'],
    ['https://tv.ru/a/B-2///', 'https://tv.ru/a/B-2'],
    ['tv.ru:80', 'http://tv.ru:80'],
    ['https://tv.ru:443/', 'https://tv.ru:443'],
  ] as const)('normalizes %s', (value, expected) => {
    expect(normalizePublicUrl(value)).toBe(expected);
  });
  it('normalizes the public origin without copying the listening port', () => {
    expect(normalizePublicUrl('http.stream.example.ru')).toBe(
      'http://http.stream.example.ru',
    );
    expect(normalizePublicUrl('https://TV.example.ru:8443/')).toBe(
      'https://tv.example.ru:8443',
    );
    expect(normalizePublicUrl('пример.рф')).toBe(
      'http://xn--e1afmkfd.xn--p1ai',
    );
    expect(normalizePublicUrl('')).toBe('');
    for (const publicUrl of [
      'ftp://tv.ru',
      'https://user@tv.ru',
      'tv.ru/path/../x',
      'tv.ru/./x',
      'tv.ru/a//x',
      'tv.ru/%2e%2e',
      'tv.ru/media?x',
      'tv.ru/media#x',
      'tv.ru?x',
      'tv.ru:65536',
      'tv.ru\n#EXTINF',
      'bad..name',
      'tv.ru:0',
    ])
      expect(() => validateHttp({ ...defaults, publicUrl })).toThrow();
  });
  it('starts from the PAT before video random access, ignoring later audio', () => {
    const ch = new TsChannel('A', defaults);
    const video = packet(1),
      audio = packet(2);
    video.set([48, 1, 64, 0, 0, 1, 224], 3);
    audio.set([48, 1, 64, 0, 0, 1, 192], 3);
    const data = Buffer.concat([packet(0), video, packet(0), audio]);
    ch.write(data);
    expect(client(ch).write).toHaveBeenCalledWith(data);
  });
  it('keeps complete packets, starts from PAT and never mixes generations', () => {
    const ch = new TsChannel('A', defaults);
    const data = Buffer.concat([packet(2), packet(0), packet(3)]);
    ch.write(data.subarray(0, 200));
    ch.write(data.subarray(200));
    const res = client(ch);
    expect(res.write).toHaveBeenCalledWith(data.subarray(188));
    ch.write(data.subarray(0, 10));
    ch.reset();
    ch.write(packet(1));
    expect(res.write).toHaveBeenLastCalledWith(packet(1));
    expect(res.destroy).not.toHaveBeenCalled();
    ch.tick(defaults, Date.now() + 31000);
    expect(res.destroy).not.toHaveBeenCalled();
    ch.tick(defaults, Date.now() + 46000);
    expect(res.destroy).toHaveBeenCalled();
  });
  it('drops only a blocked client on buffer overrun', () => {
    jest.useFakeTimers();
    const ch = new TsChannel('B', defaults);
    const slow = client(ch, true),
      fast = client(ch);
    ch.write(packet(1));
    ch.write(packet(2));
    jest.advanceTimersByTime(2100);
    ch.write(packet(3));
    expect(fast.write).toHaveBeenCalledTimes(3);
    expect(slow.write).toHaveBeenCalledTimes(1);
    expect(slow.destroy).toHaveBeenCalledTimes(1);
    expect(ch.clients.size).toBe(1);
    expect(ch.bytes).toBe(188);
  });
  it('resumes buffered data on drain without duplicates', () => {
    const ch = new TsChannel('C', defaults);
    const res = client(ch, true);
    ch.write(packet(1));
    ch.write(packet(2));
    res.emit('drain');
    res.emit('drain');
    expect(res.write).toHaveBeenCalledTimes(2);
    expect(res.write).toHaveBeenLastCalledWith(packet(2));
  });
  it('isolates managed pipes and rejects tee injection', () => {
    const policy = new MediaPolicy();
    const p = profileFixture(),
      source = 'udp://127.0.0.1:1234';
    expect(policy.arguments(p, source, '', true)).toEqual(
      expect.arrayContaining(['pipe:3', 'pipe:4', '-pat_period']),
    );
    expect(() => policy.arguments(p, source, source, true)).toThrow(/map/);
    p.params.splice(2, 0, '-map', '0');
    expect(policy.arguments(p, source, source, true).at(-1)).toContain(
      'pipe:4|[f=mpegts]udp:',
    );
    expect(() =>
      policy.arguments(p, source, source + '|file:test', true),
    ).toThrow();
    expect(() =>
      validateHttp({
        ...defaults,
        access: { enabled: true, allowedNetworks: ['127.0.0.1/33'] },
      }),
    ).toThrow();
  });
  it('applies ACL to M3U and streams, caps clients and survives a busy port', async () => {
    const { db } = memoryDatabase({ streams: [], profiles: [] });
    await db.storage.push('/settings', {});
    const s = new HttpStreamer(db, {
      get: () => '3000',
    } as unknown as ConfigService);
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = (reserve.address() as AddressInfo).port;
    reserve.close();
    await once(reserve, 'close');
    const base = `http://127.0.0.1:${port}`;
    const settings = {
      ...defaults,
      enabled: true,
      port,
      maxClientsPerStream: 1,
    };
    try {
      await s.change('apply', settings);
      s.open(1, 'A');
      expect((await fetch(base + '/playlist.m3u')).status).toBe(403);
      expect((await fetch(base + '/live/1')).status).toBe(403);
      settings.access = { enabled: true, allowedNetworks: ['127.0.0.0/8'] };
      await s.change('apply', settings);
      expect(await (await fetch(base + '/playlist.m3u')).text()).toContain(
        base + '/live/1',
      );
      const live = await fetch(base + '/live/1');
      expect(live.status).toBe(200);
      await s.change('save', {
        ...settings,
        publicUrl: 'http.stream.example.ru/media/',
      });
      const published = 'http://http.stream.example.ru/media';
      expect(s.live(1).publicUrl).toBe(published);
      expect((await s.endpoint()).port).toBe(port);
      expect((await s.endpoint()).publicUrl).toBe(published);
      expect((await s.status()).publicUrl).toBe(published);
      for (const path of ['/live/1', '/playlist.m3u', '/media2/live/1'])
        expect((await fetch(base + path)).status).toBe(404);
      expect((await fetch(base + '/media/live/1?x=1')).status).toBe(503);
      expect(
        await (await fetch(base + '/media/playlist.m3u')).text(),
      ).toContain(published + '/live/1');
      await s.change('save', { ...settings, publicUrl: '' });
      expect((await fetch(base + '/live/1')).status).toBe(503);
      reserve.listen(0, '127.0.0.1');
      await once(reserve, 'listening');
      await expect(
        s.change('apply', {
          ...settings,
          port: (reserve.address() as AddressInfo).port,
        }),
      ).rejects.toThrow(/открыть/);
      expect((await s.status()).settings.port).toBe(port);
      expect((await s.status()).channels[0].clients.length).toBe(1);
      s.open(1, 'A', '/live/ntv');
      expect(() => s.open(2, 'B', '/live/ntv')).toThrow(/используется/);
      expect((await fetch(base + '/live/1')).status).toBe(404);
      expect(await (await fetch(base + '/playlist.m3u')).text()).toContain(
        base + '/live/ntv',
      );
      expect((await fetch(base + '/live/ntv')).status).toBe(200);
      await s.change('save', { ...settings, access: defaults.access });
      expect((await s.status()).channels[0].clients.length).toBe(0);
    } finally {
      s.onModuleDestroy();
      reserve.close();
    }
  });
});
