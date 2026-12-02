import assert from 'node:assert/strict';
import { NoteEditor } from '../src/editing.js';
import { detectKey } from '../src/key.js';
import { writeMidi } from '../src/midi.js';
import { FRAME_SECONDS } from '../src/pitch.js';
import { transcribeTakeCurve } from '../src/sing.js';
import { runSingTask } from '../src/sing.worker.js';
import { loadSettings, normalizeSettings, updateSettings } from '../src/singSettings.js';
import { transcribe } from '../src/transcribe.js';
import { quantizeNote } from '../src/tuningMode.js';

function makeCurve(phrases) {
  const frames = phrases.flatMap(([pitch, count]) =>
    [...Array(count).fill(pitch), ...Array(10).fill(NaN)]);
  return {
    midi: Float64Array.from(frames),
    times: Float64Array.from(frames, (_, i) => i * FRAME_SECONDS),
    rmsDb: Float64Array.from(frames, (pitch) => Number.isFinite(pitch) ? -20 : -90),
  };
}

const curve = makeCurve([[60.18, 155], [64.18, 85], [67.18, 95], [60.18, 120],
  [61.60, 30], [61.38, 30]]);
const follow = transcribe(curve);
const fixed = transcribe(curve, { tuningMode: 'fixed' });
const snap = transcribe(curve, { tuningMode: 'snap', snapStrength: 1 });
const pitches = (result) => result.notes.map((note) => note.pitch);
const key = detectKey(follow.notes);

assert.equal(key.tonic, 0);
assert.equal(key.minor, false);
assert.equal(fixed.tuning, 0);
assert.equal(fixed.tuningCurve, undefined);
assert.ok(Math.abs(follow.tuning - 0.18) < 0.02);
assert.ok(follow.tuningCurve.length > 0);
assert.deepEqual(pitches(fixed), [60, 64, 67, 60, 62, 61]);
assert.deepEqual(pitches(follow), [60, 64, 67, 60, 61, 61]);
assert.deepEqual(pitches(snap), [60, 64, 67, 60, 62, 61]);
assert.equal(snap.notes[4].alt, 61);
assert.ok(snap.notes[4].cents < 0 && snap.notes[4].cents >= -50);
assert.ok(Math.abs(follow.notes[5].cents - 20) < 2);
assert.deepEqual(snap.notes[5], follow.notes[5]);
assert.deepEqual(transcribe(curve, { tuningMode: 'snap', snapStrength: 0 }), follow);
assert.deepEqual(transcribe(curve, { tuningMode: 'snap' }), follow);
assert.deepEqual(transcribe(curve, { tuningMode: 'snap', snapStrength: 1,
  key: { ...key, confidence: 0.03 } }), follow);

const short = makeCurve([[61.42, 40]]);
assert.deepEqual(transcribe(short, { tuningMode: 'snap', snapStrength: 1 }), transcribe(short));

for (const [cents, uncertain, alt] of [[34, false, null], [35, true, 61], [-35, true, 59]]) {
  assert.deepEqual(quantizeNote({ pitchCents: 6000 + cents }), { pitch: 60, cents, uncertain, alt });
  const result = transcribe(makeCurve([[60 + cents / 100, 40]]), { tuningMode: 'fixed' }).notes[0];
  assert.ok(Math.abs(result.cents - cents) < 1e-8);
  assert.equal(result.uncertain, uncertain);
  assert.equal(result.alt, alt);
}
assert.equal(quantizeNote({ pitchCents: 6000, deviation: 32 }).uncertain, true);

const onset = makeCurve([[60.34, 40]]);
onset.midi.fill(60.48, 0, 8);
onset.midi.fill(60.48, 32, 40);
assert.ok(Math.abs(transcribe(onset, { tuningMode: 'fixed' }).notes[0].cents - 34) < 1e-8);

const opts = { tuningMode: 'snap', snapStrength: 1, quantize: { division: 0 } };
assert.deepEqual(runSingTask({ curve, options: opts }).payload,
  { type: 'done', ...transcribeTakeCurve(curve, opts) });

const editor = new NoteEditor(follow.notes);
assert.deepEqual(editor.transpose([4], follow.notes[4].alt - follow.notes[4].pitch), [4]);
assert.equal(editor.notes[4].pitch, 62);
assert.equal(Boolean(editor.notes[4].uncertain), false);
assert.equal(editor.replaceTranscription(fixed.notes), false);
assert.equal(editor.undo(), true);
assert.deepEqual(editor.notes, follow.notes);
assert.equal(editor.replaceTranscription(snap.notes), true);
assert.equal(editor.edited, false);
assert.equal(editor.canRedo, false);
assert.deepEqual(writeMidi(snap.notes),
  writeMidi(snap.notes.map(({ start, end, pitch, velocity }) => ({ start, end, pitch, velocity }))));

const defaults = { mode: 'follow', snapStrength: 0.5 };
assert.deepEqual(normalizeSettings({}).tuning, defaults);
assert.deepEqual(normalizeSettings({ tuning: null }).tuning, defaults);
assert.deepEqual(normalizeSettings({ tuning: { mode: 'unknown', snapStrength: '壞資料' } }).tuning, defaults);
assert.deepEqual(normalizeSettings({ tuning: { mode: 'snap', snapStrength: 2 } }).tuning,
  { mode: 'snap', snapStrength: 1 });
assert.deepEqual(normalizeSettings({ tuning: { snapStrength: -1 } }).tuning,
  { mode: 'follow', snapStrength: 0 });
let stored = '{';
const storage = { getItem: () => stored, setItem: (_, data) => { stored = data; } };
assert.deepEqual(loadSettings(storage).tuning, defaults);
updateSettings({ tuning: { mode: 'snap', snapStrength: 0.25 } }, storage);
updateSettings({ tuning: { mode: 'fixed' } }, storage);
assert.deepEqual(loadSettings(storage).tuning, { mode: 'fixed', snapStrength: 0.25 });

console.log('通過：三種音準模式、吸附邊界及強度、調性信心、音符標示、Worker、復原、MIDI 與設定容錯。');
