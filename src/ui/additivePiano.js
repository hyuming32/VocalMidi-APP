/**
 * 加法合成鋼琴（移植自 _ref/lite/piano.ts，使用相位累加與 16384 點查表內插）。
 */

export const MAX_POLYPHONY = 32;
export const ATTACK = 0.008;
export const DECAY = 0.22;
export const SUSTAIN = 0.48;
export const RELEASE = 0.3;
export const PIANO_DECAY = 3.5;
export const HARMONICS = Object.freeze([1, 0.44, 0.23, 0.12, 0.07, 0.045, 0.025, 0.015]);
export const PIANO_GAIN = 0.16;

const TWO_PI = Math.PI * 2;
const CHUNK_SIZE = 32;
const NUM_HARMONICS = HARMONICS.length;

// 預先配置 16384 點正弦波查找表（含額外 1 點方便線性內插）
const TABLE_SIZE = 16384;
const SIN_TABLE = new Float64Array(TABLE_SIZE + 1);
for (let i = 0; i <= TABLE_SIZE; i++) {
  SIN_TABLE[i] = Math.sin((TWO_PI * i) / TABLE_SIZE);
}

function computeEnvelope(t, held) {
  const ads =
    t < ATTACK
      ? t / ATTACK
      : SUSTAIN + (1 - SUSTAIN) * Math.exp(-Math.max(t - ATTACK, 0) / DECAY);
  return ads * (held ? 1 : Math.exp(-t / PIANO_DECAY));
}

/** 加法合成鋼琴引擎（支援複音、離線渲染 AudioBuffer 與即時串流） */
export class AdditivePiano {
  /** @param {number} rate 取樣率（Hz） */
  constructor(rate = 48000) {
    this.rate = rate;
    this.voices = new Map();
    this.releaseFrames = RELEASE * rate;
    this.chunkBuf = new Float64Array(CHUNK_SIZE);
  }

  /**
   * 觸發一個鋼琴音符。
   * @param {string | number} id
   * @param {number} hz
   * @param {boolean} [held=false]
   */
  on(id, hz, held = false) {
    if (this.voices.has(id)) {
      this.voices.delete(id);
    } else if (this.voices.size >= MAX_POLYPHONY) {
      const oldest = this.voices.keys().next().value;
      if (oldest !== undefined) this.voices.delete(oldest);
    }

    const phases = new Float64Array(NUM_HARMONICS);
    const phaseIncs = new Float64Array(NUM_HARMONICS);
    const nyquistLimit = this.rate * 0.48;
    let activeHarmonics = 0;

    for (let h = 0; h < NUM_HARMONICS; h++) {
      const freq = hz * (h + 1);
      if (freq >= nyquistLimit) break;
      phaseIncs[h] = freq / this.rate;
      activeHarmonics = h + 1;
    }

    this.voices.set(id, {
      id,
      hz,
      held,
      age: 0,
      releaseAge: -1,
      releaseLevel: 0,
      activeHarmonics,
      phases,
      phaseIncs,
    });
  }

  /** 釋放指定 id 的音符進入收音階段 */
  off(id) {
    const voice = this.voices.get(id);
    if (voice && voice.releaseAge < 0) {
      voice.releaseAge = voice.age;
      voice.releaseLevel = computeEnvelope(voice.age / this.rate, voice.held);
    }
  }

  /** 立即清除所有發聲中的音符 */
  allOff() {
    this.voices.clear();
  }

  get voiceCount() {
    return this.voices.size;
  }

  /**
   * 將合成音訊累加至 out[offset .. offset + frames)。
   * @param {Float32Array} out
   * @param {number} offset
   * @param {number} frames
   */
  render(out, offset, frames) {
    if (this.voices.size === 0 || frames <= 0) return;

    const invRate = 1 / this.rate;
    const invRelease = 1 / RELEASE;
    const chunkBuf = this.chunkBuf;

    for (const [id, voice] of this.voices) {
      const nHarm = voice.activeHarmonics;
      const phases = voice.phases;
      const phaseIncs = voice.phaseIncs;

      let pos = 0;
      while (pos < frames) {
        const chunkLen = frames - pos < CHUNK_SIZE ? frames - pos : CHUNK_SIZE;
        const invChunk = 1 / chunkLen;
        const t0 = voice.age * invRate;
        const t1 = (voice.age + chunkLen) * invRate;

        let env0;
        let env1;
        if (voice.releaseAge >= 0) {
          const relTime = voice.releaseAge * invRate;
          const e0 = 1 - (t0 - relTime) * invRelease;
          const e1 = 1 - (t1 - relTime) * invRelease;
          env0 = e0 > 0 ? voice.releaseLevel * e0 * e0 : 0;
          env1 = e1 > 0 ? voice.releaseLevel * e1 * e1 : 0;
        } else {
          env0 = computeEnvelope(t0, voice.held);
          env1 = computeEnvelope(t1, voice.held);
        }
        const envStep = (env1 - env0) * invChunk;

        chunkBuf.fill(0, 0, chunkLen);

        for (let h = 0; h < nHarm; h++) {
          const strength = HARMONICS[h];
          let amp;
          let ampStep;
          if (h === 0) {
            amp = strength;
            ampStep = 0;
          } else {
            const decayRate = h * 0.5;
            const d0 = strength * Math.exp(-t0 * decayRate);
            const d1 = strength * Math.exp(-t1 * decayRate);
            amp = d0;
            ampStep = (d1 - d0) * invChunk;
          }

          let ph = phases[h];
          const inc = phaseIncs[h];
          for (let s = 0; s < chunkLen; s++) {
            const f = ph * TABLE_SIZE;
            const idx = f | 0;
            const frac = f - idx;
            const s0 = SIN_TABLE[idx];
            const sinVal = s0 + (SIN_TABLE[idx + 1] - s0) * frac;
            chunkBuf[s] += amp * sinVal;
            amp += ampStep;
            ph += inc;
            if (ph >= 1) ph -= 1;
          }
          phases[h] = ph;
        }

        let env = env0;
        const outBase = offset + pos;
        for (let s = 0; s < chunkLen; s++) {
          out[outBase + s] += chunkBuf[s] * env * PIANO_GAIN;
          env += envStep;
        }

        voice.age += chunkLen;
        pos += chunkLen;
      }

      if (voice.releaseAge >= 0 && voice.age - voice.releaseAge >= this.releaseFrames) {
        this.voices.delete(id);
      }
    }
  }
}

/**
 * 預先合成單一 MIDI 音高的自然衰減波形（供瀏覽器 AudioBufferSourceNode 即時播放）。
 * @param {number} midi
 * @param {number} [rate=48000]
 * @param {number} [durationSec=3.2]
 * @returns {Float32Array}
 */
export function renderAdditiveNote(midi, rate = 48000, durationSec = 3.2) {
  const len = Math.max(1, Math.round(durationSec * rate));
  const out = new Float32Array(len);
  const hz = 440 * Math.pow(2, (midi - 69) / 12);
  const piano = new AdditivePiano(rate);
  piano.on('n', hz, false);
  piano.render(out, 0, len);
  return out;
}
