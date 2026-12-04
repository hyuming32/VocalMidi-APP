// WebAudio 播放器：支援人聲、伴奏、原曲（人聲＋伴奏）、MIDI、人聲＋MIDI 五種模式。
import { renderNotes, renderNotesPiano } from './synth.js';

function toArrayBuffer(bytes) {
  if (!bytes) return null;
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export class Player {
  constructor({ vocalWav, musicWav, duration, getNotes, onTick, onStateChange, normalizeVocal = false, midiBoost = 1 } = {}) {
    this.normalizeVocal = Boolean(normalizeVocal);
    this.midiBoost = Number.isFinite(midiBoost) ? midiBoost : 1;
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

    // 音量：normalizeVocal 時錄音自動拉到適當音量（_vocalNorm）再乘使用者倍率；MIDI 乘 midiBoost
    this.vocalVolume = 1;
    this.midiVolume = 1;
    this._vocalNorm = 1;
    this._vocalGain = null;
    this._midiGain = null;
  }

  _ensureCtx() {
    // iOS 17+：切成「播放」工作階段，聲音走底部喇叭、不受靜音鍵影響（用過麥克風後會停在聽筒）
    try {
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
        navigator.audioSession.type = 'playback';
      }
    } catch { /* 不支援就略過 */ }
    if (!this._ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this._ctx = new AC();
      const limiter = this._ctx.createDynamicsCompressor();
      limiter.threshold.value = -1;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.1;
      limiter.connect(this._ctx.destination);
      this._vocalGain = this._ctx.createGain();
      this._midiGain = this._ctx.createGain();
      this._vocalGain.connect(limiter);
      this._midiGain.connect(limiter);
      this._applyGains();
    }
    if (this._ctx.state !== 'running') return this._ctx.resume().catch(() => {});
    return Promise.resolve();
  }

  _applyGains() {
    if (!this._ctx) return;
    const now = this._ctx.currentTime;
    this._vocalGain?.gain.setTargetAtTime(this._vocalNorm * this.vocalVolume, now, 0.02);
    this._midiGain?.gain.setTargetAtTime(this.midiBoost * this.midiVolume, now, 0.02);
  }

  /** 設定播放音量倍率（0～2，1＝預設） */
  setVolumes({ vocal, midi } = {}) {
    if (Number.isFinite(vocal)) this.vocalVolume = Math.max(0, vocal);
    if (Number.isFinite(midi)) this.midiVolume = Math.max(0, midi);
    this._applyGains();
  }

  async _decodeWav(bytes) {
    const buf = toArrayBuffer(bytes);
    if (!buf) return null;
    return this._ctx.decodeAudioData(buf);
  }

  async _getVocal() {
    if (!this._vocalBuf && this.vocalWav) {
      this._vocalBuf = await this._decodeWav(this.vocalWav);
      // 錄音時關掉自動增益，原始音量偏小：依最大值把播放音量拉到約 −1 dB（最多放大 8 倍，只影響播放）
      let peak = 0;
      if (this._vocalBuf) {
        for (let c = 0; c < this._vocalBuf.numberOfChannels; c++) {
          const d = this._vocalBuf.getChannelData(c);
          for (let i = 0; i < d.length; i++) {
            const a = Math.abs(d[i]);
            if (a > peak) peak = a;
          }
        }
      }
      this._vocalNorm = this.normalizeVocal && peak > 1e-4 ? Math.min(8, 0.89 / peak) : 1;
      this._applyGains();
    }
    return this._vocalBuf;
  }

  async _getMusic() {
    if (!this._musicBuf && this.musicWav) this._musicBuf = await this._decodeWav(this.musicWav);
    return this._musicBuf;
  }

  async _getMidi() {
    if (this._midiDirty || !this._midiBuf) {
      const rate = this._ctx.sampleRate || 44100;
      const notes = this.getNotes();
      const dur = Math.max(1, this.duration);
      let pcm;
      try {
        pcm = await renderNotesPiano(this._ctx, notes, dur, rate); // 真鋼琴取樣
      } catch {
        pcm = renderNotes(notes, dur, rate); // 取樣整個失敗：退回加法合成
      }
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
      if (v) out.push({ buf: v, kind: 'vocal' });
    }
    if (mode === 'music' || mode === 'original') {
      const m = await this._getMusic();
      if (m) out.push({ buf: m, kind: 'music' });
    }
    if (mode === 'midi' || mode === 'vocal+midi') {
      out.push({ buf: await this._getMidi(), kind: 'midi' });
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

    for (const { buf, kind } of bufs) {
      if (offset >= buf.duration) continue;
      const src = this._ctx.createBufferSource();
      src.buffer = buf;
      src.connect(kind === 'midi' ? this._midiGain : kind === 'vocal' ? this._vocalGain : this._ctx.destination);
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
