// WebAudio 播放器：支援人聲、伴奏、原曲（人聲＋伴奏）、MIDI、人聲＋MIDI 五種模式。
import { renderNotes } from './synth.js';

function toArrayBuffer(bytes) {
  if (!bytes) return null;
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export class Player {
  constructor({ vocalWav, musicWav, duration, getNotes, onTick, onStateChange } = {}) {
    this.vocalWav = vocalWav;
    this.musicWav = musicWav;
    this.duration = Math.max(0, duration || 0);
    this.getNotes = getNotes || (() => []);
    this.onTick = onTick || (() => {});
    this.onStateChange = onStateChange || (() => {});

    this.mode = 'original';
    this.playing = false;
    this.currentTime = 0;

    this._ctx = null;
    this._vocalBuf = null;
    this._musicBuf = null;
    this._midiBuf = null;
    this._midiDirty = true;
    this._sources = [];
    this._raf = 0;
    this._startCtxTime = 0;
    this._startOffset = 0;
  }

  _ensureCtx() {
    if (!this._ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this._ctx = new AC();
    }
    if (this._ctx.state === 'suspended') return this._ctx.resume();
    return Promise.resolve();
  }

  async _decodeWav(bytes) {
    const buf = toArrayBuffer(bytes);
    if (!buf) return null;
    return this._ctx.decodeAudioData(buf);
  }

  async _getVocal() {
    if (!this._vocalBuf && this.vocalWav) this._vocalBuf = await this._decodeWav(this.vocalWav);
    return this._vocalBuf;
  }

  async _getMusic() {
    if (!this._musicBuf && this.musicWav) this._musicBuf = await this._decodeWav(this.musicWav);
    return this._musicBuf;
  }

  _getMidi() {
    if (this._midiDirty || !this._midiBuf) {
      const rate = this._ctx.sampleRate || 44100;
      const pcm = renderNotes(this.getNotes(), Math.max(1, this.duration), rate);
      const buf = this._ctx.createBuffer(1, pcm.length, rate);
      buf.getChannelData(0).set(pcm);
      this._midiBuf = buf;
      this._midiDirty = false;
    }
    return this._midiBuf;
  }

  markMidiDirty() {
    this._midiDirty = true;
  }

  async _buffersForMode(mode) {
    const out = [];
    if (mode === 'vocal' || mode === 'original' || mode === 'vocal+midi') {
      const v = await this._getVocal();
      if (v) out.push(v);
    }
    if (mode === 'music' || mode === 'original') {
      const m = await this._getMusic();
      if (m) out.push(m);
    }
    if (mode === 'midi' || mode === 'vocal+midi') {
      out.push(this._getMidi());
    }
    return out;
  }

  _stopSources() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    for (const s of this._sources) {
      try { s.stop(); } catch { /* 已停止 */ }
      try { s.disconnect(); } catch { /* 無 */ }
    }
    this._sources = [];
  }

  async play(fromTime = this.currentTime) {
    await this._ensureCtx();
    const offset = fromTime >= this.duration - 0.02 ? 0 : Math.max(0, fromTime);
    const bufs = await this._buffersForMode(this.mode);
    if (!bufs.length) return;

    this._stopSources();
    const now = this._ctx.currentTime;
    this._startCtxTime = now;
    this._startOffset = offset;
    this.currentTime = offset;
    this.playing = true;

    for (const buf of bufs) {
      if (offset >= buf.duration) continue;
      const src = this._ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this._ctx.destination);
      src.start(now, offset);
      this._sources.push(src);
    }

    this.onStateChange(true);
    const tick = () => {
      if (!this.playing) return;
      const t = this._startOffset + (this._ctx.currentTime - this._startCtxTime);
      if (t >= this.duration) {
        this.pause(this.duration);
        return;
      }
      this.currentTime = t;
      this.onTick(t);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  pause(atTime = null) {
    if (atTime !== null) {
      this.currentTime = atTime;
    } else if (this.playing && this._ctx) {
      this.currentTime = Math.min(this.duration, this._startOffset + (this._ctx.currentTime - this._startCtxTime));
    }
    this.playing = false;
    this._stopSources();
    this.onTick(this.currentTime);
    this.onStateChange(false);
    return this.currentTime;
  }

  async toggle(fromTime = this.currentTime) {
    if (this.playing) {
      this.pause();
    } else {
      await this.play(fromTime);
    }
  }

  async setMode(mode) {
    this.mode = mode;
    if (this.playing) {
      const t = this.pause();
      await this.play(t);
    }
  }

  seek(time) {
    this.currentTime = Math.max(0, Math.min(this.duration, time));
    if (this.playing) this.play(this.currentTime);
    else this.onTick(this.currentTime);
  }

  dispose() {
    this.playing = false;
    this._stopSources();
    if (this._ctx) {
      this._ctx.close().catch(() => {});
      this._ctx = null;
    }
    this._vocalBuf = null;
    this._musicBuf = null;
    this._midiBuf = null;
  }
}
