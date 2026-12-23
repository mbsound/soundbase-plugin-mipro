// Looking for receiver channels on a port.
//
// The port is opened, the receivers are taken under remote control (a port where nothing answers that is not
// one of theirs), and every ID from 01 to 64 is asked what it is. Whatever answers is a channel.

import { cmd, parseModel, FIRST_ID, LAST_ID } from './wire.js';
import { acquireBus, releaseBus } from './bus.js';

/**
 * @param {string} key  the port
 * @param {() => Promise<object>} [connect]
 * @returns {Promise<{ id: number, series: string }[]>}  empty when no receiver answers
 */
export async function findChannels(key, connect, timing) {
  let bus;
  const found = [];
  try {
    bus = await acquireBus(key, connect, timing);
    await bus.open();
    for (let id = FIRST_ID; id <= LAST_ID; id++) {
      const r = await bus.send(cmd.model(id));
      const m = r.ok ? parseModel(r.text) : null;
      if (m?.series) found.push({ id, series: m.series });
    }
  } catch {
    // nothing of theirs on this port
  } finally {
    await releaseBus(bus).catch(() => {});
  }
  return found;
}
