// One receiver channel: what it has said about itself, and everything that can be asked of it.
//
// A channel is known by its ID on the cable. It is read once in full when it is first reached, its levels
// are read over and over, and its settings are read again now and then. Every change to what is known is
// told to `onChange`.

import {
  cmd, twoReadings, hasAntennaChoice, hasEncryption, hasEq, ANTENNA,
  parseModel, parseFlags, parseName, parsePreset, parseFrequency, parsePresetReply, parseSquelch, parseEq,
  parseGroups, parseBandStart, parseBandSteps, parseLevels,
  MIN_MHZ, MAX_MHZ, STEP_KHZ, MAX_GROUP, MAX_EQ, DEFAULT_SQUELCH_MAX, NAME_LENGTH,
} from './wire.js';

const FREQUENCY_MS = 150;
const PRESET_MS = 350;
const PRESET_PAUSE_MS = 100;
const EQ_PAUSE_MS = 200;
/** Level readings missed in a row before a channel counts as gone. */
const MISSES_OFFLINE = 3;
const ACT_CHECK_MS = 3000;
const ACT_LIMIT_MS = 15000;
const LOCATE_STEP_MS = 500;
const LOCATE_MS = 5000;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class Channel {
  /**
   * @param {object} o
   * @param {import('./bus.js').Bus} o.bus
   * @param {number} o.id  1 to 64
   * @param {string} [o.series]  the series to take it for until it has said what it is
   * @param {() => void} [o.onChange]
   * @param {{ actCheckMs?: number, actLimitMs?: number, locateStepMs?: number, locateMs?: number }} [o.timing]
   */
  constructor({ bus, id, series = null, onChange = () => {}, timing = {} }) {
    this.bus = bus;
    this.id = id;
    this.expected = series;
    this.onChange = onChange;
    this.timing = timing;
    this.series = series;
    this.cal = null;
    this.known = false; // read in full at least once
    this.online = false;
    this.misses = 0;
    this.busy = null; // 'act' | 'locate' | 'scan'
    this.s = {
      firmware: null, name: null, frequency: null, userFrequency: null, mute: null, encryption: null, locked: null,
      group: null, channel: null, groups: null, channelsInGroup: null, channelsByGroup: null,
      squelch: null, squelchMax: null, eq: null, eqMax: null, antenna: null, bandStart: null, bandEnd: null,
    };
    this.levels = null;
  }

  #set(patch) {
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || Object.is(this.s[k], v)) continue;
      this.s[k] = v;
      changed = true;
    }
    if (changed) this.onChange();
    return changed;
  }

  /** A read, tried again while nothing usable comes back. */
  async #ask(text, parse, tries = 1, options) {
    for (let i = 0; i < tries; i++) {
      const r = await this.bus.send(text, options);
      if (!r.ok) continue;
      const v = parse(r.text);
      if (v !== null && v !== undefined) return v;
    }
    return null;
  }

  // ---------------------------------------------------------------- reading

  /** Asks the channel what it is. False when nothing that can be used answers at this ID. */
  async identify() {
    const m = await this.#ask(cmd.model(this.id), parseModel);
    if (!m?.series) return false;
    this.series = m.series;
    this.cal = m.cal;
    return true;
  }

  /** Everything the channel holds. False when the channel does not answer as a receiver. */
  async readAll() {
    if (!(await this.identify())) return false;
    await this.readSettings(4);
    await this.readGroups();
    await this.readBand();
    this.known = true;
    this.#online(true);
    return true;
  }

  /** The settings that can change: status bits, preset, frequency, name, squelch and EQ. */
  async readSettings(tries = 1) {
    const id = this.id;
    const flags = await this.#ask(cmd.flags(id), (t) => parseFlags(t, this.series), tries);
    if (flags) this.#set(flags);
    const preset = await this.#ask(cmd.preset(id), (t) => parsePreset(t, this.series), tries);
    if (preset) this.#set(preset);
    const frequency = await this.#ask(cmd.frequency(id), parseFrequency, tries);
    if (frequency !== null) this.#set({ frequency });
    const name = await this.#ask(cmd.name(id), parseName);
    if (name !== null) this.#set({ name });
    await this.readSquelch();
    if (hasEq(this.series)) {
      const eq = await this.#ask(cmd.eq(id), parseEq);
      if (eq) this.#set({ eq: eq.value, eqMax: eq.max });
    }
  }

  async readSquelch() {
    const sq = await this.#ask(cmd.squelch(this.id), (t) => parseSquelch(t, this.series));
    if (sq) this.#set({ squelch: sq.level, squelchMax: sq.max });
    return sq;
  }

  /** How many groups there are and how many channels the group in use holds. */
  async readGroups() {
    const g = await this.#ask(cmd.groups(this.id), (t) => parseGroups(t, this.series));
    if (!g) return;
    if (g.channels) {
      this.#set({ groups: g.groups, channelsByGroup: g.channels, channelsInGroup: g.channels[(this.s.group ?? 1) - 1] ?? null });
    } else {
      this.#set({ groups: g.groups, channelsInGroup: g.channelsInUse });
    }
  }

  /** The band the channel can be tuned in. */
  async readBand() {
    for (let i = 0; i < 5 && !(this.s.bandStart && this.s.bandEnd); i++) {
      const start = await this.#ask(cmd.bandStart(this.id), parseBandStart);
      if (!start) continue;
      const steps = await this.#ask(cmd.bandWidth(this.id), parseBandSteps);
      if (!steps) continue;
      this.#set({ bandStart: start, bandEnd: start + (steps * STEP_KHZ) / 1000 });
    }
  }

  /** One level reading. A channel that misses three in a row is gone until it answers again. */
  async readLevels() {
    if (!this.cal) return this.#missed();
    const r = await this.bus.send(cmd.levels(this.id));
    const levels = r.ok ? parseLevels(r.text, this.series, this.cal) : null;
    if (!levels) return this.#missed();
    this.levels = levels;
    this.misses = 0;
    this.#online(true);
    return true;
  }

  #missed() {
    this.misses += 1;
    if (this.misses >= MISSES_OFFLINE) this.#online(false);
    return false;
  }

  #online(on) {
    if (on) this.misses = 0;
    if (this.online === on) return;
    this.online = on;
    this.levels = null;
    this.onChange();
  }

  // ---------------------------------------------------------------- writing

  /** The band, or the widest range a frequency can be sent in when the band is not known. */
  get range() {
    return { min: Math.max(MIN_MHZ, this.s.bandStart ?? MIN_MHZ), max: Math.min(MAX_MHZ, this.s.bandEnd ?? MAX_MHZ) };
  }

  /** The frequency a request comes to: on the 25 kHz grid, inside the band. */
  snap(mhz) {
    const { min, max } = this.range;
    return clamp(Math.round((mhz * 1000) / STEP_KHZ) * STEP_KHZ / 1000, min, max);
  }

  /** Tunes to a frequency of the user's own. The answer carries a level reading taken there. */
  async tune(mhz, timeoutMs = FREQUENCY_MS) {
    const f = this.snap(mhz);
    const r = await this.bus.send(cmd.setFrequency(this.id, f), { timeoutMs });
    if (!r.ok) return null;
    const levels = this.cal ? parseLevels(r.text, this.series, this.cal) : null;
    if (levels) this.levels = levels;
    this.#set({ frequency: f, userFrequency: true });
    return levels;
  }

  async setFrequency(mhz) {
    if ((await this.tune(mhz)) === null) throw new Error(`channel ${this.id} did not take the frequency`);
    // what the receiver settled on
    const flags = await this.#ask(cmd.flags(this.id), (t) => parseFlags(t, this.series));
    if (flags) this.#set(flags);
    const frequency = await this.#ask(cmd.frequency(this.id), parseFrequency);
    if (frequency !== null) this.#set({ frequency });
  }

  /** Chooses a preset frequency by group and channel. The answer is the frequency it stands for. */
  async setPreset(group, channel) {
    const g = clamp(Math.round(group), 1, Math.min(MAX_GROUP, this.s.groups || MAX_GROUP));
    const sameGroup = g === this.s.group;
    const most = this.s.channelsByGroup?.[g - 1] ?? (sameGroup ? this.s.channelsInGroup : null);
    const c = clamp(Math.round(channel), 1, most ?? 60);
    const r = await this.bus.send(cmd.setPreset(this.id, this.series, g, c), { timeoutMs: PRESET_MS, delayAfterMs: PRESET_PAUSE_MS });
    if (!r.ok) throw new Error(`channel ${this.id} did not take group ${g}, channel ${c}`);
    this.#set({ group: g, channel: c, userFrequency: false, frequency: parsePresetReply(r.text) || undefined });
    if (!sameGroup) await this.readGroups();
  }

  /** A change of group starts at its first channel. */
  setGroup(group) { return this.setPreset(group, 1); }
  setChannel(channel) { return this.setPreset(this.s.group ?? 1, channel); }

  async #writeSquelch(level) {
    const max = this.s.squelchMax || DEFAULT_SQUELCH_MAX;
    const r = await this.bus.send(cmd.setSquelch(this.id, this.series, clamp(Math.round(level), 0, max), max));
    return r.ok;
  }

  async setSquelch(level) {
    const max = this.s.squelchMax || DEFAULT_SQUELCH_MAX;
    const v = clamp(Math.round(level), 0, max);
    if (!(await this.#writeSquelch(v))) throw new Error(`channel ${this.id} did not take the squelch level`);
    this.#set({ squelch: v });
  }

  async setMute(on) {
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) ok = (await this.bus.send(cmd.setMute(this.id, !!on))).ok;
    // the receiver says whether it is muted
    const flags = await this.#ask(cmd.flags(this.id), (t) => parseFlags(t, this.series), 4);
    if (flags) this.#set(flags);
    if (!ok) throw new Error(`channel ${this.id} did not take the mute`);
  }

  /** Six characters, stored so that the name is kept through a power cycle. */
  async setName(name) {
    const text = String(name ?? '').slice(0, NAME_LENGTH);
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) ok = (await this.bus.send(cmd.setName(this.id, text))).ok;
    if (!ok) throw new Error(`channel ${this.id} did not take the name`);
    this.#set({ name: text.trim() });
    await this.bus.send(cmd.store(this.id));
  }

  async setEq(value) {
    if (!hasEq(this.series)) throw new Error('this receiver has no EQ setting');
    const v = clamp(Math.round(value), 0, Math.min(MAX_EQ, this.s.eqMax ?? MAX_EQ));
    const r = await this.bus.send(cmd.setEq(this.id, v), { delayAfterMs: EQ_PAUSE_MS });
    const eq = await this.#ask(cmd.eq(this.id), parseEq);
    if (eq) this.#set({ eq: eq.value, eqMax: eq.max });
    if (!r.ok) throw new Error(`channel ${this.id} did not take the EQ setting`);
  }

  /** The receiver is never asked which antenna it uses: what is shown is what was last set here. */
  async setAntenna(choice) {
    if (!hasAntennaChoice(this.series)) throw new Error('this receiver has no antenna setting');
    if (!(choice in ANTENNA)) throw new Error(`unknown antenna setting ${choice}`);
    const r = await this.bus.send(cmd.setAntenna(this.id, choice));
    if (!r.ok) throw new Error(`channel ${this.id} did not take the antenna setting`);
    this.#set({ antenna: choice });
  }

  async setEncryption(on) {
    if (!hasEncryption(this.series)) throw new Error('this receiver has no encryption');
    const r = await this.bus.send(cmd.setEncryption(this.id, !!on));
    if (!r.ok) throw new Error(`channel ${this.id} did not take the encryption setting`);
    this.#set({ encryption: !!on });
  }

  // ---------------------------------------------------------------- things that take a while

  #begin(what) {
    if (this.busy) return false;
    if (!this.bus.hold(this)) return false;
    this.busy = what;
    this.onChange();
    return true;
  }

  #end() {
    this.busy = null;
    this.bus.release(this);
    this.onChange();
  }

  /**
   * ACT: the receiver sends its frequency to the transmitter held at its ACT window. It is over when the
   * channel reads its levels again, or after fifteen seconds. Nothing else is read on the port meanwhile.
   */
  async act() {
    if (!this.#begin('act')) return false;
    try {
      await this.bus.send(cmd.act(this.id), { timeoutMs: 0 });
      const step = this.timing.actCheckMs ?? ACT_CHECK_MS;
      const limit = this.timing.actLimitMs ?? ACT_LIMIT_MS;
      for (let waited = step; waited <= limit; waited += step) {
        await delay(step);
        if (await this.readLevels()) break;
      }
      // an encrypted channel on a frequency of the user's own is tuned to it again
      if (this.s.encryption && this.s.userFrequency && this.s.frequency) await this.tune(this.s.frequency);
      return true;
    } finally {
      this.#end();
    }
  }

  /** Makes the squelch bar on the receiver's own display flash for five seconds, to show which channel this is. */
  async locate() {
    if (!this.#begin('locate')) return false;
    try {
      if (this.s.squelch === null) await this.readSquelch();
      const before = this.s.squelch ?? 0;
      const step = this.timing.locateStepMs ?? LOCATE_STEP_MS;
      const until = Date.now() + (this.timing.locateMs ?? LOCATE_MS);
      for (let high = true; Date.now() < until; high = !high) {
        await this.#writeSquelch(high ? DEFAULT_SQUELCH_MAX : 0);
        await delay(step);
      }
      await this.#writeSquelch(before);
      return true;
    } finally {
      this.#end();
    }
  }

  // ---------------------------------------------------------------- scanning

  /** What the channel is tuned to, so that it can be put back after a scan. */
  tuning() {
    return this.s.userFrequency ? { frequency: this.s.frequency } : { group: this.s.group, channel: this.s.channel };
  }

  async restore(t) {
    if (!t) return;
    if (t.frequency) await this.tune(t.frequency);
    else if (t.group > 0 && t.channel > 0) await this.setPreset(t.group, t.channel);
  }

  /** The RF level at one frequency, in dBµV: the stronger antenna, and each antenna where there are two readings. */
  async levelAt(mhz, timeoutMs) {
    const levels = await this.tune(mhz, timeoutMs);
    if (!levels) return null;
    return { level: Math.max(levels.rfA, levels.rfB), a: levels.rfA, b: levels.rfB };
  }

  get twoReadings() { return twoReadings(this.series); }
}
