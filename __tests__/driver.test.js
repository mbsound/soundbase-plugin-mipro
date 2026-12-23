// The driver against a stand-in port: the port session, a channel's reads and writes, and a whole receiver.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Bus, acquireBus, releaseBus } from '../driver/bus.js';
import { Channel } from '../driver/channel.js';
import { Receiver, eqLabel } from '../driver/receiver.js';
import { Scanner, planSweep } from '../driver/scan.js';
import { findChannels } from '../driver/discover.js';
import { FakePort } from '../driver/fake/fake-bus.js';
import { MODELS, key } from '../driver/models.js';
import { SERIES } from '../driver/wire.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const fast = { settleMs: 0 };
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await delay(10); }
  throw new Error('timed out');
};

async function busOn(port) {
  const bus = new Bus('test', async () => port, fast);
  await bus.open();
  return bus;
}

test('opening a port takes the receivers under remote control, closing hands them back', async () => {
  const port = new FakePort([{ id: 1 }]);
  const bus = await busOn(port);
  assert.deepEqual(port.sent, ['#00A1']);
  assert.equal(port.channel(1).remote, true);
  await bus.close();
  assert.equal(port.sent.at(-1), '#00A0');
  assert.equal(port.channel(1).remote, false);
  assert.equal(port.destroyed, true);
});

test('a port where nothing answers is not opened', async () => {
  const port = new FakePort([]);
  const bus = new Bus('test', async () => port, fast);
  await assert.rejects(bus.open(), /no MIPRO receiver/);
  assert.equal(port.destroyed, true);
});

test('a reply is matched to its command by ID, and a late one from another channel is passed over', async () => {
  const port = new FakePort([{ id: 1 }, { id: 2, name: 'TWO' }]);
  const bus = await busOn(port);
  const missing = await bus.send('%09C\r', { timeoutMs: 30 });
  assert.equal(missing.ok, false);
  // a stray reply from channel 1 arrives while channel 2 is asked
  const asked = bus.send('%02C\r');
  port.emit('data', Buffer.from('$01LATE  \r'));
  const r = await asked;
  assert.equal(r.ok, true);
  assert.equal(r.text, '$02TWO   ');
  // commands go out one at a time, in the order they were asked
  const all = await Promise.all([bus.send('%01C\r'), bus.send('%02C\r'), bus.send('%01E\r')]);
  assert.deepEqual(all.map((x) => x.text.slice(0, 3)), ['$01', '$02', '$01']);
  await bus.close();
});

test('a reply that arrives in pieces is put together', async () => {
  const port = new FakePort([{ id: 1 }]);
  const bus = await busOn(port);
  const answer = port.emit.bind(port);
  port.emit = (name, data) => {
    if (name !== 'data' || data.length < 4) return answer(name, data);
    answer('data', data.subarray(0, 3));
    setTimeout(() => answer('data', data.subarray(3)), 5);
    return true;
  };
  const r = await bus.send('%01C\r');
  assert.deepEqual([r.ok, r.text], [true, '$01MIC 1 ']);
  await bus.close();
});

test('one port serves every device on it and closes after the last', async () => {
  const port = new FakePort([{ id: 1 }]);
  const a = await acquireBus('shared', async () => port, fast);
  const b = await acquireBus('shared', async () => port, fast);
  assert.equal(a, b);
  await a.open();
  await releaseBus(a);
  assert.equal(port.destroyed, false);
  await releaseBus(b);
  assert.equal(port.destroyed, true);
});

