// scipy.signal.resample_poly 的移植（Kaiser β=5 視窗 FIR，padtype=constant）。
import { } from './util.js';

function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }

function besselI0(x) {
  let sum = 1, term = 1, k = 1;
  const q = (x / 2) * (x / 2);
  while (term > 1e-17 * sum) { term *= q / (k * k); sum += term; k++; }
  return sum;
}

function firwin(numtaps, cutoff, beta = 5.0) {
  const h = new Float64Array(numtaps), alpha = (numtaps - 1) / 2, i0b = besselI0(beta);
  let sum = 0;
  for (let i = 0; i < numtaps; i++) {
    const m = i - alpha, x = cutoff * m;
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    const r = 2 * i / (numtaps - 1) - 1;
    const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    h[i] = cutoff * sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < numtaps; i++) h[i] /= sum;
  return h;
}

const cache = new Map();

/** 單聲道 Float32Array 重取樣。 */
export function resample(x, sourceRate, targetRate) {
  if (sourceRate === targetRate) return Float32Array.from(x);
  const g = gcd(sourceRate, targetRate);
  const up = targetRate / g, down = sourceRate / g;
  const key = `${up}/${down}`;
  let filt = cache.get(key);
  if (!filt) {
    const maxRate = Math.max(up, down), halfLen = 10 * maxRate;
    const h0 = firwin(2 * halfLen + 1, 1 / maxRate);
    const prePad = down - (halfLen % down);
    const h = new Float64Array(prePad + h0.length);
    for (let i = 0; i < h0.length; i++) h[prePad + i] = h0[i] * up;
    filt = { h, preRemove: Math.floor((halfLen + prePad) / down) };
    cache.set(key, filt);
  }
  const { h, preRemove } = filt;
  const nIn = x.length;
  let nOut = nIn * up;
  nOut = Math.floor(nOut / down) + (nOut % down ? 1 : 0);
  const out = new Float32Array(nOut), L = h.length;
  // upfirdn：y[i] = Σ_j x[j] h[i*down - j*up]
  for (let o = 0; o < nOut; o++) {
    const i = o + preRemove, pos = i * down;
    let jHi = Math.floor(pos / up);
    if (jHi > nIn - 1) jHi = nIn - 1;
    let acc = 0;
    for (let j = jHi; j >= 0; j--) {
      const k = pos - j * up;
      if (k >= L) break;
      acc += x[j] * h[k];
    }
    out[o] = acc;
  }
  return out;
}
