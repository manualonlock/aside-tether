import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ffmpegHasH264 } from './h264-encoder.ts';

export const HAS_FFMPEG = ffmpegHasH264();
export const needsFfmpeg = { skip: HAS_FFMPEG ? false : 'ffmpeg with libx264 not found', timeout: 15_000 };

/** `n` distinct JPEG frames at `w`x`h` from ffmpeg's test pattern. */
export function testJpegs(w: number, h: number, n: number): Buffer[] {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=15`, '-frames:v', String(n), '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', 'pipe:1'], { maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, String(r.stderr));
  const out: Buffer[] = [];
  let buf = r.stdout;
  for (;;) {
    const start = buf.indexOf(Buffer.from([0xff, 0xd8]));
    const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (start < 0 || end < 0) break;
    out.push(buf.subarray(start, end + 2));
    buf = buf.subarray(end + 2);
  }
  assert.equal(out.length, n);
  return out;
}

export function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** NAL unit types in an Annex B access unit. */
export function nalTypes(au: Buffer): number[] {
  const types: number[] = [];
  for (let i = 0; i + 4 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 0 && au[i + 3] === 1) types.push(au[i + 4]! & 0x1f);
  }
  return types;
}

/** Width and height of an H.264 elementary stream, read back by ffprobe. */
export function probeSize(units: Buffer[]): string {
  const r = spawnSync('ffprobe', ['-v', 'error', '-f', 'h264', '-i', 'pipe:0', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0'], { input: Buffer.concat(units) });
  return String(r.stdout).trim();
}

