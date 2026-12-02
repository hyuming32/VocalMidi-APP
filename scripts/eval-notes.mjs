import { performance } from 'node:perf_hooks';
import { PITCH_RATE, track } from '../src/pitch.js';
import { analyzeTake } from '../src/sing.js';
import { transcribe } from '../src/transcribe.js';

const rate = PITCH_RATE;
const baselinePitch = { viterbi: false, highpassHz: 0 };
const baselineTake = { ...baselinePitch, localGateDb: 1e9, noiseMarginDb: 12 };
const baselineNotes = { adaptiveTuning: false, vibratoCheck: false, repeatDetection: false, fastChanges: false };

function melody(pitches, length, gap = 0) {
  return pitches.map((pitch, i) => {
    const start = 0.2 + i * (length + gap);
    return { start, end: start + length, pitch };
  });
}

function synthesize({ notes, vibrato, repeats, harmonics = [1, 0.35, 0.18], noisy, drift, weakFundamental }) {
  const end = notes.at(-1).end, samples = new Float32Array(Math.ceil((end + 0.25) * rate));
  const detune = (t) => drift ? -0.20 + 0.50 * Math.max(0, Math.min(1, (t - notes[0].start) / (end - notes[0].start))) : 0;
  const pitchAt = (note, t, i) => note.pitch + detune(t) +
    (vibrato ? (0.6 + 0.2 * i) * Math.sin(2 * Math.PI * (5 + i * 0.5) * (t - note.start)) : 0);
  let phase = 0;
  for (const [i, note] of notes.entries()) {
    const contiguousStart = i > 0 && Math.abs(notes[i - 1].end - note.start) < 1e-8;
    const contiguousEnd = i + 1 < notes.length && Math.abs(note.end - notes[i + 1].start) < 1e-8;
    for (let j = Math.round(note.start * rate); j < Math.round(note.end * rate); j++) {
      const t = j / rate, offset = t - note.start;
      phase += 2 * Math.PI * 440 * 2 ** ((pitchAt(note, t, i) - 69) / 12) / rate;
      let level = Math.max(0, Math.min(1, contiguousStart ? 1 : offset / 0.012, contiguousEnd ? 1 : (note.end - t) / 0.018));
      if (vibrato) level *= 0.92 + 0.08 * Math.sin(2 * Math.PI * (5 + i * 0.5) * offset);
      if (repeats) {
        const dip = contiguousStart ? (2 + (i % 3)) * Math.exp(-0.5 * (offset / 0.012) ** 2) : 0;
        const nextDip = contiguousEnd ? (2 + ((i + 1) % 3)) * Math.exp(-0.5 * ((note.end - t) / 0.026) ** 2) : 0;
        level *= 10 ** (-(dip + nextDip) / 20);
      }
      let signal = 0;
      const oddGain = weakFundamental && (i === 0 || i === notes.length - 1) ? 0.55 : 1;
      for (let h = 0; h < harmonics.length; h++) {
        signal += harmonics[h] * (h % 2 === 0 ? oddGain : 1) * Math.sin((h + 1) * phase);
      }
      samples[j] = 0.24 * level * signal;
    }
  }
  if (noisy) {
    let seed = 20261202;
    const delays = [Math.round(0.029 * rate), Math.round(0.071 * rate)];
    for (let j = samples.length - 1; j >= 0; j--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const t = j / rate;
      const echo = 0.17 * (samples[j - delays[0]] ?? 0) + 0.09 * (samples[j - delays[1]] ?? 0);
      const bleed = 0.07 * Math.sin(2 * Math.PI * 47 * t) + 0.012 * Math.sin(2 * Math.PI * 196 * t);
      samples[j] += echo + bleed + 0.024 * (2 * seed / 2 ** 32 - 1);
    }
  }
  return { samples, pitchAt };
}

