// 從 MP4／MOV／M4A 影片取出 AAC 聲音軌，轉成 ADTS 串流（瀏覽器都能 decodeAudioData）。
// 只讀 moov 與聲音樣本，不把整部影片讀進記憶體。

const text = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

async function readRange(file, start, end) {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

/** 掃描最上層 box，回傳 { type: [start, size] }（第一個）。 */
async function topBoxes(file) {
  const out = {};
  let pos = 0;
  while (pos + 8 <= file.size) {
    const h = await readRange(file, pos, Math.min(file.size, pos + 16));
    const v = new DataView(h.buffer);
    let size = v.getUint32(0), header = 8;
    const type = text(h, 4);
    if (size === 1) { size = Number(v.getBigUint64(8)); header = 16; }
    else if (size === 0) size = file.size - pos;
    if (size < header) break;
    if (!(type in out)) out[type] = [pos, size, header];
    pos += size;
  }
  return out;
}

/** 在 buffer 的 [start, end) 內找子 box。 */
function children(b, start, end) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = v.getUint32(pos), header = 8;
    const type = text(b, pos + 4);
    if (size === 1) { size = Number(v.getBigUint64(pos + 8)); header = 16; }
    else if (size === 0) size = end - pos;
    if (size < header || pos + size > end) break;
    out.push({ type, start: pos, body: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}
const child = (b, box, type) => children(b, box.body, box.end).find((c) => c.type === type);

function descriptor(b, pos) {
  // MPEG-4 descriptor：tag ＋ 可變長度
  const tag = b[pos++];
  let len = 0;
  for (let i = 0; i < 4; i++) { const c = b[pos++]; len = (len << 7) | (c & 0x7f); if (!(c & 0x80)) break; }
  return { tag, start: pos, end: pos + len };
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** 從 esds 取出 AudioSpecificConfig；找不到時依 sample entry 的取樣率與聲道數推定（AAC-LC）。 */
function audioSpecificConfig(b, esds, entryInfo) {
  let asc = null;
  if (esds) try {
    // esds：version/flags(4) → ES_Descriptor(0x03) → DecoderConfig(0x04) → DecoderSpecificInfo(0x05)
    // 有些檔案沒有包 ES_Descriptor，或描述子之間有其他欄位，所以逐一掃描找 0x04、0x05。
    const end = esds.end;
    const scan = (from, to, tag) => {
      for (let pos = from; pos < to - 1;) {
        const d = descriptor(b, pos);
        if (d.end > to || d.end <= pos) return null;
        if (d.tag === tag) return d;
        pos = d.end;
      }
      return null;
    };
    let pos = esds.body + 4, cfg = null;
    const es = descriptor(b, pos);
    if (es.tag === 0x03) {
      let p = es.start + 2;
      const flags = b[p++];
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + b[p];
      if (flags & 0x20) p += 2;
      cfg = scan(p, Math.min(es.end, end), 0x04);
    } else if (es.tag === 0x04) cfg = es;
    if (cfg) {
      const oti = b[cfg.start];
      if (oti !== 0x40 && oti !== 0x66 && oti !== 0x67 && oti !== 0x68) throw new Error(`聲音軌不是 AAC（類型 0x${oti.toString(16)}）`);
      const dsi = scan(cfg.start + 13, Math.min(cfg.end, end), 0x05);
      if (dsi && dsi.end - dsi.start >= 2) {
        const a = b[dsi.start], c = b[dsi.start + 1];
        asc = { objectType: a >> 3, freqIndex: ((a & 7) << 1) | (c >> 7), channels: (c >> 3) & 15 };
      }
    }
  } catch (e) {
    if (/不是 AAC/.test(e.message)) throw e;
  }
  if (!asc || asc.freqIndex === 15 || asc.channels === 0) {
    const idx = RATES.indexOf(entryInfo.rate);
    if (idx < 0) throw new Error(`找不到 AAC 設定，且取樣率 ${entryInfo.rate} 無法推定`);
    asc = { objectType: 2, freqIndex: idx, channels: Math.min(7, entryInfo.channels || 2), guessed: true };
  }
  if (asc.objectType === 5 || asc.objectType === 29) asc.objectType = 2;     // HE-AAC：以 AAC-LC 標頭，解碼器自行偵測 SBR
  if (asc.objectType < 1 || asc.objectType > 4) asc.objectType = 2;
  return asc;
}

function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }

function sampleTable(b, stbl) {
  const stsz = child(b, stbl, 'stsz'), stsc = child(b, stbl, 'stsc');
  const stco = child(b, stbl, 'stco') || child(b, stbl, 'co64');
  if (!stsz || !stsc || !stco) throw new Error('影片缺少樣本表');
  const fixed = u32(b, stsz.body + 4), count = u32(b, stsz.body + 8);
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || u32(b, stsz.body + 12 + 4 * i);
  const nChunks = u32(b, stco.body + 4), offsets = new Array(nChunks);
  for (let i = 0; i < nChunks; i++) {
    offsets[i] = stco.type === 'co64'
      ? u32(b, stco.body + 8 + 8 * i) * 4294967296 + u32(b, stco.body + 12 + 8 * i)
      : u32(b, stco.body + 8 + 4 * i);
  }
  const entries = u32(b, stsc.body + 4), runs = [];
  for (let i = 0; i < entries; i++) {
    const o = stsc.body + 8 + 12 * i;
    runs.push({ first: u32(b, o) - 1, perChunk: u32(b, o + 4) });
  }
  // 每個 chunk：起點 offset、樣本範圍
  const chunks = [];
  let sample = 0;
  for (let r = 0; r < runs.length; r++) {
    const last = r + 1 < runs.length ? runs[r + 1].first : nChunks;
    for (let ch = runs[r].first; ch < last && sample < count; ch++) {
      const n = Math.min(runs[r].perChunk, count - sample);
      chunks.push({ offset: offsets[ch], first: sample, count: n });
      sample += n;
    }
  }
  return { sizes, chunks };
}

export async function isIsoMedia(file) {
  const h = await readRange(file, 0, 12);
  return h.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(text(h, 4));
}

/**
 * 回傳 { m4a, aac, skipSeconds }：
 * m4a 為只含聲音軌的 M4A（保留原本的編輯清單，解碼器自己會剪掉編碼延遲）；
 * aac 為 ADTS 串流（備用，解碼後需自行剪掉 skipSeconds）。
 */
export async function extractAac(file, onProgress) {
  const top = await topBoxes(file);
  if (!top.moov) throw new Error('找不到影片的 moov（檔案可能不完整）');
  const [mStart, mSize] = top.moov;
  if (mSize > 200 * 1048576) throw new Error('影片索引過大');
  const b = await readRange(file, mStart, mStart + mSize);
  const moov = { body: 8, end: b.length };
  let found = null;
  for (const trak of children(b, moov.body, moov.end).filter((c) => c.type === 'trak')) {
    const mdia = child(b, trak, 'mdia');
    const hdlr = mdia && child(b, mdia, 'hdlr');
    if (!hdlr || text(b, hdlr.body + 8) !== 'soun') continue;
    const stbl = child(b, child(b, mdia, 'minf'), 'stbl');
    const stsd = child(b, stbl, 'stsd');
    const entry = children(b, stsd.body + 8, stsd.end)[0];
    if (!entry || entry.type !== 'mp4a') { found = found || { error: `聲音格式 ${entry ? entry.type : '?'} 不支援（只支援 AAC）` }; continue; }
    // mp4a sample entry：28 bytes（v0）；QuickTime v1／v2 再多 16／36 bytes
    const version = (b[entry.body + 8] << 8) | b[entry.body + 9];
    const skip = 28 + (version === 1 ? 16 : version === 2 ? 36 : 0);
    const esds = children(b, entry.body + skip, entry.end).find((c) => c.type === 'esds')
      || children(b, entry.body + skip, entry.end).flatMap((c) => c.type === 'wave' ? children(b, c.body, c.end) : []).find((c) => c.type === 'esds');

    // 編輯清單的起點（AAC 編碼器延遲，通常 1024 樣本）：解碼後要剪掉。
    let skipSeconds = 0;
    const mdhd = child(b, mdia, 'mdhd'), edts = child(b, trak, 'edts'), elst = edts && child(b, edts, 'elst');
    if (mdhd && elst) {
      const v1 = b[mdhd.body] === 1, timescale = u32(b, mdhd.body + (v1 ? 20 : 12));
      const ev1 = b[elst.body] === 1, n = u32(b, elst.body + 4);
      for (let i = 0, o = elst.body + 8; i < n; i++, o += ev1 ? 20 : 12) {
        const mediaTime = ev1 ? u32(b, o + 8) * 4294967296 + u32(b, o + 12) : u32(b, o + 4) | 0;
        if (mediaTime >= 0) { skipSeconds = mediaTime / timescale; break; }    // −1＝空白段，略過
      }
    }
    const stco = child(b, stbl, 'stco') || child(b, stbl, 'co64');
    const mvhd = children(b, moov.body, moov.end).find((c) => c.type === 'mvhd');
    const entryInfo = { channels: (b[entry.body + 16] << 8) | b[entry.body + 17], rate: ((b[entry.body + 24] << 8) | b[entry.body + 25]) };
    found = { config: audioSpecificConfig(b, esds, entryInfo), table: sampleTable(b, stbl), skipSeconds, trak, stco, mvhd };
    break;
  }
  if (!found) throw new Error('影片裡沒有聲音軌');
  if (found.error) throw new Error(found.error);
  const { config, table: { sizes, chunks }, skipSeconds, trak, stco, mvhd } = found;
  // 先讀出每個 chunk 的樣本（只讀聲音資料）。
  const pieces = [];
  let dataLen = 0, done = 0;
  for (const ch of chunks) {
    let len = 0;
    for (let i = 0; i < ch.count; i++) len += sizes[ch.first + i];
    pieces.push(await readRange(file, ch.offset, ch.offset + len));
    dataLen += len; done += ch.count;
    if (onProgress) onProgress(done, sizes.length);
  }
  return { m4a: buildM4a(b, trak, stco, mvhd, pieces, dataLen), aac: buildAdts(config, sizes, chunks, pieces), skipSeconds };
}

function box(type, ...parts) {
  let len = 8;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len), v = new DataView(out.buffer);
  v.setUint32(0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function buildM4a(b, trak, stco, mvhd, pieces, dataLen) {
  const ascii = (t) => Uint8Array.from(t, (c) => c.charCodeAt(0));
  const ftyp = box('ftyp', ascii('M4A '), new Uint8Array(4), ascii('M4A mp42isom'));
  const trakBytes = b.slice(trak.start, trak.end);
  const moov = box('moov', b.subarray(mvhd.start, mvhd.end), trakBytes);
  if (dataLen + 8 > 0xffffffff) throw new Error('聲音資料過大');
  // 改寫 chunk 位置：依序放在新的 mdat 裡。
  const v = new DataView(moov.buffer);
  const base = 8 + mvhd.end - mvhd.start;               // trak 在 moov 中的位置
  const entries = (stco.start - trak.start) + base + (stco.body - stco.start);
  let offset = ftyp.length + moov.length + 8;
  for (let i = 0; i < pieces.length; i++) {
    if (stco.type === 'co64') {
      v.setUint32(entries + 8 + 8 * i, Math.floor(offset / 4294967296));
      v.setUint32(entries + 12 + 8 * i, offset >>> 0);
    } else v.setUint32(entries + 8 + 4 * i, offset);
    offset += pieces[i].length;
  }
  const mdat = new Uint8Array(8 + dataLen);
  new DataView(mdat.buffer).setUint32(0, mdat.length);
  mdat.set(ascii('mdat'), 4);
  let o = 8;
  for (const p of pieces) { mdat.set(p, o); o += p.length; }
  const out = new Uint8Array(ftyp.length + moov.length + mdat.length);
  out.set(ftyp, 0); out.set(moov, ftyp.length); out.set(mdat, ftyp.length + moov.length);
  return out;
}

function buildAdts(config, sizes, chunks, pieces) {
  let total = 0;
  for (const s of sizes) total += s + 7;
  const out = new Uint8Array(total), profile = config.objectType - 1;
  let o = 0;
  chunks.forEach((ch, k) => {
    const data = pieces[k];
    let p = 0;
    for (let i = 0; i < ch.count; i++) {
      const size = sizes[ch.first + i], frame = size + 7;
      out[o] = 0xff; out[o + 1] = 0xf1;
      out[o + 2] = (profile << 6) | (config.freqIndex << 2) | (config.channels >> 2);
      out[o + 3] = ((config.channels & 3) << 6) | (frame >> 11);
      out[o + 4] = (frame >> 3) & 0xff;
      out[o + 5] = ((frame & 7) << 5) | 0x1f;
      out[o + 6] = 0xfc;
      out.set(data.subarray(p, p + size), o + 7);
      o += frame; p += size;
    }
  });
  return out.subarray(0, o);
}
