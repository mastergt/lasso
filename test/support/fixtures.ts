import { Stream } from '../../src/streams/stream.interface';
import { Profile } from '../../src/profiles/profiles.interface';

export function streamFixture(number = 1): Stream {
  return {
    number,
    name: `Test stream ${number}`,
    ffmpegProfile: 'test-profile',
    output: `udp://239.0.0.${number}:1234`,
    isActive: false,
    inputs: [
      {
        uri: 'http://example.invalid/primary',
        priority: 1,
        isActive: true,
        isBroken: false,
        lastTimeCheck: 0,
      },
      {
        uri: 'http://example.invalid/backup',
        priority: 2,
        isActive: true,
        isBroken: false,
        lastTimeCheck: 0,
      },
    ],
  };
}

export function profileFixture(name = 'test-profile'): Profile {
  return { name, params: ['-i', '{{input}}', '-f', 'mpegts', '{{output}}'] };
}