// 增廣路徑找最大一對一匹配，避免近鄰音符搶走同一個估計音符。
function noteF1(reference, estimated, withOffset) {
  const matches = estimated.map(() => -1);
  const candidates = reference.map((ref) => estimated.flatMap((est, i) =>
    Math.abs(est.start - ref.start) <= 0.05 && Math.abs(est.pitch - ref.pitch) <= 0.5 &&
    (!withOffset || Math.abs(est.end - ref.end) <= Math.max(0.05, 0.2 * (ref.end - ref.start))) ? [i] : []));
  function match(i, seen) {
    for (const j of candidates[i]) {
      if (seen[j]) continue;
      seen[j] = 1;
      if (matches[j] === -1 || match(matches[j], seen)) {
        matches[j] = i;
        return true;
      }
    }
    return false;
  }
  let tp = 0;
  for (let i = 0; i < reference.length; i++) if (match(i, new Uint8Array(estimated.length))) tp++;
  return 2 * tp / (reference.length + estimated.length);
}

function frameScores(curve, notes, pitchAt) {
  let voiced = 0, pitch = 0, chroma = 0, i = 0;
  for (const [f, time] of curve.times.entries()) {
    while (i < notes.length && time >= notes[i].end) i++;
    if (i === notes.length || time < notes[i].start) continue;
    voiced++;
    const delta = curve.midi[f] - pitchAt(notes[i], time, i);
    if (Math.abs(delta) <= 0.5) pitch++;
    if (Math.abs(delta - 12 * Math.round(delta / 12)) <= 0.5) chroma++;
  }
  return { RPA: pitch / voiced, RCA: chroma / voiced, Octave: (chroma - pitch) / voiced };
}

const cases = [
  ['顫音長音', { notes: melody([60, 64, 67], 1.4, 0.14), vibrato: true }],
  ['同音重複', { notes: melody([64, 64, 64, 64, 64, 64, 64], 0.26), repeats: true }],
  ['120 BPM 十六分音符', { notes: melody([60, 62, 64, 65, 67, 69, 67, 65, 64, 62, 64, 65, 67, 64, 62, 60], 60 / 120 / 4) }],
  ['低男聲 E2–C3', { notes: melody([40, 43, 45, 48, 45, 43, 40], 0.42, 0.06), harmonics: [0.19, 1, 0.32, 0.58, 0.16, 0.27], weakFundamental: true }],
  ['底噪、殘響、串音', { notes: melody([57, 60, 62, 64, 62, 60, 57], 0.42, 0.07), noisy: true }],
  ['清唱漸偏 −20→+30 cents', { notes: melody(Array.from({ length: 32 }, (_, i) => [60, 64, 62, 67][i % 4]), 0.68, 0.08), drift: true }],
];

const results = cases.map(([name, spec]) => {
  const { samples, pitchAt } = synthesize(spec);
  const measure = (baseline) => {
    const takeOptions = { noiseDb: spec.noisy ? -32 : -60, ...(baseline ? baselineTake : {}) };
    const curve = analyzeTake(samples, rate, takeOptions);
    const { notes } = transcribe(curve, baseline ? baselineNotes : {});
    return {
      F1: noteF1(spec.notes, notes, true),
      'F1 無尾音': noteF1(spec.notes, notes, false),
      ...frameScores(curve, spec.notes, pitchAt),
    };
  };
  return { name, baseline: measure(true), new: measure(false) };
});
const metrics = Object.keys(results[0].new);
const average = (mode) => Object.fromEntries(metrics.map((metric) =>
  [metric, results.reduce((sum, row) => sum + row[mode][metric], 0) / results.length]));
results.push({ name: '平均', baseline: average('baseline'), new: average('new') });
const pct = (x) => (100 * x).toFixed(1);
console.table(results.map(({ name, baseline, new: updated }) => ({
  情境: name,
  ...Object.fromEntries(metrics.map((metric) => [metric, pct(baseline[metric]) + ' → ' + pct(updated[metric])])),
})));

const benchmark = synthesize({ notes: melody(Array.from({ length: 120 }, (_, i) => 52 + i % 12), 0.42, 0.08) })
  .samples.subarray(0, 60 * rate);
const timeTrack = (options) => {
  const start = performance.now();
  track(benchmark, null, rate, options);
  return performance.now() - start;
};
const timings = [[], []];
for (const order of [[0, 1], [1, 0], [0, 1]]) {
  for (const mode of order) timings[mode].push(timeTrack(mode === 0 ? baselinePitch : {}));
}
const [before, after] = timings.map((runs) => runs.sort((a, b) => a - b)[1]);
console.log(`track() 60 秒，三次中位數：baseline ${before.toFixed(1)} ms → new ${after.toFixed(1)} ms（${(after / before).toFixed(2)}×）`);
