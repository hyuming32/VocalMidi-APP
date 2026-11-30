import { GATE_DB } from './pitchConfig.js';
import { PitchTracker } from './pitchTracker.js';

let currentGateDb = GATE_DB;
let tracker = new PitchTracker(48000, currentGateDb);

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;

  switch (msg.type) {
    case 'init':
      currentGateDb = msg.gateDb ?? GATE_DB;
      tracker = new PitchTracker(msg.rate, currentGateDb);
      break;
    case 'rate':
      tracker = new PitchTracker(msg.rate, currentGateDb);
      break;
    case 'gate':
      currentGateDb = msg.gateDb;
      tracker.setGateDb(msg.gateDb);
      break;
    case 'reset':
      tracker.reset();
      break;
    case 'audio': {
      const result = tracker.pushChunk(msg.samples, msg.frame);
      if (result) {
        self.postMessage({
          type: 'frame',
          t: result.t,
          hz: result.hz,
          db: result.db,
          features: result.features,
        });
      }
      break;
    }
  }
};
