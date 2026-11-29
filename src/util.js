// numpy／Python 行為的小工具：四捨六入五成雙、百分位數、忽略 NaN 的中位數。

/** Python round()：半數取偶。 */
export function roundHalfEven(x) {
  const r = Math.round(x);
  if (Math.abs(x % 1) === 0.5) return 2 * Math.round(x / 2);
  return r;
}

export function median(arr, start = 0, stop = arr.length) {
  const n = stop - start;
  if (n <= 0) return NaN;
  const a = Float64Array.prototype.slice.call(arr, start, stop).sort();
  const h = n >> 1;
  return n % 2 ? a[h] : 0.5 * (a[h - 1] + a[h]);
}

/** numpy.percentile（linear）。 */
export function percentile(arr, q) {
  const n = arr.length;
  if (!n) return NaN;
  const a = Float64Array.from(arr).sort();
  const idx = (q / 100) * (n - 1);
  const lo = Math.floor(idx), hi = Math.min(n - 1, lo + 1);
  return a[lo] + (a[hi] - a[lo]) * (idx - lo);
}

/** [起, 迄) 的連續 true 區段。 */
export function runs(mask) {
  const out = [];
  let start = -1;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) { if (start < 0) start = i; }
    else if (start >= 0) { out.push([start, i]); start = -1; }
  }
  if (start >= 0) out.push([start, mask.length]);
  return out;
}

/** 忽略 NaN 的滑動中位數；原本是 NaN 的位置保持 NaN（同 pitch.nan_median）。 */
export function nanMedian(values, size) {
  const n = values.length, half = size >> 1, out = new Float64Array(n), buf = new Float64Array(size);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(values[i])) { out[i] = NaN; continue; }
    let c = 0;
    for (let j = i - half; j <= i + half; j++) {
      if (j >= 0 && j < n && Number.isFinite(values[j])) buf[c++] = values[j];
    }
    out[i] = median(buf, 0, c);
  }
  return out;
}

export function clip(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
