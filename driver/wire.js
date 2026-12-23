// The receivers' serial language: what is sent, and what a reply means.
//
//   read    % + ID + letter + CR
//   write   # + ID + letter + arguments + CR
//   reply   $ + ID + data + CR
//
// An ID is the two-digit number set on a receiver channel, 01 to 64; 00 speaks to every channel at once.
// Everything here is plain text handling: nothing in this file touches a port.

export const CR = '\r';
export const BROADCAST = '00';
export const FIRST_ID = 1;
export const LAST_ID = 64;

/** The four kinds of receiver channel, named by series. */
export const SERIES = { ACT8: 'act8', ACT7: 'act7', ACT6: 'act6', ACT5: 'act5' };
export const SERIES_NAME = { act8: 'ACT-800 Series', act7: 'ACT-700 Series', act6: 'ACT-600 Series', act5: 'ACT-500 Series' };

/** Two RF readings, one per antenna (the others give one reading and say which antenna is in use). */
export const twoReadings = (series) => series === SERIES.ACT7 || series === SERIES.ACT5;
/** Antenna choice and encryption are on these. */
export const hasAntennaChoice = (series) => series === SERIES.ACT8 || series === SERIES.ACT6;
export const hasEncryption = hasAntennaChoice;
export const hasEq = (series) => series === SERIES.ACT8;

/** Antenna choice as it is sent. */
export const ANTENNA = { diversity: 0, b: 1, a: 2 };

export const MIN_MHZ = 470;
export const MAX_MHZ = 952;
export const STEP_KHZ = 25;
export const NAME_LENGTH = 6;
export const MAX_GROUP = 16;
export const MAX_EQ = 29;
export const DEFAULT_SQUELCH_MAX = 5;

export const idText = (id) => String(Math.trunc(id)).padStart(2, '0');

export const read = (id, letter) => `%${idText(id)}${letter}${CR}`;
export const write = (id, letter, args = '') => `#${idText(id)}${letter}${args}${CR}`;

/** A hexadecimal field of a reply, 0 when the reply is too short or the field is not a number. */
export function hex(text, start, end) {
  if (start < 0 || end > text.length) return 0;
  const part = text.slice(start, end);
  if (!/^[0-9a-fA-F]+$/.test(part)) return 0;
  return Number.parseInt(part, 16);
}

const two = (n) => String(n).padStart(2, '0');
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
const khzToMhz = (steps) => (steps * STEP_KHZ) / 1000;

// ---------------------------------------------------------------- requests

export const cmd = {
  remote: (on) => `#${BROADCAST}A${on ? '1' : '0'}${CR}`,
  model: (id) => read(id, 'A'),
  flags: (id) => read(id, 'B'),
  name: (id) => read(id, 'C'),
  preset: (id) => read(id, 'D'),
  frequency: (id) => read(id, 'E'),
  squelch: (id) => read(id, 'F'),
  eq: (id) => read(id, 'G'),
  groups: (id) => read(id, 'H'),
  bandStart: (id) => read(id, 'I'),
  bandWidth: (id) => read(id, 'J'),
  levels: (id) => read(id, 'N'),
  act: (id) => read(id, 'O'),

  setMute: (id, on) => write(id, 'B', on ? '1' : '0'),
  /** Six characters: a longer name is cut, a shorter one filled with spaces. */
  setName: (id, name) => write(id, 'C', String(name).slice(0, NAME_LENGTH).padEnd(NAME_LENGTH, ' ')),
  setPreset: (id, series, group, channel) => write(id, 'D', series === SERIES.ACT5
    ? `${group}${channel < 16 ? channel.toString(16).toUpperCase() : '0'}`
    : `${hex2(group)}${hex2(channel)}`),
  setFrequency: (id, mhz) => write(id, 'E', Math.trunc(Math.round(mhz * 1000) / STEP_KHZ).toString(16).toUpperCase()),
  /** `level` is what the user sees; two of the series count the other way on the wire. */
  setSquelch: (id, series, level, max) => write(id, 'F', two(twoReadings(series) ? max - level : level)),
  setEq: (id, value) => write(id, 'G', two(value)),
  store: (id) => write(id, 'N'),
  setEncryption: (id, on) => write(id, 'Q', on ? '1' : '0'),
  setAntenna: (id, choice) => write(id, 'R', String(ANTENNA[choice])),
};

// ---------------------------------------------------------------- replies
// A reply is given here from its `$` on, without the closing CR: the ID is characters 1 and 2, data starts at 3.

/** The series a channel belongs to and the two calibration points of each antenna's RF reading. */
export function parseModel(reply) {
  if (reply.length < 6) return null;
  const text = reply.slice(3, 6);
  let series = null;
  if (text[0] === '8') series = SERIES.ACT8;
  else if (text[0] === '7') series = SERIES.ACT7;
  else if (text[0] === 'A') series = text[1] === '6' ? SERIES.ACT6 : null;
  else if (text[0] === '5') series = SERIES.ACT5;
  const cal = { aLow: hex(reply, 6, 8), bLow: hex(reply, 8, 10), aHigh: hex(reply, 10, 12), bHigh: hex(reply, 12, 14) };
  // a channel that gives no calibration is not one that can be read
  if (!cal.aLow || !cal.aHigh || !cal.bLow || !cal.bHigh) return null;
  return { series, text, cal };
}

