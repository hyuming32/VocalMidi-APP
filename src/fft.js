// 混合基數（2、3、4、5…）Stockham 複數 FFT，雙精度。
// 支援任意可分解為小質因數的長度（MDX 用 7680、6144、5120；YIN 用 2048）。

function factorize(n) {
  const out = [];
  for (const p of [4, 2, 3, 5]) {
    while (n % p === 0) { out.push(p); n /= p; }
  }
  for (let p = 7; n > 1; p += 2) {
    while (n % p === 0) { out.push(p); n /= p; }
  }
  return out;
}

const plans = new Map();

export function plan(n) {
  let p = plans.get(n);
  if (p) return p;
  const factors = factorize(n);
  // 預先算好每一級的旋轉因子。
  const stages = [];
  let ns = n, s = 1;
  for (const r of factors) {
    const m = ns / r;
    const tw = new Float64Array(2 * m * r);      // W_ns^{q t}
    for (let q = 0; q < m; q++) {
      for (let t = 0; t < r; t++) {
        const a = -2 * Math.PI * q * t / ns;
        tw[2 * (q * r + t)] = Math.cos(a);
        tw[2 * (q * r + t) + 1] = Math.sin(a);
      }
    }
    const roots = new Float64Array(2 * r);       // W_r^k
    for (let k = 0; k < r; k++) {
      roots[2 * k] = Math.cos(-2 * Math.PI * k / r);
      roots[2 * k + 1] = Math.sin(-2 * Math.PI * k / r);
    }
    stages.push({ r, m, s, tw, roots });
    ns = m; s *= r;
  }
  p = { n, stages, re: new Float64Array(n), im: new Float64Array(n), ar: new Float64Array(8), ai: new Float64Array(8) };
  plans.set(n, p);
  return p;
}

/** 原地正向 FFT（re, im 為 Float64Array，長度 n）。inverse=true 時不做 1/n 縮放。 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  const P = plan(n);
  if (inverse) for (let i = 0; i < n; i++) im[i] = -im[i];
  let xr = re, xi = im, yr = P.re, yi = P.im;
  for (const { r, m, s, tw, roots } of P.stages) {
    if (r === 2) {
      for (let q = 0; q < m; q++) {
        const wr = tw[2 * (2 * q + 1)], wi = tw[2 * (2 * q + 1) + 1];
        for (let k = 0; k < s; k++) {
          const i0 = k + s * q, i1 = k + s * (q + m);
          const ar = xr[i0], ai = xi[i0], br = xr[i1], bi = xi[i1];
          const o = k + s * 2 * q;
          yr[o] = ar + br; yi[o] = ai + bi;
          const dr = ar - br, di = ai - bi;
          yr[o + s] = dr * wr - di * wi; yi[o + s] = dr * wi + di * wr;
        }
      }
    } else if (r === 4) {
      for (let q = 0; q < m; q++) {
        const b = 8 * q;
        const w1r = tw[b + 2], w1i = tw[b + 3], w2r = tw[b + 4], w2i = tw[b + 5], w3r = tw[b + 6], w3i = tw[b + 7];
        for (let k = 0; k < s; k++) {
          const i0 = k + s * q, i1 = i0 + s * m, i2 = i1 + s * m, i3 = i2 + s * m;
          const a0r = xr[i0], a0i = xi[i0], a1r = xr[i1], a1i = xi[i1];
          const a2r = xr[i2], a2i = xi[i2], a3r = xr[i3], a3i = xi[i3];
          const t0r = a0r + a2r, t0i = a0i + a2i, t1r = a0r - a2r, t1i = a0i - a2i;
          const t2r = a1r + a3r, t2i = a1i + a3i, t3r = a1r - a3r, t3i = a1i - a3i;
          // W_4 = -i
          const o = k + s * 4 * q;
          yr[o] = t0r + t2r; yi[o] = t0i + t2i;
          let cr = t1r + t3i, ci = t1i - t3r;                  // t1 - i t3
          yr[o + s] = cr * w1r - ci * w1i; yi[o + s] = cr * w1i + ci * w1r;
          cr = t0r - t2r; ci = t0i - t2i;
          yr[o + 2 * s] = cr * w2r - ci * w2i; yi[o + 2 * s] = cr * w2i + ci * w2r;
          cr = t1r - t3i; ci = t1i + t3r;                      // t1 + i t3
          yr[o + 3 * s] = cr * w3r - ci * w3i; yi[o + 3 * s] = cr * w3i + ci * w3r;
        }
      }
    } else {
      const ar = P.ar.length >= r ? P.ar : new Float64Array(r), ai = P.ai.length >= r ? P.ai : new Float64Array(r);
      for (let q = 0; q < m; q++) {
        for (let k = 0; k < s; k++) {
          for (let j = 0; j < r; j++) { const i = k + s * (q + j * m); ar[j] = xr[i]; ai[j] = xi[i]; }
          const o = k + s * r * q;
          for (let t = 0; t < r; t++) {
            let sr = 0, si = 0;
            for (let j = 0; j < r; j++) {
              const e = (j * t) % r, cr = roots[2 * e], ci = roots[2 * e + 1];
              sr += ar[j] * cr - ai[j] * ci; si += ar[j] * ci + ai[j] * cr;
            }
            const wr = tw[2 * (q * r + t)], wi = tw[2 * (q * r + t) + 1];
            yr[o + s * t] = sr * wr - si * wi; yi[o + s * t] = sr * wi + si * wr;
          }
        }
      }
    }
    [xr, yr] = [yr, xr]; [xi, yi] = [yi, xi];
  }
  if (xr !== re) { re.set(xr); im.set(xi); }
  if (inverse) for (let i = 0; i < n; i++) im[i] = -im[i];
}

/**
 * 兩個實數訊號一起做 rfft：a、b 長度 n → 各自 n/2+1 個頻帶（實部、虛部）。
 * 打包成 z = a + i b，一次複數 FFT 再拆開。
 */
