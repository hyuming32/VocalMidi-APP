// 音符編輯與復原／重做：vocalmidi/editing.py 的移植。音符永遠依起點排序且互不重疊。
export const MIN_LENGTH = 0.02;
const copy = (n) => ({ ...n });

function clean(notes) {
  const sorted = notes.map(copy).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const out = [];
  for (const n of sorted) {
    n.pitch = Math.max(0, Math.min(127, Math.trunc(n.pitch)));
    const last = out[out.length - 1];
    if (last && n.start < last.end) {
      last.end = n.start;
      if (last.end - last.start < MIN_LENGTH) out.pop();
    }
    if (n.end - n.start >= MIN_LENGTH) out.push(n);
  }
  return out;
}

const same = (a, b) => a.length === b.length && a.every((n, i) => n.start === b[i].start && n.end === b[i].end && n.pitch === b[i].pitch && n.velocity === b[i].velocity);

export class NoteEditor {
  constructor(notes = [], original = null) {
    this.notes = clean(notes);
    this.undoStack = []; this.redoStack = [];
    this.original = original ? clean(original) : this.notes.map(copy);
  }

  /** 重建自動轉譜基準，呼叫端可用回傳值判斷是否有手動修改。 */
  replaceTranscription(notes) {
    if (this.edited) return false;
    this.notes = clean(notes);
    this.original = this.notes.map(copy);
    this.undoStack = [];
    this.redoStack = [];
    return true;
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get edited() { return !same(this.notes, this.original); }

  commit(notes) {
    notes = clean(notes);
    if (same(notes, this.notes)) return false;
    this.undoStack.push(this.notes);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.notes = notes; this.redoStack = [];
    return true;
  }

  undo() { if (!this.undoStack.length) return false; this.redoStack.push(this.notes); this.notes = this.undoStack.pop(); return true; }
  redo() { if (!this.redoStack.length) return false; this.undoStack.push(this.notes); this.notes = this.redoStack.pop(); return true; }
  revert() { return this.commit(this.original); }

  noteAt(time, pitch = null, tolerance = 0.6) {
    let best = null, bestD = null;
    this.notes.forEach((n, i) => {
      if (n.start <= time && time <= n.end) {
        const d = pitch === null ? 0 : Math.abs(n.pitch - pitch);
        if (pitch === null || d <= tolerance) if (best === null || d < bestD) { best = i; bestD = d; }
      }
    });
    return best;
  }

  valid(indices) { return [...new Set(indices)].filter((i) => i >= 0 && i < this.notes.length).sort((a, b) => a - b); }

  transpose(indices, semitones) {
    indices = this.valid(indices);
    if (!indices.length) return null;
    const notes = this.notes.map(copy);
    for (const i of indices) {
      const n = notes[i];
      const pitch = Math.max(0, Math.min(127, n.pitch + semitones));
      if (pitch !== n.pitch) {
        n.pitch = pitch;
        delete n.cents;
        delete n.uncertain;
        delete n.alt;
      }
    }
    return this.commit(notes) ? indices : null;
  }

  delete(indices) {
    const set = new Set(this.valid(indices));
    if (!set.size) return null;
    this.commit(this.notes.filter((_, i) => !set.has(i)));
    return [];
  }

  split(index, time) {
    if (!(index >= 0 && index < this.notes.length)) return null;
    const n = this.notes[index];
    if (!(n.start + MIN_LENGTH <= time && time <= n.end - MIN_LENGTH)) return null;
    const notes = this.notes.map(copy);
    notes.splice(index, 1, { ...n, end: time }, { ...n, start: time });
    this.commit(notes);
    return [index, index + 1];
  }

  merge(indices) {
    indices = this.valid(indices);
    if (indices.length < 2) return null;
    const a = indices[0], b = indices[indices.length - 1];
    const group = this.notes.slice(a, b + 1);
    const main = group.reduce((m, n) => (n.end - n.start > m.end - m.start ? n : m));
    const merged = { start: group[0].start, end: group[group.length - 1].end, pitch: main.pitch, velocity: main.velocity };
    this.commit([...this.notes.slice(0, a), merged, ...this.notes.slice(b + 1)]);
    return [a];
  }

  move(index, { dt = 0, semitones = 0, start = null, end = null } = {}) {
    if (!(index >= 0 && index < this.notes.length)) return null;
    const n = this.notes[index];
    let s = start === null ? n.start + dt : start, e = end === null ? n.end + dt : end;
    const low = index ? this.notes[index - 1].end : 0;
    const high = index + 1 < this.notes.length ? this.notes[index + 1].start : Infinity;
    if (start === null && end === null) {
      const length = n.end - n.start;
      s = Math.min(Math.max(s, low), high - length); e = s + length;
    }
    s = Math.max(s, low); e = Math.min(e, high);
    if (e - s < MIN_LENGTH) return null;
    const notes = this.notes.map(copy);
    notes[index] = { start: s, end: e, pitch: Math.max(0, Math.min(127, n.pitch + semitones)), velocity: n.velocity };
    return this.commit(notes) ? [index] : null;
  }
}
