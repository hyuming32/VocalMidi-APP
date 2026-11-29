// 16-bit PCM WAV 讀寫（讀取只供測試；瀏覽器用 decodeAudioData）。

export function encodeWav(channels, rate) {
  const n = channels[0].length, c = channels.length, bytes = 44 + n * c * 2;
  const buf = new ArrayBuffer(bytes), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, bytes - 8, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, c, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * c * 2, true); v.setUint16(32, c * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * c * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < c; k++) {
      const s = Math.max(-1, Math.min(1, channels[k][i]));
      v.setInt16(o, Math.round(s * 32767), true); o += 2;
    }
  }
  return new Uint8Array(buf);
}

export function decodeWav(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 12, fmt = null;
  while (o + 8 <= v.byteLength) {
    const id = String.fromCharCode(...bytes.subarray(o, o + 4)), size = v.getUint32(o + 4, true);
    if (id === 'fmt ') fmt = { format: v.getUint16(o + 8, true), channels: v.getUint16(o + 10, true), rate: v.getUint32(o + 12, true), bits: v.getUint16(o + 22, true) };
    if (id === 'data') {
      const c = fmt.channels, step = fmt.bits / 8, n = Math.floor(size / (c * step));
      const out = Array.from({ length: c }, () => new Float32Array(n));
      for (let i = 0; i < n; i++) for (let k = 0; k < c; k++) {
        const p = o + 8 + (i * c + k) * step;
        out[k][i] = fmt.format === 3 ? v.getFloat32(p, true) : fmt.bits === 16 ? v.getInt16(p, true) / 32768 : v.getInt32(p, true) / 2 ** 31;
      }
      return { channels: out, rate: fmt.rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error('不是有效的 WAV');
}
