// MIPRO ACT receivers on a serial cable as SoundBase monitored devices and spectrum analyzers.
//
//   discoverDevices                every USB serial adapter is searched for receiver channels; each channel
//                                  found is offered as one channel of its series
//   createMonitoringAdapter        open -> reach the channels, read them, report; levels are read over and
//                                  over, settings now and then. setProperty -> write, report what came of it.
//   createSpectrumAnalyzerAdapter  a channel steps through its band and reports the level at each step
//
// The wire lives in driver/. A port carries one command at a time and may hold many receivers, so every
// device on a port shares one connection to it (driver/bus.js), and the two adapters of one device share one
// set of channels (a session).

import { HttpError } from '@soundbase/plugin-shell';
import { acquireBus, releaseBus, busInUse } from './driver/bus.js';
import { listUsbSerialPorts } from './driver/serial.js';
import { findChannels } from './driver/discover.js';
import { Receiver } from './driver/receiver.js';
import { Scanner, planSweep, STEPS_KHZ } from './driver/scan.js';
import { MODELS, productId, modelByProduct, singleOf, key } from './driver/models.js';
import { cmd, parseModel, idText, SERIES_NAME, FIRST_ID, LAST_ID } from './driver/wire.js';

export { MODELS, productId };

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Number(v) : d);
const validId = (n) => Number.isInteger(n) && n >= FIRST_ID && n <= LAST_ID;

// ---------------------------------------------------------------- simulated receivers

// With "Simulated receivers" on, one simulated receiver per product runs inside the plugin. Their ids are sim:<model>.
let sims = null;
let simsStarting = null;

async function startSimulation() {
  if (sims) return sims;
  simsStarting ??= import('./driver/fake/simulate.js')
    .then((m) => { sims = m.startSimulators(); return sims; })
    .finally(() => { simsStarting = null; });
  return simsStarting;
}

function stopSimulation() {
  sims?.stop();
  sims = null;
}

const simulatedEntries = () => (sims?.list() ?? []).map((u) => ({
  id: `sim:${u.key}`,
  name: `${u.model.name} (simulated)`,
  product: productId(u.model),
  // shown at an address of its own; the plugin talks to the simulator itself
  transport: { kind: 'tcp', host: u.label, port: 1 },
}));

// ---------------------------------------------------------------- discovery

const RESCAN_MS = 60_000;
const LIST_MS = 3000;
const ports = new Map(); // path -> { channels: Map<id, series>, at, scanning, cursor }
let listed = { at: 0, paths: [] };

async function usbPaths() {
  if (Date.now() - listed.at > LIST_MS) {
    listed = { at: Date.now(), paths: (await listUsbSerialPorts().catch(() => [])).map((p) => p.path) };
  }
  return listed.paths;
}

/** One ID asked on a port that is already open for a device: a search that does not hold the levels up. */
async function askNext(path, rec) {
  rec.scanning = true;
  let bus;
  try {
    bus = await acquireBus(path);
    if (!bus.connected) return;
    rec.cursor = rec.cursor >= LAST_ID ? FIRST_ID : rec.cursor + 1;
    const r = await bus.send(cmd.model(rec.cursor));
    const m = r.ok ? parseModel(r.text) : null;
    if (m?.series) rec.channels.set(rec.cursor, m.series);
    else if (!r.ok) rec.channels.delete(rec.cursor);
  } catch {
    // asked again on a later round
  } finally {
    await releaseBus(bus).catch(() => {});
    rec.scanning = false;
  }
}

async function discoverPorts() {
  const out = [];
  const paths = await usbPaths();
  for (const p of [...ports.keys()]) if (!paths.includes(p)) ports.delete(p);
  for (const path of paths) {
    let rec = ports.get(path);
    if (!rec) { rec = { channels: new Map(), at: 0, scanning: false, cursor: 0 }; ports.set(path, rec); }
    if (!rec.scanning) {
      if (busInUse(path)) {
        askNext(path, rec);
      } else if (Date.now() - rec.at > RESCAN_MS) {
        rec.scanning = true;
        findChannels(path)
          .then((found) => { rec.channels = new Map(found.map((c) => [c.id, c.series])); })
          .catch(() => {})
          .finally(() => { rec.at = Date.now(); rec.scanning = false; });
      }
    }
    for (const [id, series] of [...rec.channels].sort((a, b) => a[0] - b[0])) {
      const model = singleOf(series);
      if (!model) continue;
      out.push({
        id: `bus:${path}:${idText(id)}`,
        name: `${SERIES_NAME[series]} channel, ID ${idText(id)}`,
        product: productId(model),
        transport: { kind: 'usb', path, address: id },
      });
    }
  }
  return out;
}

