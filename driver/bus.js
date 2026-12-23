// One serial port and the receiver channels wired to it.
//
// Every channel on the cable hears every command and only the one named answers, so the port carries one
// command at a time: a command is written, its reply (or the end of its wait) closes it, and the next one
// follows. A Bus is shared by every device that sits on its port; the port is opened for the first of them
// and closed after the last.
//
//   bus.send(text, { timeoutMs, delayAfterMs })  -> { ok, text }   text: the reply from its `$`, without the CR
//   bus.hold(owner) / bus.release(owner)        level reading on the port stands back while someone holds it

import { EventEmitter } from 'node:events';
import { cmd, BROADCAST } from './wire.js';
import { openSerial } from './serial.js';

export const BAUD = 115200;
/** How long a reply is waited for. */
export const REPLY_MS = 80;
/** The wait before the first command on a port that was just opened. */
const SETTLE_MS = 200;
const REMOTE_MS = 350;
const REMOTE_ON_PAUSE_MS = 200;
const REMOTE_OFF_PAUSE_MS = 100;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export class Bus extends EventEmitter {
  /**
   * @param {string} key  what the port is known by (its path)
   * @param {() => Promise<{ write: (b: Buffer) => boolean, destroy: () => void, on: Function }>} connect  opens the port
   * @param {{ settleMs?: number }} [timing]
   */
  constructor(key, connect, timing = {}) {
    super();
    this.key = key;
    this.connect = connect;
    this.settleMs = timing.settleMs ?? SETTLE_MS;
    this.port = null;
    this.opening = null;
    this.queue = Promise.resolve();
    this.pending = null; // the command whose reply is awaited
    this.holder = null;
    this.users = 0;
    this.remote = false;
    this.answered = 0;
    this.setMaxListeners(0);
  }

  get connected() { return !!this.port && !this.port.destroyed; }

  /** Opens the port and takes the receivers under remote control. Everyone who asks while it opens waits for the same opening. */
  open() {
    if (this.connected) return Promise.resolve();
    this.opening ??= this.#open().finally(() => { this.opening = null; });
    return this.opening;
  }

  async #open() {
    const port = await this.connect();
    this.port = port;
    port.on('data', (d) => this.#received(d));
    port.on('close', () => {
      if (this.port !== port) return;
      this.port = null;
      this.remote = false;
      this.#finish({ ok: false, text: '' });
      this.emit('lost');
    });
    await delay(this.settleMs);
    if (!(await this.remoteControl(true))) {
      this.#drop();
      throw new Error('no MIPRO receiver answered on this port');
    }
  }

  #drop() {
    const port = this.port;
    this.port = null;
    this.remote = false;
    try { port?.destroy(); } catch {}
  }

  /**
   * Remote control on or off, for every channel on the port at once. While it is on the receivers obey this
   * port. Any answer at all counts: several channels answer together.
   */
  async remoteControl(on) {
    const r = await this.send(cmd.remote(on), { timeoutMs: REMOTE_MS, delayAfterMs: on ? REMOTE_ON_PAUSE_MS : REMOTE_OFF_PAUSE_MS });
    if (r.ok) this.remote = on;
    return r.ok;
  }

  /** Closes the port, handing the receivers back to their own panels first. */
  async close() {
    if (this.connected && this.remote) {
      try { await this.remoteControl(false); } catch {}
    }
    this.#drop();
  }

  /**
   * One command and its reply.
   * @param {string} text  the whole command, CR included
   * @param {{ timeoutMs?: number, delayAfterMs?: number }} [o]  timeoutMs 0: written without waiting for a reply
   */
  send(text, { timeoutMs = REPLY_MS, delayAfterMs = 0 } = {}) {
    const run = async () => {
      if (!this.connected) return { ok: false, text: '' };
      const id = text.slice(1, 3);
      let result;
      if (timeoutMs > 0) {
        result = await new Promise((resolve) => {
          const timer = setTimeout(() => this.#finish({ ok: false, text: this.pending?.buffer ?? '' }), timeoutMs);
          this.pending = { id, broadcast: id === BROADCAST, buffer: '', resolve, timer };
          if (!this.port.write(Buffer.from(text, 'latin1'))) this.#finish({ ok: false, text: '' });
        });
      } else {
        result = { ok: this.port.write(Buffer.from(text, 'latin1')), text: '' };
      }
      if (result.ok) this.answered += 1;
      if (delayAfterMs > 0) await delay(delayAfterMs);
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  #finish(result) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.resolve(result);
  }

  #received(data) {
    const p = this.pending;
    // bytes that arrive when nothing is waiting belong to no command
    if (!p || !data.length) return;
    p.buffer += data.toString('latin1');
    if (p.broadcast) return this.#finish({ ok: true, text: p.buffer });
    const start = p.buffer.indexOf('$');
    const end = p.buffer.lastIndexOf('\r');
    if (start < 0 || end <= start) return;
    let reply = p.buffer.slice(start, end);
    // a `$` further in starts the reply that counts
    const last = reply.lastIndexOf('$');
    if (last > 0) reply = reply.slice(last);
    p.buffer = reply;
    if (reply.length >= 3 && reply.slice(1, 3) === p.id) this.#finish({ ok: true, text: reply });
  }

  /** Level reading on the whole port stands back while `owner` holds it. False when someone else already does. */
  hold(owner) {
    if (this.holder && this.holder !== owner) return false;
    this.holder = owner;
    return true;
  }

  release(owner) {
    if (this.holder === owner) this.holder = null;
  }
}

// ---------------------------------------------------------------- one Bus per port

const buses = new Map(); // key -> Bus
const closing = new Map(); // key -> the close under way

/** The Bus of a port, made when there is none. Count each use with release(). */
export async function acquireBus(key, connect = () => openSerial(key, { baud: BAUD }), timing) {
  await closing.get(key)?.catch(() => {});
  let bus = buses.get(key);
  if (!bus) {
    bus = new Bus(key, connect, timing);
    buses.set(key, bus);
  }
  bus.users += 1;
  return bus;
}

/** Gives a Bus back; the last one out closes the port. */
export async function releaseBus(bus) {
  if (!bus) return;
  bus.users -= 1;
  if (bus.users > 0) return;
  if (buses.get(bus.key) === bus) buses.delete(bus.key);
  const done = bus.close().finally(() => { if (closing.get(bus.key) === done) closing.delete(bus.key); });
  closing.set(bus.key, done);
  await done;
}

export const busInUse = (key) => buses.has(key);