for (const series of Object.values(SERIES)) {
  test(`${series}: a channel is read in full`, async () => {
    const port = new FakePort([{ id: 5, series, name: 'LEAD', group: 3, channel: 4, squelch: 2, firmware: '204', mute: true }]);
    const bus = await busOn(port);
    const ch = new Channel({ bus, id: 5 });
    assert.equal(await ch.readAll(), true);
    assert.equal(ch.series, series);
    assert.equal(ch.online, true);
    assert.deepEqual(
      [ch.s.name, ch.s.firmware, ch.s.mute, ch.s.userFrequency, ch.s.group, ch.s.channel, ch.s.squelch, ch.s.squelchMax],
      ['LEAD', '2.04', true, false, 3, 4, 2, 5],
    );
    assert.equal(ch.s.frequency, port.channel(5).frequency);
    assert.deepEqual([ch.s.bandStart, ch.s.bandEnd], [620, 644]);
    if (series === SERIES.ACT5) assert.deepEqual([ch.s.groups, ch.s.channelsInGroup, ch.s.channelsByGroup.length], [8, 8, 8]);
    else assert.deepEqual([ch.s.groups, ch.s.channelsInGroup], [12, 16]);
    assert.equal(ch.s.eq, series === SERIES.ACT8 ? 0 : null);
    assert.equal(port.sent.includes('%05G'), series === SERIES.ACT8, 'EQ is asked of the ACT-800 only');
    assert.equal(await ch.readLevels(), true);
    assert.ok(ch.levels.rfA > 6 && ch.levels.rfA < 40);
    await bus.close();
  });

  test(`${series}: writes`, async () => {
    const port = new FakePort([{ id: 5, series }]);
    const bus = await busOn(port);
    const ch = new Channel({ bus, id: 5 });
    await ch.readAll();
    const c = port.channel(5);
    const five = series === SERIES.ACT5;
    const two = series === SERIES.ACT7 || five;

    await ch.setMute(true);
    assert.deepEqual([c.mute, ch.s.mute], [true, true]);

    await ch.setName('VOX 2');
    assert.deepEqual([c.name, ch.s.name, c.stored], ['VOX 2', 'VOX 2', 1], 'a name is stored in the receiver');
    assert.ok(port.sent.includes('#05CVOX 2 ') && port.sent.at(-1) === '#05N');

    await ch.setSquelch(4);
    assert.deepEqual([c.squelch, ch.s.squelch], [4, 4]);
    assert.equal(port.sent.at(-1), two ? '#05F01' : '#05F04');
    await ch.setSquelch(9);
    assert.equal(ch.s.squelch, 5, 'held to the most the receiver has');

    await ch.setPreset(2, 3);
    assert.deepEqual([c.group, c.channel, ch.s.group, ch.s.channel, ch.s.userFrequency], [2, 3, 2, 3, false]);
    assert.ok(port.sent.includes(five ? '#05D23' : '#05D0203'));
    assert.equal(ch.s.frequency, c.frequency, 'the frequency is the one the receiver answered with');
    await ch.setGroup(4);
    assert.deepEqual([ch.s.group, ch.s.channel], [4, 1], 'a new group starts at its first channel');
    await ch.setChannel(99);
    assert.equal(ch.s.channel, five ? 8 : 16, 'held to the channels the group has');
    await ch.setGroup(40);
    assert.equal(ch.s.group, five ? 8 : 12, 'held to the groups the receiver has');

    await ch.setFrequency(630.013);
    assert.deepEqual([c.frequency, ch.s.frequency, ch.s.userFrequency], [630.025, 630.025, true]);
    await ch.setFrequency(900);
    assert.equal(ch.s.frequency, 644, 'held inside the band');
    await ch.setFrequency(100);
    assert.equal(ch.s.frequency, 620);

    if (series === SERIES.ACT8) {
      await ch.setEq(4);
      assert.deepEqual([c.eq, ch.s.eq], [4, 4]);
      await ch.setEq(50);
      assert.equal(ch.s.eq, 9, 'held to the most the receiver has');
    } else {
      await assert.rejects(ch.setEq(1), /no EQ/);
    }
    if (series === SERIES.ACT8 || series === SERIES.ACT6) {
      await ch.setAntenna('a');
      assert.deepEqual([c.antenna, ch.s.antenna], [2, 'a']);
      await ch.setEncryption(true);
      assert.equal(c.encryption, true);
      await ch.readSettings();
      assert.equal(ch.s.encryption, true);
    } else {
      await assert.rejects(ch.setAntenna('a'), /no antenna setting/);
      await assert.rejects(ch.setEncryption(true), /no encryption/);
    }
    await bus.close();
  });
}

