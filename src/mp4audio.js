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

function audioSpecificConfig(b, esds) {
  // esds：version/flags(4) → ES_Descriptor(0x03) → DecoderConfig(0x04) → DecoderSpecificInfo(0x05)
  let d = descriptor(b, esds.body + 4);
  if (d.tag !== 0x03) throw new Error('esds 格式不正確');
  let pos = d.start + 2;
  const flags = b[pos++];
  if (flags & 0x80) pos += 2;
  if (flags & 0x40) pos += 1 + b[pos];
  if (flags & 0x20) pos += 2;
  d = descriptor(b, pos);
  if (d.tag !== 0x04) throw new Error('esds 缺少 DecoderConfig');
  const objectTypeIndication = b[d.start];
  if (objectTypeIndication !== 0x40 && objectTypeIndication !== 0x67) throw new Error('聲音軌不是 AAC');
  const s = descriptor(b, d.start + 13);
  if (s.tag !== 0x05) throw new Error('esds 缺少 AudioSpecificConfig');
  const a = b[s.start], c = b[s.start + 1];
  let objectType = a >> 3, freqIndex = ((a & 7) << 1) | (c >> 7);
  const channels = (c >> 3) & 15;
  if (objectType === 5 || objectType === 29) objectType = 2;     // HE-AAC：以 AAC-LC 標頭，解碼器自行偵測 SBR
  if (freqIndex === 15) throw new Error('不支援的取樣率設定');
  return { objectType, freqIndex, channels };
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

/** 回傳 { aac: ADTS 格式的 AAC（Uint8Array）, skipSeconds: 解碼後開頭要剪掉的秒數 }。 */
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
    if (!esds) { found = found || { error: '找不到 AAC 設定（esds）' }; continue; }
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
    found = { config: audioSpecificConfig(b, esds), table: sampleTable(b, stbl), skipSeconds };
    break;
  }
  if (!found) throw new Error('影片裡沒有聲音軌');
  if (found.error) throw new Error(found.error);
  const { config, table: { sizes, chunks }, skipSeconds } = found;
  let total = 0;
  for (const s of sizes) total += s + 7;
  const out = new Uint8Array(total);
  const profile = config.objectType - 1;
  let o = 0, done = 0;
  for (const ch of chunks) {
    let len = 0;
    for (let i = 0; i < ch.count; i++) len += sizes[ch.first + i];
    const data = await readRange(file, ch.offset, ch.offset + len);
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
    done += ch.count;
    if (onProgress) onProgress(done, sizes.length);
  }
  return { aac: out.subarray(0, o), skipSeconds };
}