export function rfft2(a, b, outAr, outAi, outBr, outBi, work) {
  const n = a.length, re = work.re, im = work.im;
  for (let i = 0; i < n; i++) { re[i] = a[i]; im[i] = b[i]; }
  fft(re, im);
  const half = n >> 1;
  for (let k = 0; k <= half; k++) {
    const j = (n - k) % n;
    const zr = re[k], zi = im[k], cr = re[j], ci = -im[j];   // conj(Z[n-k])
    outAr[k] = 0.5 * (zr + cr); outAi[k] = 0.5 * (zi + ci);
    // (Z - conj)/(2i) = -i/2 (Z - conj)
    const dr = zr - cr, di = zi - ci;
    outBr[k] = 0.5 * di; outBi[k] = -0.5 * dr;
  }
}

/** 兩組半頻譜（n/2+1）一起做 irfft，輸出含 1/n 縮放（與 numpy.fft.irfft 相同）。 */
export function irfft2(Ar, Ai, Br, Bi, outA, outB, work) {
  const n = outA.length, re = work.re, im = work.im, half = n >> 1;
  // 依 numpy：忽略 DC 與 Nyquist 的虛部。
  for (let k = 0; k <= half; k++) {
    let ar = Ar[k], ai = Ai[k], br = Br[k], bi = Bi[k];
    if (k === 0 || (k === half && n % 2 === 0)) { ai = 0; bi = 0; }
    // Z[k] = A[k] + i B[k]
    re[k] = ar - bi; im[k] = ai + br;
    if (k > 0 && k < n - k) {
      // Z[n-k] = conj(A[k]) + i conj(B[k])
      re[n - k] = ar + bi; im[n - k] = -ai + br;
    }
  }
  fft(re, im, true);
  const inv = 1 / n;
  for (let i = 0; i < n; i++) { outA[i] = re[i] * inv; outB[i] = im[i] * inv; }
}

export function workspace(n) {
  return { re: new Float64Array(n), im: new Float64Array(n) };
}