test('a channel that misses three level readings is gone, and is back with the next one', async () => {
  const port = new FakePort([{ id: 1 }]);
  const bus = await busOn(port);
  const ch = new Channel({ bus, id: 1 });
  await ch.readAll();
  await ch.readLevels();
  port.channel(1).present = false;
  await ch.readLevels();
  await ch.readLevels();
  assert.equal(ch.online, true);
  await ch.readLevels();
  assert.equal(ch.online, false);
  assert.equal(ch.levels, null);
  port.channel(1).present = true;
  await ch.readLevels();
  assert.equal(ch.online, true);
  await bus.close();
});

test('an ACT sync holds the port until the channel reads again', async () => {
  const port = new FakePort([{ id: 1 }, { id: 2 }]);
  const bus = await busOn(port);
  const ch = new Channel({ bus, id: 1, timing: { actCheckMs: 20, actLimitMs: 100 } });
  const other = new Channel({ bus, id: 2 });
  await ch.readAll();
  const running = ch.act();
  assert.equal(ch.busy, 'act');
  assert.equal(bus.holder, ch);
  assert.equal(await other.act(), false, 'one at a time on a port');
  assert.equal(await running, true);
  assert.equal(port.channel(1).acts, 1);
  assert.equal(ch.busy, null);
  assert.equal(bus.holder, null);
  await bus.close();
});

test('identify flashes the squelch between its ends and puts it back', async () => {
  const port = new FakePort([{ id: 1, series: SERIES.ACT8, squelch: 3 }]);
  const bus = await busOn(port);
  const ch = new Channel({ bus, id: 1, timing: { locateStepMs: 5, locateMs: 40 } });
  await ch.readAll();
  const before = port.sent.length;
  await ch.locate();
  const writes = port.sent.slice(before);
  assert.ok(writes.length >= 3);
  assert.deepEqual(writes.slice(0, 2), ['#01F05', '#01F00']);
  assert.equal(writes.at(-1), '#01F03');
  assert.deepEqual([port.channel(1).squelch, ch.s.squelch], [3, 3]);
  await bus.close();
});

test('a sweep plan stays in the band, on the grid, in one of the steps', () => {
  const range = { min: 620, max: 644 };
  assert.deepEqual(planSweep(range, {}), { startHz: 620e6, stopHz: 644e6, stepHz: 25e3, pointCount: 961 });
  assert.deepEqual(planSweep(range, { startHz: 600e6, stopHz: 700e6, stepHz: 110e3 }), { startHz: 620e6, stopHz: 644e6, stepHz: 100e3, pointCount: 241 });
  assert.deepEqual(planSweep(range, { startHz: 630.01e6, stopHz: 631e6, pointCount: 9 }), { startHz: 630e6, stopHz: 631e6, stepHz: 125e3, pointCount: 9 });
  const narrow = planSweep(range, { startHz: 630e6, stopHz: 630e6, stepHz: 50e3 });
  assert.deepEqual([narrow.pointCount, narrow.stopHz - narrow.startHz], [2, 50e3]);
  const kept = planSweep(range, { stopHz: 640e6 }, { startHz: 630e6, stopHz: 644e6, stepHz: 50e3 });
  assert.deepEqual([kept.startHz, kept.stopHz, kept.stepHz], [630e6, 640e6, 50e3]);
});

