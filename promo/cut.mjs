// Cuts the recorded take into assets/demo.mp4 (with sound) and assets/demo.gif (silent). Each segment between
// two marks is retimed to a fixed length, so a slow machine does not make a slow trailer. The music and effects
// are synthesised here: no samples, nothing to license.
//
//   node promo/cut.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, '..', 'assets');
const take = path.join(HERE, 'footage', 'trailer.mp4');
const meta = JSON.parse(fs.readFileSync(path.join(HERE, 'footage', 'trailer.json'), 'utf8'));

// [up to this mark, seconds it takes in the trailer]; the first segment starts at card.green
const PLAN = [
  ['card.karen', 2.2], ['card.ask', 3], ['card.typed', 1.9], ['window', 1.1], ['click', 2.8], ['green', 2.8],
  ['scenario.start', 2.4], ['asked', 5], ['exp.ready', 2.6], ['red', 2.4], ['knob.start', 3.8], ['knob', 1.8],
  ['knob.ran', 3.8], ['red2', 2.2], ['authorized', 3.6], ['verified', 2.6], ['diff.click', 2.8], ['diff', 0.8],
  ['save.start', 2.4], ['saved', 1.6], ['card.end', 2.2], ['end', 4.4],
];

const segments = [];
let from = meta.marks.find((m) => m.what === 'card.green').t;
let at = 0;
for (const [mark, seconds] of PLAN) {
  const hit = meta.marks.find((m) => m.what === mark && m.t > from);
  if (!hit) throw new Error(`the take has no "${mark}" after ${from}s`);
  segments.push({ from, to: hit.t, at, seconds });
  from = hit.t;
  at += seconds;
}
const total = at;
/** A time in the take, as a time in the trailer. */
const retime = (t) => { const g = segments.find((x) => t >= x.from && t <= x.to); return g ? g.at + ((t - g.from) / (g.to - g.from)) * g.seconds : null; };
const when = (what) => meta.marks.filter((m) => m.what === what).map((m) => retime(m.t)).filter((t) => t !== null);

// ---- sound ---------------------------------------------------------------------------------------
const RATE = 44100;
const mix = new Float32Array(Math.ceil((total + 0.5) * RATE));
const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
const WAVES = {
  square: (p) => (p % 1 < 0.5 ? 0.6 : -0.6),
  triangle: (p) => 1 - 4 * Math.abs((p % 1) - 0.5),
  saw: (p) => 2 * (p % 1) - 1,
  noise: () => Math.random() * 2 - 1,
};
function note(t, length, midi, { wave = 'square', gain = 0.1, slide = 0, decay = 3 } = {}) {
  const start = Math.round(t * RATE);
  let phase = 0;
  for (let i = 0; i < length * RATE && start + i < mix.length; i++) {
    const x = i / (length * RATE);
    phase += hz(midi + slide * x) / RATE;
    mix[start + i] += WAVES[wave](phase) * gain * Math.min(1, i / 120) * (1 - x) ** (decay / 3) * Math.exp(-decay * x * 0.5);
  }
}

const [red] = when('red');
const [verified] = when('verified');
const beat = 60 / 128;
const HAPPY = [[60, 64, 67], [65, 69, 72], [67, 71, 74], [65, 69, 72]];
const SPOOKY = [[57, 60, 64], [53, 57, 60], [55, 58, 62], [52, 56, 59]];
for (let k = 0, t = 0; t < total - 1; k++, t = k * beat / 2) {
  const gloomy = t >= red - 0.3 && t < verified;
  const chord = (gloomy ? SPOOKY : HAPPY)[Math.floor(k / 8) % 4];
  if (k % 4 === 0) note(t, 0.16, 36, { wave: 'triangle', gain: 0.45, slide: -18, decay: 4 });       // kick
  if (k % 4 === 2) note(t, 0.09, 60, { wave: 'noise', gain: 0.08, decay: 8 });                       // snare
  if (k % 2 === 1) note(t, 0.03, 90, { wave: 'noise', gain: 0.035, decay: 8 });                      // hat
  if (k % 2 === 0) note(t, beat * 0.9, chord[0] - 24, { wave: 'triangle', gain: 0.2 });              // bass
  if (!gloomy || k % 2 === 0) note(t, beat * 0.45, chord[[0, 1, 2, 1, 2, 0, 1, 2][k % 8]] + 12, { gain: 0.045 });
}
for (const t of when('click')) note(t, 0.07, 88, { gain: 0.12, slide: 7 });
for (const what of ['card.karen', 'card.ask', 'window', 'card.end']) for (const t of when(what)) note(t, 0.35, 48, { wave: 'saw', gain: 0.07, slide: 36, decay: 2 });
for (const t of when('green')) [72, 76, 79].forEach((m, i) => note(t + i * 0.08, 0.3, m, { gain: 0.14 }));
[55, 54, 53, 52].forEach((m, i) => note(red + i * 0.33, i === 3 ? 0.8 : 0.3, m, { wave: 'saw', gain: 0.22, slide: i === 3 ? -2 : 0, decay: 1.5 }));   // sad trombone
[60, 64, 67, 72, 67, 72].forEach((m, i) => note(verified + i * 0.11, i === 5 ? 0.9 : 0.14, m + 12, { gain: 0.18, decay: 1.5 }));                        // ta-da

const wav = path.join(os.tmpdir(), `test-trailer-${process.pid}.wav`);
const pcm = Buffer.alloc(mix.length * 2);
mix.forEach((v, i) => pcm.writeInt16LE(Math.round(Math.tanh(v) * 30000), i * 2));
const head = Buffer.alloc(44);
head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(RATE, 24); head.writeUInt32LE(RATE * 2, 28);
head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
fs.writeFileSync(wav, Buffer.concat([head, pcm]));

// ---- picture -------------------------------------------------------------------------------------
const ffmpeg = (args) => { const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: 'inherit' }); if (r.status !== 0) throw new Error('ffmpeg failed'); };
const video = segments.map((g, i) => `[0:v]trim=${g.from}:${g.to},setpts=(PTS-STARTPTS)*${(g.seconds / (g.to - g.from)).toFixed(6)},fps=30[v${i}]`).join(';');
const joined = `${video};${segments.map((_, i) => `[v${i}]`).join('')}concat=n=${segments.length}:v=1[v]`;

fs.mkdirSync(ASSETS, { recursive: true });
const mp4 = path.join(ASSETS, 'demo.mp4');
ffmpeg(['-i', take, '-i', wav, '-filter_complex', joined, '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-preset', 'slow', '-crf', '28', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', mp4]);
fs.rmSync(wav, { force: true });

// the GIF is the whole trailer at 1.25x
const gif = path.join(ASSETS, 'demo.gif');
ffmpeg(['-i', mp4, '-filter_complex', '[0:v]setpts=PTS/1.25,fps=7,scale=680:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', gif]);

for (const f of [mp4, gif]) console.log(`${path.relative(path.join(HERE, '..'), f)}  ${(fs.statSync(f).size / 1024).toFixed(0)} KB`);
console.log(`${total.toFixed(1)} s`);
