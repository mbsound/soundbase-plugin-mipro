// A stand-in for a serial port with receiver channels on it, for tests and for the simulated receivers.
//
//   const port = new FakePort([{ id: 1, series: 'act8' }, ...])
//   port.write(buffer)        what the plugin writes
//   port.on('data', ...)      what the channels answer
//   port.channel(id)          a channel's state, to read or change from a test
//   port.sent                 every command received, in order

import { EventEmitter } from 'node:events';
import { SERIES, twoReadings, hasEncryption, hasEq } from '../wire.js';

const hex = (n, width = 2) => Math.max(0, Math.round(n)).toString(16).toUpperCase().padStart(width, '0');
const steps = (mhz) => Math.round((mhz * 1000) / 25);

const MODEL_TEXT = { [SERIES.ACT8]: '848', [SERIES.ACT7]: '747', [SERIES.ACT6]: 'A64', [SERIES.ACT5]: '545' };

/** The preset frequency of a group and channel: an even spread through the band. */
const presetMhz = (c, group, channel) => c.bandStart + ((group - 1) * 0.4 + (channel - 1) * 1.125) % (c.bandSteps * 0.025);

export function fakeChannel(o = {}) {
  const series = o.series ?? SERIES.ACT8;
  const c = {
    id: 1, series, present: true,
    cal: { aLow: 0x20, bLow: 0x24, aHigh: 0xa0, bHigh: 0xa8 },
    firmware: '112', name: 'MIC 1', mute: false, userFrequency: false, locked: false, encryption: false,
    group: 1, channel: 1, groups: series === SERIES.ACT5 ? 8 : 12, channelsPerGroup: series === SERIES.ACT5 ? 8 : 16,
    bandStart: 620, bandSteps: 960, squelchMax: 5, squelch: 2, squelchAd: 0x40, eqMax: 9, eq: 0, antenna: 0,
    remote: false, stored: 0, acts: 0,
    // readings as the channel reports them
    af: twoReadings(series) ? 0x80 : 4, rfA: 0x70, rfB: 0x60, phase: 0x12, battery: twoReadings(series) ? 0x16 : 4,
    /** the RF reading at a frequency, for a scan: a carrier every 8 MHz over a low floor */
    spectrum: (mhz) => { const d = Math.round(mhz * 1000) % 8000; return 0x28 + (Math.min(d, 8000 - d) < 150 ? 0x50 : 0); },
    ...o,
  };
  c.frequency ??= presetMhz(c, c.group, c.channel);
  return c;
}

export class FakePort extends EventEmitter {
  /**
   * @param {object[]} channels  see fakeChannel
   * @param {{ replyMs?: number, remoteAnswers?: boolean }} [o]
   */
  constructor(channels = [], { replyMs = 0, remoteAnswers = true } = {}) {
    super();
    this.channels = new Map(channels.map((c) => [c.id, fakeChannel(c)]));
    this.replyMs = replyMs;
    this.remoteAnswers = remoteAnswers;
    this.destroyed = false;
    this.sent = [];
    this.buffer = '';
    this.setMaxListeners(0);
  }

  channel(id) { return this.channels.get(id); }

