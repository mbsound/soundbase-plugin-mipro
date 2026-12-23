// A receiver as SoundBase sees it: one or more channels on one port, read and reported.
//
//   open()         reaches every channel, reads it in full and starts the reading
//   set(command)   a change from SoundBase
//   properties()   what can be changed, per channel
//   close()
//
// Levels are read channel by channel, each again a moment after its last answer. A channel that stops
// answering is shown as off and looked for every few seconds; when it comes back it is read in full again.
// Settings are read again every so often, so a change made by an ACT sync or by a second controller shows up.

import { Channel } from './channel.js';
import {
  idText, twoReadings, hasAntennaChoice, hasEncryption, hasEq, dbuvToDbm, squelchDbuv, SERIES_NAME,
  MIN_MHZ, MAX_MHZ, MAX_GROUP, MAX_EQ, DEFAULT_SQUELCH_MAX, NAME_LENGTH,
} from './wire.js';
import { key } from './models.js';

const OFFLINE_RETRY_MS = 3000;
const HELD_RETRY_MS = 1000;
const BATTERY_BARS = 5;

const two = (n) => String(n).padStart(2, '0');
const half = (v) => Math.round(v * 2) / 2;

// ---------------------------------------------------------------- how settings are offered

const DEFAULT_CHANNELS = 16;
/** The presets the receivers show as EQ-00 to EQ-09. */
const EQ_PRESETS = 10;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const choices = (options, label) => ({ type: 'enum', options, labels: Object.fromEntries(options.map((o) => [String(o), label(o)])) });

const groupChoices = (n) => choices(range(1, n), (g) => `Group ${g}`);
const channelChoices = (n) => choices(range(1, n), (c) => `Channel ${c}`);

/** A squelch level with the signal it opens at. Each step up makes the receiver less sensitive. */
export function squelchLabel(level, max) {
  const at = `${level} \u2013 ${Number(squelchDbuv(level).toFixed(1))} dB\u00b5V`;
  if (level === 0) return `${at} (most sensitive)`;
  return level === max ? `${at} (least sensitive)` : at;
}
const squelchChoices = (max) => choices(range(0, max), (l) => squelchLabel(l, max));

/** An EQ preset as the receiver's own display names it. The last of the ten is the one written from a computer. */
export function eqLabel(n) {
  const name = `EQ-${String(n).padStart(2, '0')}`;
  if (n === EQ_PRESETS - 1) return `${name} (custom, from PC software)`;
  return n < EQ_PRESETS ? `${name} (factory preset)` : name;
}
const eqChoices = (max) => choices(range(0, max), eqLabel);

export class Receiver {
  /**
   * @param {object} o
   * @param {import('./bus.js').Bus} o.bus
   * @param {object} o.model  from driver/models.js
   * @param {number[]} o.ids  the ID of each channel, in channel order
   * @param {(key: string, value: unknown) => void} o.report
   * @param {{ meterMs?: number, refreshMs?: number, offlineRetryMs?: number, heldRetryMs?: number }} [o.timing]
   */
  constructor({ bus, model, ids, report, timing = {} }) {
    this.bus = bus;
    this.model = model;
    this.ids = ids;
    this.report = report;
    this.meterMs = timing.meterMs ?? 100;
    this.refreshMs = timing.refreshMs ?? 5000;
    this.offlineRetryMs = timing.offlineRetryMs ?? OFFLINE_RETRY_MS;
    this.heldRetryMs = timing.heldRetryMs ?? HELD_RETRY_MS;
    this.running = false;
    this.timers = new Map(); // timer -> what ends its wait
    this.refreshTimer = null;
    this.refreshing = false;
    this.channels = ids.map((id, i) => new Channel({
      bus, id, series: model.series, timing: timing.channel, onChange: () => this.#publish(i),
    }));
  }

  get channelCount() { return this.channels.length; }

