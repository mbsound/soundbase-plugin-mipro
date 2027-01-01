// The adapter as SoundBase uses it: simulated receivers opened through the adapter, and one receiver on a
// stand-in serial port driven through the real shell over HTTP.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { MODELS, productId, createMonitoringAdapter, createSpectrumAnalyzerAdapter, discoverDevices } from '../adapter.js';
import { FakePort } from '../driver/fake/fake-bus.js';
import { key } from '../driver/models.js';
import { canPty, ptyBridge } from './pty.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const hit = await fn(); if (hit) return hit; await delay(20); }
  throw new Error(`timed out waiting for ${what}`);
};

const quiet = { simulate: false, portDiscovery: false };
const on = { ...quiet, simulate: true, meterIntervalMs: 20, refreshIntervalMs: 60_000 };
const deviceFor = (m) => ({ id: `sim:${m.id}`, product: productId(m), config: {} });

function listen(adapter) {
  const state = new Map();
  adapter.onState = (k, v) => {
    if (v && typeof v === 'object' && v.channels) for (const [n, x] of Object.entries(v.channels)) state.set(`${k}/${n}`, x);
    else state.set(k, v);
  };
  adapter.warnings = [];
  adapter.onWarnings = (w) => { adapter.warnings = w; };
  adapter.onFatal = (e) => { adapter.fatal = e; };
  return state;
}

test.after(async () => { await discoverDevices(quiet); });

test('the manifest declares every product the adapter knows, and every state key it reports', () => {
  assert.deepEqual(manifest.products.map((p) => p.deviceTypeId), MODELS.map(productId));
  assert.equal(MODELS.length, 15);
  for (const p of manifest.products) {
    const m = MODELS.find((x) => productId(x) === p.deviceTypeId);
    assert.equal(p.traits.channelCount, m.channels);
    assert.equal(p.manufacturer.name, 'MIPRO');
    // a logo for each colour scheme, inside the plugin folder and small enough for SoundBase to take
    for (const file of [p.manufacturer.logo.light, p.manufacturer.logo.dark]) {
      const bytes = readFileSync(new URL(`../${file}`, import.meta.url));
      assert.ok(bytes.length > 0 && bytes.length <= 64 * 1024, `${file} is ${bytes.length} bytes`);
      assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    }
  }
});

test('discovery lists a simulated receiver for every product when the setting is on, each at its own address', async () => {
  const found = (await discoverDevices(on)).filter((d) => d.id.startsWith('sim:'));
  assert.deepEqual(found.map((d) => d.product), MODELS.map(productId));
  assert.equal(new Set(found.map((d) => d.transport.host)).size, MODELS.length);
  assert.equal((await discoverDevices(quiet)).length, 0);
});

test('a simulated receiver will not open while the setting is off', async () => {
  const a = createMonitoringAdapter(deviceFor(MODELS[0]), quiet);
  listen(a);
  await assert.rejects(a.open(), /Simulated receivers are off/);
});