test('a scan reads the level at every step and puts the channel back where it was', async () => {
  const port = new FakePort([{ id: 1, series: SERIES.ACT7, group: 2, channel: 5 }]);
  const bus = await busOn(port);
  const ch = new Channel({ bus, id: 1 });
  await ch.readAll();
  const was = ch.s.frequency;
  const plan = planSweep(ch.range, { startHz: 630e6, stopHz: 634e6, stepHz: 125e3 });
  const scanner = new Scanner(ch);
  const sweeps = [];
  scanner.start(plan, (s) => sweeps.push(s), () => {});
  assert.equal(ch.busy, 'scan');
  await until(() => sweeps.length >= 2);
  await scanner.stop();
  const s = sweeps[0];
  assert.equal(s.level.length, plan.pointCount);
  // the stand-in has a carrier at 632 MHz over a low floor
  const at = (mhz) => s.level[Math.round((mhz * 1e6 - plan.startHz) / plan.stepHz)];
  assert.ok(at(632) > at(630) + 15);
  assert.ok(s.level.every((v) => v > -110 && v < -50));
  assert.deepEqual(s.a, s.level.map((_, i) => s.a[i]));
  assert.equal(ch.busy, null);
  assert.deepEqual([ch.s.userFrequency, ch.s.group, ch.s.channel, ch.s.frequency], [false, 2, 5, was]);
  await bus.close();
});

test('a search finds every channel on a port, with its series', async () => {
  const port = new FakePort([{ id: 3, series: SERIES.ACT7 }, { id: 17, series: SERIES.ACT8 }, { id: 64, series: SERIES.ACT5 }]);
  const found = await findChannels('search', async () => port, fast);
  assert.deepEqual(found, [{ id: 3, series: 'act7' }, { id: 17, series: 'act8' }, { id: 64, series: 'act5' }]);
  assert.equal(port.sent[0], '#00A1');
  assert.equal(port.sent.at(-1), '#00A0');
  assert.equal(port.sent.filter((l) => /^%\d\dA$/.test(l)).length, 64);
  assert.deepEqual(await findChannels('empty', async () => new FakePort([]), fast), []);
});

