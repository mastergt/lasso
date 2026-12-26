import { normalizeOutput, outputHost, inspectOutput } from './output-dns';
import { MediaPolicy } from './media-policy';
import { profileFixture } from '../../test/support/fixtures';

describe('UDP DNS output', () => {
  it('keeps FFmpeg options and sends ASCII names in both output modes', () => {
    const output = normalizeOutput('udp://тест.рф:7777?pkt_size=1316&ttl=5');
    expect(output).toBe('udp://xn--e1aybc.xn--p1ai:7777?pkt_size=1316&ttl=5');
    const profile = profileFixture();
    profile.params.splice(2, 0, '-map', '0:v');
    for (const http of [true, false]) {
      const args = new MediaPolicy().arguments(
        profile,
        'http://example.invalid/in',
        output,
        http,
      );
      expect(args.at(-1).endsWith(output)).toBe(true);
    }
    expect(outputHost('udp://239.1.1.1:1234')).toBeUndefined();
    expect(outputHost('udp://[::1]:1234')).toBeUndefined();
  });
  it('only exposes the host and system addresses', async () => {
    const response = await inspectOutput('udp://localhost:5000?key=private');
    expect(response.host).toBe('localhost');
    expect(response.addresses.length).toBeGreaterThan(0);
    expect(JSON.stringify(response)).not.toContain('private');
  });
});