for (const model of MODELS) {
  test(`${model.name}: opens, reports every key it declares, and takes a change`, async () => {
    const declared = new Set(manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
    const a = createMonitoringAdapter(deviceFor(model), on);
    const state = listen(a);
    const keys = new Set();
    const inner = a.onState;
    a.onState = (k, v) => { keys.add(k); inner(k, v); };
    const info = await a.open();
    try {
      assert.equal(info.channelCount, model.channels);
      assert.equal(info.identity.model, model.name);
      assert.deepEqual(a.warnings, []);
      for (let n = 1; n <= model.channels; n++) {
        assert.match(state.get(`channelName/${n}`), /^SIM \d\d$/);
        assert.ok(state.get(`frequency/${n}`) >= 470);
        assert.equal(state.get(`${key('status')}/${n}`), 'online');
        assert.equal(typeof state.get(`mute/${n}`), 'boolean');
      }
      await until(() => state.get(`meters/${model.channels}`), 3000, 'meters');
      for (const k of keys) assert.ok(declared.has(k), `${k} is declared in the manifest`);
      // every property is bound to a key that is declared, and files under a group that exists
      const groups = new Set(info.propertyGroups.map((g) => g.id));
      for (const p of info.properties) {
        assert.ok(declared.has(p.stateBinding.key), `${p.id} -> ${p.stateBinding.key}`);
        assert.ok(groups.has(p.group), `${p.id} in ${p.group}`);
      }
      await a.setProperty({ requestId: 't', propertyId: 'squelch', channelIndex: model.channels, value: 4 });
      assert.equal(state.get(`${key('squelch')}/${model.channels}`), 4);
      assert.equal(state.get(`${key('squelchText')}/${model.channels}`), 'SQ 4');
      await a.setProperty({ requestId: 't', propertyId: 'channelName', channelIndex: 1, value: 'KICK' });
      assert.equal(state.get('channelName/1'), 'KICK');
      await assert.rejects(a.setProperty({ requestId: 't', propertyId: 'nope', channelIndex: 1, value: 1 }), (e) => e.status === 400);
    } finally {
      await a.close();
    }
  });
}

test('the two adapters of one receiver share its channels, and a scan gives traces in dBm', async () => {
  const model = MODELS.find((m) => m.id === 'act-747');
  const mon = createMonitoringAdapter(deviceFor(model), on);
  const state = listen(mon);
  await mon.open();
  const sa = createSpectrumAnalyzerAdapter(deviceFor(model), on);
  sa.onWarnings = () => {};
  sa.onFatal = (e) => { sa.fatal = e; };
  try {
    const opened = await sa.open();
    assert.equal(opened.capabilities.minStepHz, 25_000);
    assert.equal(opened.capabilities.maxStepHz, 125_000);
    assert.equal(opened.capabilities.controls[0].choices.length, 4);
    const lo = opened.capabilities.minFrequencyHz;
    const cfg = await sa.applyConfig({ startHz: lo, stopHz: lo + 4e6, stepHz: 125_000, controls: { channel: '3' } });
    assert.deepEqual([cfg.startHz, cfg.stopHz, cfg.pointCount, cfg.controls.channel], [lo, lo + 4e6, 33, '3']);
    assert.ok(cfg.resolved.sweepTimeMs > 0);
    const before = state.get('frequency/3');
    const traces = [];
    await sa.startSweep((t, extra) => traces.push({ t, extra }));
    await until(() => traces.length >= 2, 5000, 'two sweeps');
    assert.equal(state.get(`${key('status')}/3`), 'online');
    await sa.stopSweep();
    assert.equal(traces[0].t.length, 33);
    assert.ok(traces[0].t.every((v) => Number.isFinite(v) && v < -40 && v > -120));
    assert.deepEqual(traces[0].extra.map((e) => e.name), ['Antenna A', 'Antenna B']);
    assert.equal(traces[0].extra[0].amplitudesDbm.length, 33);
    await until(() => state.get('frequency/3') === before, 3000, 'the channel back on its frequency');
    assert.equal(state.get(`${key('preset')}/3`).startsWith('G'), true);
    assert.equal(sa.fatal, undefined);
  } finally {
    await sa.close();
    await mon.close();
  }
});

// ---------------------------------------------------------------- through the shell, on a serial port

const needsPty = { skip: !canPty && 'no pseudo-terminal here' };

test('a receiver on a serial port, through the shell', needsPty, async () => {
  const port = new FakePort([{ id: 21, series: 'act8', name: 'HH 1' }, { id: 22, series: 'act8', name: 'HH 2' }]);
  const server = net.createServer((socket) => {
    socket.on('data', (d) => port.write(d));
    const say = (d) => socket.write(d);
    port.on('data', say);
    socket.on('close', () => port.off('data', say));
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const bridge = await ptyBridge(server.address().port);
  const handle = await (await import('../main.js')).default;
  const request = async (method, path, body) => {
    const res = await fetch(`${handle.url}${path}`, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const controller = new AbortController();
  const records = [];
  (async () => {
    try {
      const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (event) records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {}
  })();
  const id = 'manual:act-828';
  const latest = (k, n) => records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
    .flatMap((r) => r.data.patches).filter((p) => p.key === k && (n === undefined || p.channelIndex === n || p.value?.channels?.[n] !== undefined)).at(-1);
  try {
    const added = await request('POST', '/devices', { id, product: 'plugin:mipro-act/act-828', config: { serialPath: bridge.path, address: 21 } });
    assert.ok(added.status < 300, JSON.stringify(added.body));
    await until(async () => (await request('GET', '/devices')).body.devices.find((d) => d.id === id)?.status?.status === 'ok', 8000, 'the device open');
    assert.equal(port.sent[0], '#00A1');
    await until(() => records.some((r) => r.event === SSE_EVENTS.DEVICE_STATE && JSON.stringify(r.data).includes('HH 2')), 4000, 'channel 2 named');
    await until(() => latest('meters'), 4000, 'meters');
    const sent = await request('POST', `/devices/${encodeURIComponent(id)}/commands`, { requestId: 'c1', propertyId: 'mute', channelIndex: 2, value: true });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    await until(() => port.channel(22).mute === true, 3000, 'the mute on the wire');
    await request('DELETE', `/devices/${encodeURIComponent(id)}`);
    await until(() => port.sent.at(-1) === '#00A0', 3000, 'the receivers handed back');
  } finally {
    controller.abort();
    await handle.close();
    bridge.close();
    server.close();
  }
});