/** Firmware version and the status bits that travel with it. */
export function parseFlags(reply, series) {
  if (reply.length < 7) return null;
  const bits = reply.charCodeAt(6);
  const out = {
    firmware: `${reply.slice(3, 4)}.${reply.slice(4, 6)}`,
    userFrequency: (bits & 0x01) !== 0,
    mute: (bits & 0x02) !== 0,
  };
  if (hasEncryption(series)) {
    out.locked = (bits & 0x08) !== 0;
    out.encryption = (bits & 0x20) === 0;
  }
  return out;
}

export function parseName(reply) {
  if (reply.length < 9) return null;
  return reply.slice(3, 9).trim();
}

/** Group and channel of the preset frequency in use. Fields that cannot be read are left out. */
export function parsePreset(reply, series) {
  if (reply.length < 7) {
    if (series !== SERIES.ACT5) return null;
    const out = {};
    const g = Number.parseInt(reply.slice(3, 4), 16);
    if (Number.isNaN(g)) return null;
    if (g >= 1 && g <= 11) out.group = g;
    else if (g === 0) out.group = 1;
    const c = reply.slice(4, 5);
    if (c === '@') out.channel = 16;
    else if (c) {
      const n = c.codePointAt(0) - 0x30;
      if (n >= 1 && n <= 15) out.channel = n;
    }
    return out;
  }
  const group = hex(reply, 3, 5);
  const channel = hex(reply, 5, 7);
  if (group > 30 || channel > 60) return null;
  return { group, channel };
}

/** MHz, or null for a reading that is not a frequency these receivers work at. */
export function parseFrequency(reply) {
  const mhz = khzToMhz(hex(reply, 3, 7));
  return mhz >= 400 ? mhz : null;
}

/** The frequency a preset change answers with. */
export const parsePresetReply = (reply) => khzToMhz(hex(reply, 3, 7));

export function parseSquelch(reply, series) {
  const max = hex(reply, 3, 5);
  const raw = hex(reply, 5, 7);
  return { max, level: twoReadings(series) ? max - raw : raw, ad: hex(reply, 7, 9) };
}

export function parseEq(reply) {
  if (reply.length < 4) return null;
  return { max: hex(reply, 3, 5), value: hex(reply, 5, 7) };
}

/**
 * How many groups there are and how many channels a group holds. ACT-500 channels list every group at
 * once; the others give the count for the group in use only.
 */
export function parseGroups(reply, series) {
  if (series === SERIES.ACT5) {
    const groups = hex(reply, 3, 4);
    if (groups > 30) return { groups: 0, channels: [] };
    const channels = [];
    for (let i = 0; i < groups; i++) channels.push(hex(reply, i + 4, i + 5) || 16);
    return { groups, channels };
  }
  const groups = hex(reply, 3, 5);
  const inUse = hex(reply, 5, 7);
  return { groups: groups > 30 ? 0 : groups, channelsInUse: inUse > 0 && inUse < 99 ? inUse : null };
}

export const parseBandStart = (reply) => khzToMhz(hex(reply, 3, 7));
/** The band's width, as a count of 25 kHz steps above its start. */
export const parseBandSteps = (reply) => hex(reply, 3, 7);

const BATTERY_STEPS = [[0x13, 5], [0x18, 4], [0x1d, 3], [0x21, 2], [0x25, 1]];
const AUDIO_STEPS = [[0x9e, 6], [0x82, 5], [0x73, 4], [0x66, 3], [0x63, 2]];

const dbuv = (raw, low, high) => ((raw - low) / (high - low)) * 34 + 6;
const bars = (raw, low, high) => (high - low < 1 ? 0 : Math.floor((raw - low) / ((high - low) / 5)) + 1);

/**
 * The level reading: audio, RF and the transmitter's battery. A frequency change answers with the same thing.
 *
 *   af       0 to 6
 *   battery  0 to 5
 *   rfA/rfB  dBµV. The calibration's low point reads 6 dBµV and its high point 40.
 *   barsA/B  RF as the steps of a six-step bar
 *   antenna  'a' or 'b': the antenna in use, null when neither is said to be
 */
export function parseLevels(reply, series, cal) {
  if (reply.length < 4) return null;
  const afRaw = hex(reply, 3, 5);
  const rawA = hex(reply, 5, 7);
  const second = hex(reply, 7, 9);
  const batteryRaw = hex(reply, 9, 11);
  const out = { afRaw, batteryRaw };
  if (twoReadings(series)) {
    out.battery = BATTERY_STEPS.find(([below]) => batteryRaw < below)?.[1] ?? 0;
    out.af = AUDIO_STEPS.find(([from]) => afRaw >= from)?.[1] ?? 0;
    // the two antennas are read against one scale: the one that starts lower is raised to the other's start
    let a = rawA, b = second, low, high;
    if (cal.aLow > cal.bLow) { b += cal.aLow - cal.bLow; low = cal.aLow; high = cal.aHigh; }
    else { a += cal.bLow - cal.aLow; low = cal.bLow; high = cal.bHigh; }
    out.rfA = dbuv(a, low, high);
    out.rfB = dbuv(b, low, high);
    out.barsA = bars(a, low, high);
    out.barsB = bars(b, low, high);
    out.antenna = out.rfA > out.rfB ? 'a' : 'b';
  } else {
    out.battery = batteryRaw;
    out.af = afRaw;
    out.rfA = out.rfB = dbuv(rawA, cal.aLow, cal.aHigh);
    out.barsA = out.barsB = bars(rawA, cal.aLow, cal.aHigh);
    out.antenna = second === 0 ? 'b' : second === 0x12 ? 'a' : null;
  }
  return out;
}

/** dBµV across 50 ohms as dBm. */
export const dbuvToDbm = (v) => v - 107;
/** What a squelch level stands for, in dBµV. */
export const squelchDbuv = (level) => level * 6.8 + 6;
