// Simulated receivers: one of every product, all on one made-up port, so every card and settings dialog
// can be looked at with nothing attached. Their readings move a little so the meters are alive.

import { MODELS } from '../models.js';
import { twoReadings } from '../wire.js';
import { FakePort } from './fake-bus.js';

export const SIM_PORT = 'simulated';

export function startSimulators() {
  const units = [];
  const channels = [];
  let next = 1;
  MODELS.forEach((model, n) => {
    const ids = [];
    for (let i = 0; i < model.channels; i++) {
      const id = next++;
      ids.push(id);
      channels.push({
        id, series: model.series, name: `SIM ${String(id).padStart(2, '0')}`, group: 1 + (n % 6), channel: 1 + i,
        bandStart: 482 + (n % 4) * 36, bandSteps: 1440, squelch: 1 + (i % 3), encryption: i === 1,
      });
    }
    // each shown at an address of its own: SoundBase keeps one device per address
    units.push({ key: model.id, model, ids, label: `127.0.50.${n + 1}` });
  });
  const port = new FakePort(channels);
  let tick = 0;
  const timer = setInterval(() => {
    tick += 1;
    for (const c of port.channels.values()) {
      const wave = Math.sin((tick + c.id * 7) / 9);
      c.rfA = 0x70 + Math.round(wave * 0x18);
      c.rfB = 0x68 + Math.round(Math.cos((tick + c.id * 5) / 7) * 0x18);
      c.phase = wave > 0 ? 0x12 : 0;
      c.af = twoReadings(c.series) ? 0x70 + Math.round((wave + 1) * 0x20) : Math.round((wave + 1) * 3);
    }
  }, 150);
  timer.unref?.();
  return {
    port,
    // the one made-up port, opened afresh each time
    connect: async () => { port.removeAllListeners(); port.destroyed = false; port.buffer = ''; return port; },
    list: () => units,
    get: (k) => units.find((u) => u.key === k) ?? null,
    stop: () => clearInterval(timer),
  };
}
