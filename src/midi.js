// 標準 MIDI 檔（type 1）：vocalmidi/midi_writer.py 的移植。回傳 Uint8Array。
import { roundHalfEven } from './util.js';

function vlq(value) {
  value = Math.floor(value);
  const out = [value & 0x7f];
  value >>= 7;
  while (value) { out.push(0x80 | (value & 0x7f)); value >>= 7; }
  return out.reverse();
}
const meta = (kind, data) => [0xff, kind, ...vlq(data.length), ...data];
const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const utf8 = (s) => [...new TextEncoder().encode(s)];

function chunk(events) {
  const data = [];
  let last = 0;
  for (const [tick, payload] of events) { data.push(...vlq(tick - last), ...payload); last = tick; }
  data.push(...vlq(0), ...meta(0x2f, []));
  return [0x4d, 0x54, 0x72, 0x6b, ...u32(data.length), ...data];
}

export function tempoMap(bpm, firstBeat = 0, timeSig = { num: 4, den: 4 }) {
  const num = timeSig?.num ?? 4;
  const den = timeSig?.den ?? 4;
  const beat = 60 / bpm;
  const unitBeats = 4 / den;
  const bar = num * unitBeats * beat;
  const phase = (((firstBeat || 0) % bar) + bar) % bar;
  if (phase < 0.05) return [[0, 0, beat, num]];
  const n = Math.max(1, roundHalfEven(phase / (unitBeats * beat)));
  const pickupBeats = n * unitBeats;
  return [[0, 0, phase / pickupBeats, n], [phase, pickupBeats, beat, num]];
}

function ticksAt(seconds, segments, ppq) {
  for (let i = segments.length - 1; i >= 0; i--) {
    const [start, beats, length] = segments[i];
    if (seconds >= start) return roundHalfEven((beats + (seconds - start) / length) * ppq);
  }
  return 0;
}

export function writeMidi(notes, { bpm = 120, ppq = 480, name = 'Vocal Melody', channel = 0, program = 0, firstBeat = 0, key = null, timeSig = { num: 4, den: 4 } } = {}) {
  const den = timeSig?.den ?? 4;
  const dd = Math.round(Math.log2(den));
  const segments = tempoMap(bpm, firstBeat, timeSig);
  const conductor = [[0, meta(0x03, utf8('Tempo'))]];
  if (key) conductor.push([0, meta(0x59, [key.sharps & 0xff, key.minor ? 1 : 0])]);
  for (const [, beats, length, num] of segments) {
    const tick = roundHalfEven(beats * ppq);
    conductor.push([tick, meta(0x58, [num, dd, 24, 8])]);
    const us = roundHalfEven(length * 1e6);
    conductor.push([tick, meta(0x51, [(us >> 16) & 255, (us >> 8) & 255, us & 255])]);
  }
  conductor.sort((a, b) => a[0] - b[0]);
  const toTicks = (t) => Math.max(0, ticksAt(Math.max(0, t), segments, ppq));
  const spans = [];
  for (const note of [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)) {
    const start = toTicks(note.start), end = Math.max(start + 1, toTicks(note.end));
    const prev = spans[spans.length - 1];
    if (prev && start < prev[1]) {
      if (start <= prev[0]) continue;
      prev[1] = start;
    }
    spans.push([start, end, Math.max(0, Math.min(127, note.pitch | 0)), Math.max(1, Math.min(127, note.velocity | 0))]);
  }
  channel &= 0x0f;
  const events = [[0, meta(0x03, utf8(name))], [0, [0xc0 | channel, program & 0x7f]]];
  const timeline = [];
  for (const [start, end, pitch, velocity] of spans) {
    timeline.push([end, 0, [0x80 | channel, pitch, 0]]);
    timeline.push([start, 1, [0x90 | channel, pitch, velocity]]);
  }
  timeline.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [tick, , payload] of timeline) events.push([tick, payload]);
  const header = [0x4d, 0x54, 0x68, 0x64, ...u32(6), 0, 1, 0, 2, (ppq >> 8) & 255, ppq & 255];
  return Uint8Array.from([...header, ...chunk(conductor), ...chunk(events)]);
}