export async function discoverDevices(pluginConfig = {}) {
  if (pluginConfig.simulate === true) await startSimulation().catch(() => {});
  else if (sims && !sessions.size) stopSimulation();
  const out = pluginConfig.portDiscovery === false ? [] : await discoverPorts();
  out.push(...simulatedEntries());
  return out;
}

// ---------------------------------------------------------------- one session per device

// A device is opened once, however many adapters use it: the monitoring adapter and the spectrum adapter of
// one receiver hold the same session, and with it the same channels. It is let go when the last of them closes.
const sessions = new Map(); // device id -> Session
const closing = new Map(); // device id -> the close of the session that was there before

/** Where a device is: its port and the ID of each of its channels. */
function whereIs(device, model) {
  const cfg = device.config ?? {};
  const fromId = /^bus:(.+):(\d+)$/.exec(String(device.id ?? ''));
  const path = (typeof cfg.serialPath === 'string' && cfg.serialPath.trim()) || device.transport?.path || fromId?.[1] || null;
  const first = num(cfg.address, num(device.transport?.address, fromId ? Number(fromId[2]) : NaN));
  const ids = [];
  for (let i = 0; i < model.channels; i++) {
    // a channel whose ID is not given follows the one before it
    const given = i === 0 ? first : num(cfg[`address${i + 1}`], ids[i - 1] + 1);
    ids.push(Math.trunc(given));
  }
  return { path, ids };
}

class Session {
  constructor(device, pluginConfig) {
    this.key = String(device.id ?? '');
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.model = modelByProduct(device.product);
    this.simKey = /^sim:(.+)$/.exec(this.key)?.[1] ?? null;
    this.users = 0;
    this.sinks = new Set(); // (key, value) => void
    this.holders = new Set(); // { lost(err) }
    this.opening = null;
    this.bus = null;
    this.receiver = null;
    this.scanner = null;
    this.info = null;
    this.warnings = [];
    this.dead = false;
  }

  report = (k, v) => { for (const sink of this.sinks) sink(k, v); };

  ready() {
    this.opening ??= this.#open();
    return this.opening;
  }

