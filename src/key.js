/**
 * 調性偵測（Krumhansl–Schmuckler 演算法）：移植自 _ref/key.py。
 * 以音符長度加權的音級分布，與 24 個大小調的音級輪廓求皮爾森相關係數，取最高者。
 */

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_STEPS = [0, 2, 3, 5, 7, 8, 10];
const MAJOR_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const MINOR_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'B♭', 'B'];

function pearson(x, y) {
  const n = x.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 0 ? num / denom : 0;
}

function scaleKey(tonic, minor) {
  const steps = minor ? MINOR_STEPS : MAJOR_STEPS;
  let mask = 0;
  for (const s of steps) mask |= 1 << ((tonic + s) % 12);
  return mask;
}

function makeKey(tonic, minor, confidence = 1.0) {
  const majorTonic = minor ? (tonic + 3) % 12 : tonic;
  const sharps = (majorTonic * 7 + 6) % 12 - 6;
  const name = `${(minor ? MINOR_NAMES : MAJOR_NAMES)[tonic]} ${minor ? '小調' : '大調'}`;
  return { tonic, minor, confidence, sharps, name };
}

/**
 * 計算音符列表的 12 音級時長直方圖。
 * @param {Array<{start: number, end: number, pitch: number}>} notes 音符陣列
 * @returns {Float64Array} 長度 12 的音級總時長
 */
export function histogram(notes) {
  const hist = new Float64Array(12);
  for (const n of notes) {
    const pc = ((Math.trunc(n.pitch) % 12) + 12) % 12;
    hist[pc] += Math.max(0, n.end - n.start);
  }
  return hist;
}

/**
 * 偵測旋律調性。音符總時長不足 3 秒或少於 3 個不同音級時回傳 null。
 * @param {Array<{start: number, end: number, pitch: number}>} notes 音符陣列
 * @returns {{tonic: number, minor: boolean, confidence: number, sharps: number, name: string} | null} 偵測結果
 */
export function detectKey(notes) {
  if (!notes || !notes.length) return null;
  const hist = histogram(notes);
  let total = 0;
  let nonZero = 0;
  for (let i = 0; i < 12; i++) {
    total += hist[i];
    if (hist[i] > 0) nonZero++;
  }
  if (total < 3.0 || nonZero < 3) return null;

  const scores = [];
  for (const minor of [false, true]) {
    const base = minor ? MINOR_PROFILE : MAJOR_PROFILE;
    for (let tonic = 0; tonic < 12; tonic++) {
      const profile = new Float64Array(12);
      for (let i = 0; i < 12; i++) profile[i] = base[(i - tonic + 12) % 12];
      scores.push({
        score: pearson(hist, profile),
        tonic,
        minor,
        scale: scaleKey(tonic, minor),
      });
    }
  }
  scores.sort((a, b) => b.score - a.score);
  const best = scores[0];
  const rival = scores.find((s, idx) => idx > 0 && s.scale !== best.scale);
  const diff = rival ? best.score - rival.score : 1.0;
  const confidence = Math.round(diff * 1000) / 1000;
  return makeKey(best.tonic, best.minor, confidence);
}
