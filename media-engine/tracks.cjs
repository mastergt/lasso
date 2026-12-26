// Local, synthetic SPTS. Exercise the same framed protocol as MediaMonitor.
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { test } = require('node:test');
for (const [encoder, audio, codec, profile] of [
  ['libx264', 'aac', 'H.264', 'LC'],
  ['libx265', 'ac3', 'HEVC', ''],
  ['mpeg2video', 'eac3', 'MPEG-2', ''],
  ['mpeg2video', 'mp2', 'MPEG-2', ''],
]) {
  test(`${codec} + ${audio}`, () => {
    const ts = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=25',
        '-f',
        'lavfi',
        '-i',
        `anullsrc=r=48000:cl=${audio === 'ac3' ? '5.1' : audio === 'mp2' ? 'mono' : 'stereo'}`,
        '-t',
        '3',
        '-c:v',
        encoder,
        '-threads',
        '1',
        ...(encoder === 'libx265'
          ? [
              '-pix_fmt',
              'yuv420p10le',
              '-x265-params',
              'pools=none:log-level=error:scenecut=0:open-gop=0',
            ]
          : []),
        '-g',
        '25',
        '-c:a',
        audio,
        '-metadata:s:a:0',
        'language=rus',
        '-f',
        'mpegts',
        'pipe:1',
      ],
      { maxBuffer: 8 << 20 },
    );
    const chunks = [];
    for (let i = 0; i < ts.length; i += 65535) {
      const payload = ts.subarray(i, i + 65535);
      const header = Buffer.alloc(8);
      header.writeUInt32BE(1);
      header.writeUInt32BE(payload.length, 4);
      chunks.push(header, payload);
    }
    const result = execFileSync('media-engine/target/release/lasso-media', {
      input: Buffer.concat([...chunks, Buffer.alloc(8)]),
    });
    const { pids } = JSON.parse(result.toString().split('\n')[0]);
    const video = pids.find((p) => p.type === 'video'),
      sound = pids.find((p) => p.type === 'audio');
    console.log(video.format, sound.format);
    assert.equal(video.codec, codec);
    assert.equal(video.format.width, 320);
    assert.equal(video.format.height, 180);
    assert.equal(video.format.fps, 25);
    assert.equal(video.format.gop, 25);
    assert.equal(video.format.aspect, '16:9');
    assert.equal(video.format.chroma, '4:2:0');
    assert.equal(video.format.depth, codec === 'HEVC' ? 10 : 8);
    assert.equal(sound.language, 'rus');
    assert.equal(sound.format.sampleRate, 48000);
    assert.equal(
      sound.format.channels,
      audio === 'ac3' ? 6 : audio === 'mp2' ? 1 : 2,
    );
    assert.equal(sound.format.profile, profile);
  });
}
