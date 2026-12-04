// MIDI 預覽音色：優先用 Salamander 真鋼琴取樣（renderNotesPiano），取樣載入失敗才退回簡單的加法合成鋼琴（renderNotes，同 vocalmidi/synth.py，單聲道）。
import { findNearestSample } from './ui/pianoSamples.js';

const HARMONICS = [1.0, 0.45, 0.25, 0.12, 0.07, 0.04];

export function renderNotes(notes, duration, rate = 44100, gain = 0.18) {
  const out = new Float32Array(Math.ceil(duration * rate) + 1);
  const release = Math.floor(0.08 * rate), attack = Math.floor(0.004 * rate);
  for (const n of notes) {
    const start = Math.round(n.start * rate);
    const stop = Math.min(out.length, Math.round(n.end * rate) + release);
    if (start >= out.length || stop <= start) continue;
    const f0 = 440 * 2 ** ((n.pitch - 69) / 12), held = Math.round((n.end - n.start) * rate), len = stop - start;
    const amp = gain * (0.5 + n.velocity / 254);
    const parts = HARMONICS.map((a, k) => ({ a, w: 2 * Math.PI * f0 * (k + 1) / rate, d: (1.2 + 0.9 * (k + 1)) / rate })).filter((p) => p.w * rate / (2 * Math.PI) < rate / 2.2);
    for (let i = 0; i < len; i++) {
      let tone = 0;
      for (const p of parts) tone += p.a * Math.exp(-i * p.d) * Math.sin(p.w * i);
      let env = i < attack ? i / attack : 1;
      if (i >= held) env *= 1 - (i - held) / Math.max(1, len - held);
      out[start + i] += amp * tone * env;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return out;
}

// ---------- 真鋼琴取樣版 ----------
const SAMPLE_SECONDS = 8;      // 每個取樣只保留前 8 秒（單聲道），避免手機記憶體爆掉
const SAMPLE_TAIL_FADE = 0.6;  // 取樣尾端淡出秒數（音符比取樣長時避免突然截斷）
const sampleCache = new Map(); // `${rate}:${name}` -> Float32Array | null（失敗）

function decodeCompat(ctx, ab) {
  return new Promise((resolve, reject) => {
    try {
      const p = ctx.decodeAudioData(ab, resolve, (e) => reject(e || new Error('decode failed')));
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    } catch (e) { reject(e); }
  });
}

/** 載入並解碼一個取樣，轉單聲道並截短；失敗回傳 null（結果會快取） */
async function loadSampleMono(ctx, name, rate) {
  const key = `${rate}:${name}`;
  if (sampleCache.has(key)) return sampleCache.get(key);
  let mono = null;
  try {
    const res = await fetch(`samples/piano/${name}.mp3`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await decodeCompat(ctx, await res.arrayBuffer());
    const n = Math.min(buf.length, Math.floor(buf.sampleRate * SAMPLE_SECONDS));
    mono = new Float32Array(n);
    const ch = buf.numberOfChannels;
    for (let c = 0; c < ch; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
    }
    // 取樣率與目標不同時（理論上 ctx 解碼後已是 ctx.sampleRate），以比例補償在 mix 時處理
    mono.sampleRate = buf.sampleRate;
  } catch {
    mono = null;
  }
  sampleCache.set(key, mono);
  return mono;
}

/**
 * 以取樣混音（純函式，可單獨測試）。
 * @param {Array<{start:number,end:number,pitch:number,velocity:number}>} notes
 * @param {(midi:number)=>{data:Float32Array,rootMidi:number,playbackRate:number}|null} getSample 回傳 null 的音符會被略過並放進回傳的 missed
 * @returns {{ out: Float32Array, missed: Array }}
 */
export function mixPianoNotes(notes, duration, rate, getSample, gain = 0.5) {
  const out = new Float32Array(Math.ceil(duration * rate) + 1);
  const missed = [];
  const attack = Math.floor(0.003 * rate);
  const release = Math.floor(0.14 * rate); // 放開琴鍵後的短淡出（止音器）
  for (const n of notes) {
    const smp = getSample(n.pitch);
    if (!smp) { missed.push(n); continue; }
    const start = Math.round(n.start * rate);
    const held = Math.max(1, Math.round((n.end - n.start) * rate));
    const wanted = held + release;
    const srcRate = smp.data.sampleRate || rate;
    const step = smp.playbackRate * (srcRate / rate); // 每個輸出點前進多少個來源點
    const srcLen = smp.data.length;
    const maxOut = Math.floor((srcLen - 2) / step);
    const len = Math.min(wanted, maxOut, out.length - start);
    if (start >= out.length || len <= 0) continue;
    const amp = gain * (0.45 + 0.55 * Math.min(1, Math.max(0, n.velocity / 127)));
    const tailFade = Math.floor(SAMPLE_TAIL_FADE * rate);
    for (let i = 0; i < len; i++) {
      const pos = i * step;
      const k = Math.floor(pos), f = pos - k;
      let v = smp.data[k] * (1 - f) + smp.data[k + 1] * f;
      let env = i < attack ? i / attack : 1;
      if (i >= held) env *= 1 - (i - held) / Math.max(1, len - held);
      const toEnd = maxOut - i;
      if (toEnd < tailFade) env *= Math.max(0, toEnd / tailFade);
      out[start + i] += amp * v * env;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return { out, missed };
}

/**
 * MIDI 預覽：用真鋼琴取樣合成整首；取樣載入失敗的音符退回加法合成鋼琴。
 * @param {BaseAudioContext} ctx 用來解碼 mp3
 */
export async function renderNotesPiano(ctx, notes, duration, rate = 44100) {
  const roots = new Map();
  const names = new Set();
  for (const n of notes) { const s = findNearestSample(n.pitch); if (s) names.add(s.name); }
  for (const name of names) roots.set(name, await loadSampleMono(ctx, name, rate)); // 一次只解一個，省記憶體
  const { out, missed } = mixPianoNotes(notes, duration, rate, (midi) => {
    const s = findNearestSample(midi);
    const data = s && roots.get(s.name);
    return data ? { data, rootMidi: s.rootMidi, playbackRate: s.playbackRate } : null;
  });
  if (missed.length) {
    const fb = renderNotes(missed, duration, rate);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i] + fb[i]));
  }
  return out;
}