  async #open() {
    if (!this.model) throw new Error(`unknown product ${this.device.product}`);
    let path, ids, connect;
    if (this.simKey) {
      if (this.pluginConfig.simulate !== true) throw new Error('Simulated receivers are off: turn on "Simulated receivers" in the plugin settings.');
      const running = await startSimulation();
      const unit = running.get(this.simKey);
      if (!unit) throw new Error(`no simulated ${this.model.name}`);
      path = 'simulated';
      ids = unit.ids;
      connect = () => running.connect();
    } else {
      ({ path, ids } = whereIs(this.device, this.model));
      if (!path) throw new Error('no serial port given for this receiver: set "Serial port" in its device settings.');
      // a receiver added by hand on the port "simulated" is made of the simulated channels with those IDs
      if (/^simulated$/i.test(path)) {
        if (this.pluginConfig.simulate !== true) throw new Error('Simulated receivers are off: turn on "Simulated receivers" in the plugin settings.');
        const running = await startSimulation();
        path = 'simulated';
        connect = () => running.connect();
        this.simulatedPort = true;
      }
      if (!ids.every(validId)) throw new Error(`a channel ID has to be a number from ${FIRST_ID} to ${LAST_ID}: set "Channel 1 ID" in the device settings.`);
      if (new Set(ids).size !== ids.length) throw new Error('two channels of this receiver were given the same ID.');
    }
    this.where = path;
    this.bus = await acquireBus(path, connect, this.simKey || this.simulatedPort ? { settleMs: 0 } : undefined);
    try {
      try {
        await this.bus.open();
      } catch (err) {
        throw new Error(/EBUSY|EACCES|resource busy|access denied/i.test(err.message)
          ? `${path} is in use by another application. Close MIPRO Wireless Console before adding a receiver here.`
          : /no MIPRO receiver/.test(err.message)
            ? `no MIPRO receiver answers on ${path}. Check that the interface is connected to the receivers and that they are switched on.`
            : `cannot open ${path} (${err.message}). Is the interface plugged in?`);
      }
      this.onLost = () => {
        this.dead = true;
        if (sessions.get(this.key) === this) sessions.delete(this.key);
        const err = new Error(`lost the connection to ${path}`);
        for (const h of [...this.holders]) h.lost(err);
      };
      this.bus.on('lost', this.onLost);
      this.receiver = new Receiver({
        bus: this.bus, model: this.model, ids, report: this.report,
        timing: {
          meterMs: Math.max(20, num(this.pluginConfig.meterIntervalMs, 100)),
          refreshMs: Math.max(1000, num(this.pluginConfig.refreshIntervalMs, 5000)),
          ...(this.pluginConfig.timing ?? {}),
        },
      });
      await this.receiver.open();
      this.warnings = this.receiver.warnings();
      const first = this.receiver.channels.find((c) => c.known);
      this.info = {
        channelCount: this.receiver.channelCount,
        properties: this.receiver.properties(),
        propertyGroups: this.receiver.propertyGroups(),
        identity: { model: this.model.name, firmware: first?.s.firmware ?? undefined },
      };
      return this.info;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /** What every adapter that joins is told at once: where the receiver is. */
  announce(sink) {
    sink('connection', { connected: true });
    sink('deviceName', this.model.name);
    sink(key('port'), `${this.simKey || this.simulatedPort ? 'Simulated' : this.where}, ID ${this.receiver.ids.map(idText).join(' ')}`);
  }

  async close() {
    try { await this.scanner?.stop(); } catch {}
    this.scanner = null;
    try { await this.receiver?.close(); } catch {}
    this.receiver = null;
    if (this.bus) {
      if (this.onLost) this.bus.off('lost', this.onLost);
      const bus = this.bus;
      this.bus = null;
      await releaseBus(bus).catch(() => {});
    }
  }
}

async function joinSession(device, pluginConfig) {
  const k = String(device.id ?? '');
  await closing.get(k)?.catch(() => {});
  let session = sessions.get(k);
  const created = !session;
  if (!session) {
    session = new Session(device, pluginConfig);
    sessions.set(k, session);
  }
  session.users += 1;
  return { session, created };
}

async function leaveSession(session) {
  if (!session) return;
  session.users -= 1;
  if (session.users > 0) return;
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  const done = session.close().finally(() => { if (closing.get(session.key) === done) closing.delete(session.key); });
  closing.set(session.key, done);
  await done;
}

// ---------------------------------------------------------------- monitoring

class MonitoringAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
    this.session = null;
    this.holder = { lost: (err) => this.onFatal?.(err) };
  }

  #sink = (k, v) => this.onState?.(k, v);

  async open() {
    const { session, created } = await joinSession(this.device, this.pluginConfig);
    session.sinks.add(this.#sink);
    session.holders.add(this.holder);
    try {
      const info = await session.ready();
      this.session = session;
      session.announce(this.#sink);
      // a receiver that was already open reported everything before this adapter listened: it is all said again
      if (!created) session.receiver.republish();
      if (session.warnings.length) this.onWarnings?.(session.warnings);
      return { ...info };
    } catch (err) {
      await this.close(session);
      throw err;
    }
  }

  async setProperty(command) {
    const r = this.session?.receiver;
    if (!r) throw new HttpError(503, 'device_unavailable', 'not open');
    try {
      await r.set(command);
    } catch (err) {
      if (err.status === 400) throw new HttpError(400, 'bad_request', err.message);
      throw err;
    }
  }

  async close(joined = this.session) {
    this.session = null;
    if (!joined) return;
    joined.sinks.delete(this.#sink);
    joined.holders.delete(this.holder);
    await leaveSession(joined);
  }
}

export function createMonitoringAdapter(device, pluginConfig) {
  return new MonitoringAdapter(device, pluginConfig);
}

// ---------------------------------------------------------------- spectrum analyzer

// A receiver channel as a spectrum analyzer.
//
//   range     the channel's own band, read from the receiver
//   step      25, 50, 100 or 125 kHz: the one nearest to what was asked. The point count follows.
//   trace     one per completed sweep, in dBm: at each point the stronger of the two antennas, with the two
//             antennas as curves of their own on the receivers that read both
//   channel   the channel that scans cannot receive its transmitter meanwhile, and is put back on its
//             frequency when the sweep stops. On a receiver with several channels a control chooses it.

const CHANNEL_CONTROL = 'channel';

class SpectrumAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.pluginConfig = pluginConfig ?? {};
    this.model = modelByProduct(device.product);
    this.onFatal = null;
    this.onWarnings = null;
    this.session = null;
    this.index = 0; // the channel that scans
    this.plan = null;
    this.sweeping = false;
    this.onTrace = null;
    this.msPerPoint = null;
    this.holder = { lost: (err) => { this.sweeping = false; this.onFatal?.(err); } };
  }

  #usable() {
    return this.session.receiver.channels.map((ch, i) => ({ ch, i })).filter(({ ch }) => ch.known && ch.s.bandStart && ch.s.bandEnd);
  }

  get #channel() { return this.session.receiver.channels[this.index]; }

  async open() {
    const { session } = await joinSession(this.device, this.pluginConfig);
    session.holders.add(this.holder);
    try {
      const info = await session.ready();
      this.session = session;
      const usable = this.#usable();
      if (!usable.length) throw new Error(`the ${this.model.name} has not said which band it can be tuned in`);
      if (!usable.some((u) => u.i === this.index)) this.index = usable[0].i;
      const controls = session.receiver.channelCount > 1 ? [{
        id: CHANNEL_CONTROL, type: 'dropdown', label: 'Scanning channel', default: String(usable[0].i + 1),
        choices: usable.map(({ ch, i }) => ({ id: String(i + 1), label: `Channel ${i + 1} (ID ${idText(ch.id)})` })),
      }] : [];
      return {
        capabilities: {
          minFrequencyHz: Math.min(...usable.map(({ ch }) => ch.range.min)) * 1e6,
          maxFrequencyHz: Math.max(...usable.map(({ ch }) => ch.range.max)) * 1e6,
          minStepHz: STEPS_KHZ[0] * 1000,
          maxStepHz: STEPS_KHZ[STEPS_KHZ.length - 1] * 1000,
          ...(controls.length ? { controls } : {}),
        },
        identity: { ...(info.identity ?? { model: this.model.name }) },
      };
    } catch (err) {
      await this.close(session);
      throw err;
    }
  }

  #sweepTimeMs(pointCount) {
    // until a sweep has been timed: no faster than every point taking its whole wait
    return Math.max(1, Math.round((this.msPerPoint ?? 80) * pointCount));
  }

  async applyConfig(cfg = {}) {
    if (!this.session?.receiver) throw new Error('the receiver is not connected');
    const usable = this.#usable();
    const asked = Number(cfg.controls?.[CHANNEL_CONTROL]) - 1;
    const indexBefore = this.planIndex;
    if (usable.some((u) => u.i === asked)) this.index = asked;
    else if (!usable.some((u) => u.i === this.index)) this.index = usable[0].i;
    const before = this.plan;
    const plan = planSweep(this.#channel.range, cfg, before);
    this.plan = plan;
    this.planIndex = this.index;
    const changed = !before || indexBefore !== this.index
      || before.startHz !== plan.startHz || before.stopHz !== plan.stopHz || before.stepHz !== plan.stepHz;
    // a scan under way is started again with the new range
    if (this.sweeping && changed) {
      await this.session.scanner?.stop();
      if (this.sweeping) this.#begin();
    }
    const out = { startHz: plan.startHz, stopHz: plan.stopHz, pointCount: plan.pointCount, resolved: { sweepTimeMs: this.#sweepTimeMs(plan.pointCount) } };
    if (this.session.receiver.channelCount > 1) out.controls = { [CHANNEL_CONTROL]: String(this.index + 1) };
    return out;
  }

  #begin() {
    const ch = this.#channel;
    const scanner = new Scanner(ch);
    this.session.scanner = scanner;
    const two = ch.twoReadings;
    scanner.start(this.plan, (sweep) => {
      if (!this.sweeping || this.session?.scanner !== scanner) return;
      this.msPerPoint = sweep.ms / sweep.level.length;
      this.onWarnings?.(sweep.carried ? [{
        id: 'scan-carried', severity: 'info',
        message: `${sweep.carried} of ${sweep.level.length} points were not answered in the last sweep and show the reading of the sweep before.`,
      }] : []);
      this.onTrace?.(sweep.level, two ? [{ name: 'Antenna A', amplitudesDbm: sweep.a }, { name: 'Antenna B', amplitudesDbm: sweep.b }] : undefined);
    }, (err) => {
      this.sweeping = false;
      this.onFatal?.(err);
    });
  }

  async startSweep(onTrace) {
    if (this.sweeping) return;
    if (!this.session?.receiver) throw new Error('the receiver is not connected');
    if (!this.plan) await this.applyConfig({});
    this.onTrace = onTrace;
    this.sweeping = true;
    try {
      this.#begin();
    } catch (err) {
      this.sweeping = false;
      throw err;
    }
  }

  async stopSweep() {
    if (!this.sweeping) return;
    this.sweeping = false;
    await this.session?.scanner?.stop();
    if (this.session) this.session.scanner = null;
    this.onWarnings?.([]);
  }

  async close(joined = this.session) {
    try { await this.stopSweep(); } catch {}
    this.session = null;
    if (!joined) return;
    joined.holders.delete(this.holder);
    await leaveSession(joined).catch(() => {});
  }
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig) {
  return new SpectrumAdapter(device, pluginConfig);
}