  /** Reaches the channels. At least one has to answer for the receiver to count as there. */
  async open() {
    let reached = 0;
    for (const ch of this.channels) if (await ch.readAll()) reached += 1;
    if (!reached) {
      throw new Error(`no receiver channel answers at ID ${this.ids.map(idText).join(', ')} on ${this.bus.key}. Check the ID set on the receiver and the cable.`);
    }
    this.running = true;
    this.channels.forEach((_, i) => { this.#publish(i); this.#publishLevels(i); });
    this.channels.forEach((_, i) => this.#levelLoop(i));
    this.refreshTimer = setInterval(() => this.refresh().catch(() => {}), this.refreshMs);
    this.refreshTimer.unref?.();
  }

  /** What there is to say about the channels as they were found. */
  warnings() {
    const out = [];
    this.channels.forEach((ch, i) => {
      if (!ch.known) {
        out.push({ id: `channel-${i + 1}-missing`, severity: 'warning', message: `Channel ${i + 1} (ID ${idText(ch.id)}) does not answer.` });
      } else if (ch.series !== this.model.series) {
        out.push({ id: `channel-${i + 1}-series`, severity: 'warning', message: `ID ${idText(ch.id)} is an ${SERIES_NAME[ch.series]} channel; it was added as ${this.model.name}.` });
      }
    });
    return out;
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.timers.delete(t); resolve(); }, ms);
      t.unref?.();
      this.timers.set(t, resolve);
    });
  }

  async #levelLoop(i) {
    const ch = this.channels[i];
    while (this.running) {
      // while a channel on the port is in an ACT sync or being located, and while this one scans, levels wait
      if (this.bus.holder || ch.busy) { await this.#sleep(this.heldRetryMs); continue; }
      if (!this.bus.connected) return;
      if (ch.online) {
        await ch.readLevels();
        if (!this.running) return;
        this.#publishLevels(i);
        await this.#sleep(ch.online ? this.meterMs : this.offlineRetryMs);
        continue;
      }
      // a channel that is not there: asked what it is; when it answers it is taken under remote control and read
      if (await ch.identify()) {
        await this.bus.remoteControl(true);
        await ch.readAll();
        if (!this.running) return;
        this.#publish(i);
        this.#publishLevels(i);
      } else {
        await this.#sleep(this.offlineRetryMs);
      }
    }
  }

  /** Reads every channel's settings again. */
  async refresh() {
    if (this.refreshing || !this.running) return;
    this.refreshing = true;
    try {
      for (const ch of this.channels) {
        if (!this.running || this.bus.holder || ch.busy || !ch.online) continue;
        await ch.readSettings();
      }
    } finally {
      this.refreshing = false;
    }
  }

  // ---------------------------------------------------------------- reporting

  /** Says everything again, for a listener that joined late. */
  republish() {
    this.channels.forEach((_, i) => { this.#publish(i); this.#publishLevels(i); });
  }

  #publish(i) {
    const ch = this.channels[i];
    const s = ch.s;
    const n = i + 1;
    const put = (k, v) => { if (v !== null && v !== undefined) this.report(k, { channels: { [n]: v } }); };
    put('channelName', s.name);
    put('frequency', s.frequency);
    put('mute', s.mute);
    put(key('status'), ch.online ? 'online' : 'offline');
    put(key('act'), ch.busy === 'act');
    put(key('locate'), ch.busy === 'locate');
    put(key('timelineOnly'), false);
    put(key('id'), idText(ch.id));
    put(key('series'), ch.series ? SERIES_NAME[ch.series] : null);
    put(key('firmware'), s.firmware);
    if (s.userFrequency !== null) {
      put(key('preset'), s.userFrequency ? 'User' : (s.group && s.channel ? `G${two(s.group)} C${two(s.channel)}` : null));
    }
    put(key('group'), s.group);
    put(key('channel'), s.channel);
    put(key('squelch'), s.squelch);
    if (s.squelch !== null) put(key('squelchText'), `SQ ${s.squelch}`);
    if (s.bandStart && s.bandEnd) put(key('band'), `${s.bandStart.toFixed(3)} - ${s.bandEnd.toFixed(3)} MHz`);
    if (hasEq(ch.series)) put(key('eq'), s.eq);
    // the receivers do not say which antenna setting they hold: until one is set here, none is shown
    if (hasAntennaChoice(ch.series)) put(key('antenna'), s.antenna ?? 'unset');
    if (hasEncryption(ch.series)) { put(key('encryption'), s.encryption); put(key('locked'), s.locked); }
  }

  #publishLevels(i) {
    const ch = this.channels[i];
    const n = i + 1;
    const l = ch.online ? ch.levels : null;
    const put = (k, v) => this.report(k, { channels: { [n]: v } });
    const rfA = l ? half(Math.max(0, l.rfA)) : 0;
    const rfB = l ? half(Math.max(0, l.rfB)) : 0;
    put(key('rfA'), rfA);
    put(key('rfB'), rfB);
    put(key('antennaA'), l?.antenna === 'a' ? 1 : 0);
    put(key('antennaB'), l?.antenna === 'b' ? 1 : 0);
    put(key('antennaText'), l?.antenna ? `Ant ${l.antenna.toUpperCase()}` : '');
    put(key('af'), l ? l.af : 0);
    // five bars, as the receivers show it: a reading outside them is drawn as an empty battery
    const bars = l && l.battery >= 0 && l.battery <= BATTERY_BARS ? l.battery : 0;
    this.report('battery', { channels: { [n]: { bars, barCount: BATTERY_BARS } } });
    if (l) {
      const reading = { rf1: half(dbuvToDbm(l.rfA)) };
      if (twoReadings(ch.series)) reading.rf2 = half(dbuvToDbm(l.rfB));
      this.report('meters', { timestamp: Date.now(), channels: { [n]: reading } });
    }
  }

  // ---------------------------------------------------------------- settings

  properties() {
    const series = this.model.series;
    const ro = (id, label, group) => ({
      id, label, group, scope: 'channel', access: 'readOnly', stateBinding: { key: key(id) }, value: { type: 'string' },
    });
    const rw = (id, label, group, binding, value, more = {}) => ({
      id, label, group, scope: 'channel', access: 'readWrite', stateBinding: { key: binding }, value, ...more,
    });
    const list = [
      rw('channelName', 'Name', 'channel', 'channelName', { type: 'string', maxLength: NAME_LENGTH }),
      rw('mute', 'Mute', 'channel', 'mute', { type: 'boolean', labels: { true: 'Muted', false: 'Live' } }),
      rw('identify', 'Identify', 'channel', key('locate'), { type: 'boolean' }, { role: 'identify' }),
      rw('frequency', 'Frequency', 'tuning', 'frequency', { type: 'number', min: MIN_MHZ, max: MAX_MHZ, step: 0.025, unit: 'MHz' }),
      rw('group', 'Group', 'preset', key('group'), groupChoices(MAX_GROUP)),
      rw('channel', 'Channel', 'preset', key('channel'), channelChoices(DEFAULT_CHANNELS)),
      rw('squelch', 'Squelch', 'rf', key('squelch'), squelchChoices(DEFAULT_SQUELCH_MAX)),
    ];
    if (hasAntennaChoice(series)) {
      list.push(rw('antenna', 'Antenna', 'rf', key('antenna'), {
        type: 'enum', options: ['unset', 'diversity', 'a', 'b'],
        labels: { unset: 'Not set here', diversity: 'Automatic switching', a: 'Antenna A only', b: 'Antenna B only' },
      }));
    }
    if (hasEncryption(series)) list.push(rw('encryption', 'Encryption', 'rf', key('encryption'), { type: 'boolean', labels: { true: 'On', false: 'Off' } }));
    if (hasEq(series)) list.push(rw('eq', 'EQ preset', 'audio', key('eq'), eqChoices(EQ_PRESETS - 1)));
    list.push(rw('act', 'ACT Sync', 'sync', key('act'), { type: 'boolean', labels: { true: 'Syncing', false: 'Start' } }));
    list.push(ro('id', 'ID', 'about'), ro('series', 'Series', 'about'), ro('firmware', 'Firmware', 'about'), ro('band', 'Band', 'about'));
    // the receiver as a whole has nothing to set: every setting belongs to a channel
    list.push(
      { id: 'receiver', label: 'Receiver', group: 'connection', scope: 'device', access: 'readOnly', stateBinding: { key: 'deviceName' }, value: { type: 'string' } },
      { id: 'port', label: 'Serial port and channel IDs', group: 'connection', scope: 'device', access: 'readOnly', stateBinding: { key: key('port') }, value: { type: 'string' } },
    );

    // a channel whose own limits are known gets them
    this.channels.forEach((ch, i) => {
      const s = ch.s;
      const own = (id, value) => {
        const base = list.find((p) => p.id === id && p.channelIndex === undefined);
        if (base) list.push({ ...base, channelIndex: i + 1, value });
      };
      if (s.bandStart && s.bandEnd) own('frequency', { type: 'number', ...ch.range, step: 0.025, unit: 'MHz' });
      if (s.groups) own('group', groupChoices(Math.min(MAX_GROUP, s.groups)));
      const most = s.channelsByGroup?.length ? Math.max(...s.channelsByGroup) : s.channelsInGroup;
      if (most) own('channel', channelChoices(most));
      if (s.squelchMax) own('squelch', squelchChoices(s.squelchMax));
      if (hasEq(ch.series) && s.eqMax) own('eq', eqChoices(Math.min(MAX_EQ, s.eqMax)));
    });
    return list;
  }

  propertyGroups() {
    const groups = [
      { id: 'channel', label: 'Channel' },
      { id: 'tuning', label: 'Frequency' },
      { id: 'preset', label: 'Preset Frequency' },
      { id: 'rf', label: 'RF' },
    ];
    if (hasEq(this.model.series)) groups.push({ id: 'audio', label: 'Audio' });
    groups.push({ id: 'sync', label: 'Transmitter' }, { id: 'about', label: 'About', collapsed: true }, { id: 'connection', label: 'Connection' });
    return groups;
  }

  /** A change from SoundBase. What the receiver settles on is reported as state. */
  async set({ propertyId, channelIndex, value }) {
    const ch = this.channels[(channelIndex ?? 1) - 1];
    const bad = (message) => Object.assign(new Error(message), { status: 400 });
    if (!ch) throw bad(`no channel ${channelIndex}`);
    if (!ch.online) throw new Error(`channel ${channelIndex ?? 1} (ID ${idText(ch.id)}) does not answer`);
    if (ch.busy && propertyId !== 'act' && propertyId !== 'identify') {
      throw new Error(`channel ${channelIndex ?? 1} is busy (${ch.busy === 'scan' ? 'scanning' : ch.busy === 'act' ? 'ACT sync' : 'being identified'})`);
    }
    const number = () => {
      const v = Number(value);
      if (value === '' || value === null || !Number.isFinite(v)) throw bad(`${propertyId} takes a number`);
      return v;
    };
    switch (propertyId) {
      case 'channelName': return ch.setName(String(value ?? ''));
      case 'mute': return ch.setMute(value === true);
      case 'frequency': return ch.setFrequency(number());
      case 'group': return ch.setGroup(number());
      case 'channel': return ch.setChannel(number());
      case 'squelch': return ch.setSquelch(number());
      case 'eq': return ch.setEq(number());
      case 'antenna': return value === 'unset' ? undefined : ch.setAntenna(String(value));
      case 'encryption': return ch.setEncryption(value === true);
      case 'act':
        // started and left to run: it takes up to fifteen seconds, and its progress is reported as state
        if (value === true) ch.act().catch(() => {});
        return undefined;
      case 'identify':
        if (value === true) ch.locate().catch(() => {});
        return undefined;
      default: throw bad(`unknown property ${propertyId}`);
    }
  }

  async close() {
    this.running = false;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    for (const [t, done] of this.timers) { clearTimeout(t); done(); }
    this.timers.clear();
  }
}