test('a receiver reports its channels, and a channel that is off comes back', async () => {
  const model = MODELS.find((m) => m.id === 'act-727');
  const port = new FakePort([{ id: 9, series: SERIES.ACT7, name: 'ONE' }, { id: 10, series: SERIES.ACT7, name: 'TWO', present: false }]);
  const bus = await busOn(port);
  const state = new Map();
  const r = new Receiver({
    bus, model, ids: [9, 10], timing: { meterMs: 5, refreshMs: 50, offlineRetryMs: 20, heldRetryMs: 10 },
    report: (k, v) => { if (v?.channels) for (const [n, x] of Object.entries(v.channels)) state.set(`${k}/${n}`, x); else state.set(k, v); },
  });
  await r.open();
  assert.deepEqual(r.warnings().map((w) => w.id), ['channel-2-missing']);
  assert.equal(state.get('channelName/1'), 'ONE');
  assert.equal(state.get(`${key('status')}/1`), 'online');
  assert.equal(state.get(`${key('status')}/2`), 'offline');
  assert.equal(state.get(`${key('preset')}/1`), 'G01 C01');
  assert.equal(state.get(`${key('squelchText')}/1`), 'SQ 2');
  assert.equal(state.get(`${key('id')}/2`), '10');
  await until(() => state.get('meters/1')?.rf1 !== undefined);
  assert.ok(state.get(`${key('rfA')}/1`) > 0);
  assert.deepEqual(state.get('battery/1'), { bars: 4, barCount: 5 });
  assert.deepEqual(Object.keys(state.get('meters/1')).sort(), ['rf1', 'rf2']);
  assert.equal(state.get(`${key('rfA')}/2`), 0);

  // the second channel is switched on
  port.channel(10).present = true;
  await until(() => state.get(`${key('status')}/2`) === 'online');
  assert.equal(state.get('channelName/2'), 'TWO');
  assert.ok(port.sent.filter((l) => l === '#00A1').length >= 2, 'it is taken under remote control');

  // a change made at the receiver shows up with the next refresh
  port.channel(9).name = 'NEW';
  await until(() => state.get('channelName/1') === 'NEW');

  // settings
  const props = r.properties();
  const freq = props.filter((p) => p.id === 'frequency');
  assert.deepEqual(freq.find((p) => p.channelIndex === 1).value, { type: 'number', min: 620, max: 644, step: 0.025, unit: 'MHz' });
  assert.ok(!props.some((p) => ['eq', 'antenna', 'encryption'].includes(p.id)), 'the ACT-700 has none of these');
  const sq = props.find((p) => p.id === 'squelch' && p.channelIndex === 1).value;
  assert.deepEqual(sq.options, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual([sq.labels['0'], sq.labels['2'], sq.labels['5']], ['0 \u2013 6 dB\u00b5V (most sensitive)', '2 \u2013 19.6 dB\u00b5V', '5 \u2013 40 dB\u00b5V (least sensitive)']);
  const grp = props.find((p) => p.id === 'group' && p.channelIndex === 1).value;
  assert.deepEqual([grp.options.length, grp.labels['12']], [12, 'Group 12']);
  assert.equal(props.find((p) => p.id === 'channel' && p.channelIndex === 1).value.options.length, 16);
  assert.deepEqual(props.filter((p) => p.scope === 'device').map((p) => p.id), ['receiver', 'port']);
  await r.set({ propertyId: 'mute', channelIndex: 2, value: true });
  assert.equal(port.channel(10).mute, true);
  assert.equal(state.get('mute/2'), true);
  await assert.rejects(r.set({ propertyId: 'nope', channelIndex: 1, value: 1 }), (e) => e.status === 400);
  await assert.rejects(r.set({ propertyId: 'squelch', channelIndex: 1, value: 'x' }), (e) => e.status === 400);
  await assert.rejects(r.set({ propertyId: 'mute', channelIndex: 3, value: true }), (e) => e.status === 400);

  // a channel that goes off is shown as off
  port.channel(9).present = false;
  await until(() => state.get(`${key('status')}/1`) === 'offline');
  assert.equal(state.get(`${key('rfA')}/1`), 0);
  assert.deepEqual(state.get('battery/1'), { bars: 0, barCount: 5 });
  await assert.rejects(r.set({ propertyId: 'mute', channelIndex: 1, value: true }), /does not answer/);

  await r.close();
  await bus.close();
});

test('a receiver with no channel answering does not open', async () => {
  const port = new FakePort([{ id: 1 }]);
  const bus = await busOn(port);
  const r = new Receiver({ bus, model: MODELS.find((m) => m.id === 'act-818'), ids: [7], report: () => {} });
  await assert.rejects(r.open(), /no receiver channel answers at ID 07/);
  await bus.close();
});

test('EQ presets are offered by the names on the receiver display', async () => {
  assert.deepEqual([eqLabel(0), eqLabel(8), eqLabel(9), eqLabel(12)], ['EQ-00 (factory preset)', 'EQ-08 (factory preset)', 'EQ-09 (custom, from PC software)', 'EQ-12']);
  const port = new FakePort([{ id: 1, series: SERIES.ACT8 }]);
  const bus = await busOn(port);
  const r = new Receiver({ bus, model: MODELS.find((m) => m.id === 'act-818'), ids: [1], report: () => {}, timing: { meterMs: 50 } });
  await r.open();
  const props = r.properties();
  const eq = props.find((p) => p.id === 'eq' && p.channelIndex === 1).value;
  assert.deepEqual([eq.type, eq.options.length], ['enum', 10]);
  assert.deepEqual(props.find((p) => p.id === 'antenna').value.labels, { unset: 'Not set here', diversity: 'Automatic switching', a: 'Antenna A only', b: 'Antenna B only' });
  await r.close();
  await bus.close();
});
