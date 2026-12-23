// A receiver channel used as a scanner.
//
// A sweep is the channel tuned to one frequency after another: each tuning answers with the RF level there.
// The channel cannot receive its transmitter while it scans. When the scan stops it is put back on the
// frequency it was on.

import { dbuvToDbm, STEP_KHZ } from './wire.js';

/** The steps a sweep can be made in, in kHz. */
export const STEPS_KHZ = [25, 50, 100, 125];
const FIRST_POINT_MS = 150;
const POINT_MS = 80;
const POINT_TRIES = 3;

const nearest = (list, v) => list.reduce((best, x) => (Math.abs(x - v) < Math.abs(best - v) ? x : best));

/**
 * A request snapped to what the channel can do: inside its band, on the 25 kHz grid, in one of the steps.
 * @param {{ min: number, max: number }} range  MHz
 * @param {{ startHz?: number, stopHz?: number, stepHz?: number, pointCount?: number }} cfg
 * @param {{ startHz: number, stopHz: number, stepHz: number } | null} before  the plan in force, for what `cfg` leaves out
 */
export function planSweep(range, cfg = {}, before = null) {
  const minK = Math.ceil((range.min * 1000) / STEP_KHZ) * STEP_KHZ;
  const maxK = Math.floor((range.max * 1000) / STEP_KHZ) * STEP_KHZ;
  const snap = (hz, fallback) => {
    const k = Number.isFinite(hz) ? Math.round(hz / 1000 / STEP_KHZ) * STEP_KHZ : fallback;
    return Math.min(maxK, Math.max(minK, k));
  };
  let startK = snap(cfg.startHz, before ? before.startHz / 1000 : minK);
  let stopK = snap(cfg.stopHz, before ? before.stopHz / 1000 : maxK);
  if (stopK < startK) [startK, stopK] = [stopK, startK];
  let stepK = before ? before.stepHz / 1000 : STEPS_KHZ[0];
  if (Number.isFinite(cfg.pointCount) && cfg.pointCount > 1) stepK = nearest(STEPS_KHZ, (stopK - startK) / (cfg.pointCount - 1));
  else if (Number.isFinite(cfg.stepHz) && cfg.stepHz > 0) stepK = nearest(STEPS_KHZ, cfg.stepHz / 1000);
  if (stopK - startK < stepK) {
    // a span narrower than one step is widened to one
    stopK = Math.min(maxK, startK + stepK);
    startK = Math.max(minK, stopK - stepK);
  }
  const pointCount = Math.floor((stopK - startK) / stepK) + 1;
  return { startHz: startK * 1000, stopHz: (startK + (pointCount - 1) * stepK) * 1000, stepHz: stepK * 1000, pointCount };
}

export class Scanner {
  /** @param {import('./channel.js').Channel} channel */
  constructor(channel) {
    this.channel = channel;
    this.running = false;
    this.done = null;
    this.before = null;
  }

  /**
   * Sweeps over and over until stop().
   * @param {{ startHz: number, stepHz: number, pointCount: number }} plan
   * @param {(sweep: { level: number[], a: number[], b: number[], carried: number, ms: number }) => void} onSweep  levels in dBm
   * @param {(err: Error) => void} onLost  the channel stopped answering
   */
  start(plan, onSweep, onLost) {
    if (this.running) return;
    const ch = this.channel;
    if (ch.busy) throw new Error(`channel ID ${ch.id} is busy`);
    ch.busy = 'scan';
    ch.onChange();
    this.before = ch.tuning();
    this.running = true;
    this.done = this.#run(plan, onSweep, onLost).finally(async () => {
      try { await ch.restore(this.before); } catch {}
      ch.busy = null;
      ch.onChange();
    });
  }

  async #run(plan, onSweep, onLost) {
    const ch = this.channel;
    const n = plan.pointCount;
    const level = new Array(n).fill(null), a = new Array(n).fill(null), b = new Array(n).fill(null);
    let misses = 0;
    while (this.running) {
      const began = Date.now();
      let carried = 0;
      for (let i = 0; i < n && this.running; i++) {
        const mhz = (plan.startHz + i * plan.stepHz) / 1e6;
        let got = null;
        for (let t = 0; t < POINT_TRIES && !got && this.running; t++) got = await ch.levelAt(mhz, i === 0 ? FIRST_POINT_MS : POINT_MS);
        if (!this.running) return;
        if (got) {
          misses = 0;
          level[i] = dbuvToDbm(got.level); a[i] = dbuvToDbm(got.a); b[i] = dbuvToDbm(got.b);
        } else {
          misses += 1;
          carried += 1;
          if (misses >= n || !ch.bus.connected) {
            this.running = false;
            onLost(new Error(`channel ID ${ch.id} stopped answering during the scan`));
            return;
          }
        }
      }
      if (!this.running) return;
      // nothing is shown until every point has been read once
      if (level.every((v) => v !== null)) onSweep({ level: [...level], a: [...a], b: [...b], carried, ms: Date.now() - began });
    }
  }

  async stop() {
    this.running = false;
    await this.done?.catch(() => {});
    this.done = null;
  }
}