  write(data) {
    if (this.destroyed) return false;
    this.buffer += data.toString('latin1');
    let at;
    while ((at = this.buffer.indexOf('\r')) >= 0) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      this.sent.push(line);
      const reply = this.#answer(line);
      if (reply !== null) this.#say(reply);
    }
    return true;
  }

  #say(text) {
    const send = () => { if (!this.destroyed) this.emit('data', Buffer.from(`${text}\r`, 'latin1')); };
    if (this.replyMs > 0) setTimeout(send, this.replyMs);
    else setImmediate(send);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }

  #levels(c) {
    const second = twoReadings(c.series) ? c.rfB : c.phase;
    return `${hex(c.af)}${hex(c.rfA)}${hex(second)}${hex(c.battery)}`;
  }

  #answer(line) {
    const m = /^([%#])(\d\d)([A-Z])(.*)$/.exec(line);
    if (!m) return null;
    const [, kind, idText, letter, args] = m;
    if (idText === '00') {
      if (kind === '#' && letter === 'A') {
        for (const c of this.channels.values()) if (c.present) c.remote = args === '1';
        const any = [...this.channels.values()].find((c) => c.present);
        return this.remoteAnswers && any ? `$${String(any.id).padStart(2, '0')}A` : null;
      }
      return null;
    }
    const c = this.channels.get(Number(idText));
    if (!c?.present) return null;
    const head = `$${idText}`;
    const five = c.series === SERIES.ACT5;
    const wireSquelch = () => (twoReadings(c.series) ? c.squelchMax - c.squelch : c.squelch);

    if (kind === '%') {
      switch (letter) {
        case 'A': return `${head}${MODEL_TEXT[c.series]}${hex(c.cal.aLow)}${hex(c.cal.bLow)}${hex(c.cal.aHigh)}${hex(c.cal.bHigh)}`;
        case 'B': {
          let bits = 0x40;
          if (c.userFrequency) bits |= 0x01;
          if (c.mute) bits |= 0x02;
          if (c.locked) bits |= 0x08;
          if (!(hasEncryption(c.series) && c.encryption)) bits |= 0x20;
          return `${head}${c.firmware}${String.fromCharCode(bits)}`;
        }
        case 'C': return `${head}${c.name.slice(0, 6).padEnd(6, ' ')}`;
        case 'D': return five
          ? `${head}${c.group.toString(16).toUpperCase()}${c.channel === 16 ? '@' : String.fromCharCode(0x30 + c.channel)}`
          : `${head}${hex(c.group)}${hex(c.channel)}`;
        case 'E': return `${head}${hex(steps(c.frequency), 4)}`;
        case 'F': return `${head}${hex(c.squelchMax)}${hex(wireSquelch())}${hex(c.squelchAd)}`;
        case 'G': return hasEq(c.series) ? `${head}${hex(c.eqMax)}${hex(c.eq)}` : null;
        case 'H': return five
          ? `${head}${c.groups.toString(16).toUpperCase()}${(c.channelsPerGroup % 16).toString(16).toUpperCase().repeat(c.groups)}`
          : `${head}${hex(c.groups)}${hex(c.channelsPerGroup)}`;
        case 'I': return `${head}${hex(steps(c.bandStart), 4)}`;
        case 'J': return `${head}${hex(c.bandSteps, 4)}`;
        case 'N': return `${head}${this.#levels(c)}`;
        case 'O': c.acts += 1; return `${head}O`;
        default: return null;
      }
    }
    switch (letter) {
      case 'B': c.mute = args === '1'; return `${head}B`;
      case 'C': c.name = args.slice(0, 6).trimEnd(); return `${head}C`;
      case 'D': {
        if (five) {
          const g = /^(\d+)([0-9A-F])$/.exec(args);
          if (!g) return null;
          c.group = Number(g[1]);
          c.channel = Number.parseInt(g[2], 16) || 16;
        } else {
          c.group = Number.parseInt(args.slice(0, 2), 16);
          c.channel = Number.parseInt(args.slice(2, 4), 16);
        }
        c.userFrequency = false;
        c.frequency = presetMhz(c, c.group, c.channel);
        return `${head}${hex(steps(c.frequency), 4)}`;
      }
      case 'E': {
        c.frequency = (Number.parseInt(args, 16) * 25) / 1000;
        c.userFrequency = true;
        const rf = c.spectrum(c.frequency);
        const second = twoReadings(c.series) ? rf : c.phase;
        return `${head}${hex(c.af)}${hex(rf)}${hex(second)}${hex(c.battery)}`;
      }
      case 'F': {
        const v = Number(args);
        c.squelch = twoReadings(c.series) ? c.squelchMax - v : v;
        return `${head}F`;
      }
      case 'G': if (!hasEq(c.series)) return null; c.eq = Number(args); return `${head}G`;
      case 'N': c.stored += 1; return `${head}N`;
      case 'Q': if (!hasEncryption(c.series)) return null; c.encryption = args === '1'; return `${head}Q`;
      case 'R': c.antenna = Number(args); return `${head}R`;
      default: return null;
    }
  }
}
