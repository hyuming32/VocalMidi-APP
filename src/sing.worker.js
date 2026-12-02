/**
 * 離線唱歌轉 MIDI 處理 Worker：接收單段或分段錄音 PCM 並呼叫 processTake / processSegments。
 */
import { processSegments, processTake, transcribeTakeCurve } from './sing.js';

/**
 * 執行唱歌轉 MIDI 核心運算，並整理回傳資料與 transferable 清單（抽離供 Node 測試）。
 * @param {{ samples?: Float32Array, segments?: Array<object>, rate: number, options?: object }} input
 * @returns {{ payload: object, transferables: ArrayBuffer[] }}
 */
export function runSingTask(input) {
  const { samples, segments, curve, rate, options = {} } = input || {};
  if (curve) {
    return { payload: { type: 'done', ...transcribeTakeCurve(curve, options) }, transferables: [] };
  }
  let res;
  if (Array.isArray(segments)) {
    res = processSegments(segments, rate, options);
  } else {
    if (!(samples instanceof Float32Array)) {
      throw new TypeError('samples 必須為 Float32Array');
    }
    res = processTake(samples, rate, options);
  }
  const payload = {
    type: 'done',
    notes: res.notes,
    curve: {
      times: res.curve.times,
      midi: res.curve.midi,
      rmsDb: res.curve.rmsDb,
      aperiodicity: res.curve.aperiodicity,
    },
    tuning: res.tuning,
    noiseDb: res.noiseDb,
    key: res.key,
    trimmed: res.trimmed,
    rate: res.rate,
    midiBytes: res.midiBytes,
    wavBytes: res.wavBytes,
    fileBase: res.fileBase,
  };
  const transferables = [];
  if (res.trimmed?.buffer instanceof ArrayBuffer) {
    transferables.push(res.trimmed.buffer);
  }
  if (res.midiBytes?.buffer instanceof ArrayBuffer) {
    transferables.push(res.midiBytes.buffer);
  }
  if (res.wavBytes?.buffer instanceof ArrayBuffer && !transferables.includes(res.wavBytes.buffer)) {
    transferables.push(res.wavBytes.buffer);
  }
  return { payload, transferables };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (ev) => {
    try {
      const { payload, transferables } = runSingTask(ev.data);
      self.postMessage(payload, transferables);
    } catch (err) {
      self.postMessage({
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
