// MIDI 預覽音色：簡單的加法合成鋼琴（同 vocalmidi/synth.py，單聲道）。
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
