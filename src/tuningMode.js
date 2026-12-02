import { clip, roundHalfEven } from './util.js';

export const UNCERTAIN_CENTS = 35;
export const SNAP_KEY_CONFIDENCE = 0.1;
const SNAP_BOUNDARY_CENTS = 38;
const UNCERTAIN_DEVIATION_CENTS = 30;

/** 音高與偏音以 cents 表示，音階以 12 個音級的集合表示。 */
export function quantizeNote({ pitchCents, tuning = 0, mode = 'follow', snapStrength = 0.5,
  scale, referencePitch, deviation = 0 }) {
  const corrected = pitchCents - (mode === 'fixed' ? 0 : tuning);
  let pitch = referencePitch ?? roundHalfEven(corrected / 100);
  let offset = corrected - pitch * 100;
  const neighbor = pitch + (offset < 0 ? -1 : 1);
  const inScale = (note) => scale.has(((note % 12) + 12) % 12);
  const distance = Math.abs(offset);
  // 強度越高，越早把模糊的調外音吸到另一側的調內音。
  if (mode === 'snap' && scale && snapStrength > 0 && distance <= 50 + 1e-8 &&
      distance + 1e-8 >= 50 - (50 - SNAP_BOUNDARY_CENTS) * clip(snapStrength, 0, 1) && !inScale(pitch) && inScale(neighbor)) {
    pitch = neighbor;
    offset = corrected - pitch * 100;
  }
  // 吸附到相鄰格後可能超過半音中點，保留相對所選格線的偏差方向。
  const cents = clip(offset, -50, 50);
  const uncertain = Math.abs(cents) + 1e-8 >= UNCERTAIN_CENTS || deviation >= UNCERTAIN_DEVIATION_CENTS;
  // 正好位於格線上時，只有音高變動過大才會出現候選音。
  const step = cents < 0 || (cents === 0 && pitch === 127) ? -1 : 1;
  return { pitch, cents, uncertain, alt: uncertain ? pitch + step : null };
}
