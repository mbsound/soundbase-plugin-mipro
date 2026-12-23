// What goes on the wire, character for character, and what a reply is read as.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cmd, SERIES, parseModel, parseFlags, parseName, parsePreset, parseFrequency, parsePresetReply, parseSquelch,
  parseEq, parseGroups, parseBandStart, parseBandSteps, parseLevels, dbuvToDbm, squelchDbuv, hex, idText,
} from '../driver/wire.js';

const { ACT8, ACT7, ACT6, ACT5 } = SERIES;

test('reads are % + ID + letter + CR', () => {
  assert.equal(cmd.model(1), '%01A\r');
  assert.equal(cmd.flags(9), '%09B\r');
  assert.equal(cmd.name(10), '%10C\r');
  assert.equal(cmd.preset(64), '%64D\r');
  assert.equal(cmd.frequency(2), '%02E\r');
  assert.equal(cmd.squelch(2), '%02F\r');
  assert.equal(cmd.eq(2), '%02G\r');
  assert.equal(cmd.groups(2), '%02H\r');
  assert.equal(cmd.bandStart(2), '%02I\r');
  assert.equal(cmd.bandWidth(2), '%02J\r');
  assert.equal(cmd.levels(2), '%02N\r');
  assert.equal(cmd.act(2), '%02O\r');
  assert.equal(idText(7), '07');
});

test('remote control speaks to every channel at once', () => {
  assert.equal(cmd.remote(true), '#00A1\r');
  assert.equal(cmd.remote(false), '#00A0\r');
});

test('writes', () => {
  assert.equal(cmd.setMute(3, true), '#03B1\r');
  assert.equal(cmd.setMute(3, false), '#03B0\r');
  assert.equal(cmd.setEncryption(3, true), '#03Q1\r');
  assert.equal(cmd.setEncryption(3, false), '#03Q0\r');
  assert.equal(cmd.setAntenna(3, 'diversity'), '#03R0\r');
  assert.equal(cmd.setAntenna(3, 'b'), '#03R1\r');
  assert.equal(cmd.setAntenna(3, 'a'), '#03R2\r');
  assert.equal(cmd.store(3), '#03N\r');
  assert.equal(cmd.setEq(3, 7), '#03G07\r');
  assert.equal(cmd.setEq(3, 29), '#03G29\r');
});

test('a name is always six characters', () => {
  assert.equal(cmd.setName(1, 'VOX'), '#01CVOX   \r');
  assert.equal(cmd.setName(1, 'LEAD VOCAL'), '#01CLEAD V\r');
  assert.equal(cmd.setName(1, ''), '#01C      \r');
});

test('a frequency is sent in 25 kHz steps, as upper-case hex', () => {
  assert.equal(cmd.setFrequency(1, 470), '#01E4970\r');
  assert.equal(cmd.setFrequency(1, 952), '#01E94C0\r');
  assert.equal(cmd.setFrequency(1, 518.125), '#01E50F5\r');
});

test('group and channel: two hex digits each, but decimal group and one hex digit on the ACT-500', () => {
  assert.equal(cmd.setPreset(1, ACT8, 1, 1), '#01D0101\r');
  assert.equal(cmd.setPreset(1, ACT7, 12, 26), '#01D0C1A\r');
  assert.equal(cmd.setPreset(1, ACT6, 16, 60), '#01D103C\r');
  assert.equal(cmd.setPreset(1, ACT5, 3, 10), '#01D3A\r');
  assert.equal(cmd.setPreset(1, ACT5, 11, 5), '#01D115\r');
  assert.equal(cmd.setPreset(1, ACT5, 2, 16), '#01D20\r');
});

test('squelch is two decimal digits, and counts the other way on the ACT-700 and ACT-500', () => {
  assert.equal(cmd.setSquelch(1, ACT8, 2, 5), '#01F02\r');
  assert.equal(cmd.setSquelch(1, ACT6, 5, 5), '#01F05\r');
  assert.equal(cmd.setSquelch(1, ACT7, 2, 5), '#01F03\r');
  assert.equal(cmd.setSquelch(1, ACT5, 0, 5), '#01F05\r');
  assert.deepEqual(parseSquelch('$01050340', ACT8), { max: 5, level: 3, ad: 0x40 });
  assert.deepEqual(parseSquelch('$01050340', ACT7), { max: 5, level: 2, ad: 0x40 });
});

test('a hex field that is not there reads as 0', () => {
  assert.equal(hex('$01AB', 3, 5), 0xab);
  assert.equal(hex('$01A', 3, 5), 0);
  assert.equal(hex('$01zz', 3, 5), 0);
});

test('the model reply names the series and carries the RF calibration', () => {
  assert.deepEqual(parseModel('$0184820A024A8'), { series: ACT8, text: '848', cal: { aLow: 0x20, bLow: 0xa0, aHigh: 0x24, bHigh: 0xa8 } });
  assert.equal(parseModel('$0174720242830').series, ACT7);
  assert.equal(parseModel('$01A6420242830').series, ACT6);
  assert.equal(parseModel('$0154520242830').series, ACT5);
  assert.equal(parseModel('$01A7420242830').series, null);
  assert.equal(parseModel('$0194820242830').series, null);
  assert.equal(parseModel('$01848'), null, 'no calibration');
  assert.equal(parseModel('$0184800242830'), null, 'a calibration point of 0');
  assert.equal(parseModel('$018'), null);
});

test('the firmware reply carries the status bits in the code of its last character', () => {
  const at = (bits) => `$01112${String.fromCharCode(bits)}`;
  assert.deepEqual(parseFlags(at(0x60), ACT7), { firmware: '1.12', userFrequency: false, mute: false });
  assert.deepEqual(parseFlags(at(0x63), ACT5), { firmware: '1.12', userFrequency: true, mute: true });
  assert.deepEqual(parseFlags(at(0x60), ACT8), { firmware: '1.12', userFrequency: false, mute: false, locked: false, encryption: false });
  assert.deepEqual(parseFlags(at(0x4a), ACT6), { firmware: '1.12', userFrequency: false, mute: true, locked: true, encryption: true });
  assert.equal(parseFlags('$01112', ACT8), null);
});

test('name, frequency, band, EQ', () => {
  assert.equal(parseName('$01VOX   '), 'VOX');
  assert.equal(parseName('$01VOX'), null);
  assert.equal(parseFrequency('$0150F5'), 518.125);
  assert.equal(parseFrequency('$010010'), null, 'below 400 MHz is not a frequency');
  assert.equal(parsePresetReply('$014970'), 470);
  assert.equal(parseBandStart('$0160E0'), 620);
  assert.equal(parseBandSteps('$0103C0'), 960);
  assert.deepEqual(parseEq('$010903'), { max: 9, value: 3 });
});

test('group and channel in use', () => {
  assert.deepEqual(parsePreset('$010C1A', ACT8), { group: 12, channel: 26 });
  assert.equal(parsePreset('$011F01', ACT8), null, 'more than 30 groups');
  assert.equal(parsePreset('$01013D', ACT8), null, 'more than 60 channels');
  assert.equal(parsePreset('$0135', ACT8), null, 'the short form is the ACT-500 only');
  assert.deepEqual(parsePreset('$0135', ACT5), { group: 3, channel: 5 });
  assert.deepEqual(parsePreset('$01B@', ACT5), { group: 11, channel: 16 });
  assert.deepEqual(parsePreset('$010:', ACT5), { group: 1, channel: 10 });
  assert.deepEqual(parsePreset('$01C0', ACT5), {}, 'neither can be read');
});

test('how many groups and channels', () => {
  assert.deepEqual(parseGroups('$010C10', ACT8), { groups: 12, channelsInUse: 16 });
  assert.deepEqual(parseGroups('$010C00', ACT7), { groups: 12, channelsInUse: null });
  assert.deepEqual(parseGroups('$011F10', ACT6), { groups: 0, channelsInUse: 16 });
  assert.deepEqual(parseGroups('$0138A0', ACT5), { groups: 3, channels: [8, 10, 16] });
});

test('levels on a receiver that reads both antennas', () => {
  const cal = { aLow: 0x20, bLow: 0x24, aHigh: 0xa0, bHigh: 0xa8 };
  // AF 0x80, RF A 0x70, RF B 0x60, battery 0x16
  const l = parseLevels('$0180706016', ACT7, cal);
  assert.equal(l.af, 4);
  assert.equal(l.battery, 4);
  // antenna A starts lower, so it is raised by 4 and both are read from 0x24 to 0xa8
  assert.equal(l.rfA, ((0x74 - 0x24) / (0xa8 - 0x24)) * 34 + 6);
  assert.equal(l.rfB, ((0x60 - 0x24) / (0xa8 - 0x24)) * 34 + 6);
  assert.equal(l.barsA, Math.floor((0x74 - 0x24) / ((0xa8 - 0x24) / 5)) + 1);
  assert.equal(l.antenna, 'a');
  assert.equal(parseLevels('$0180607016', ACT5, cal).antenna, 'b');
  // the other way round: B starts lower
  const m = parseLevels('$0180706016', ACT7, { aLow: 0x24, bLow: 0x20, aHigh: 0xa8, bHigh: 0xa0 });
  assert.equal(m.rfA, ((0x70 - 0x24) / (0xa8 - 0x24)) * 34 + 6);
  assert.equal(m.rfB, ((0x64 - 0x24) / (0xa8 - 0x24)) * 34 + 6);
});

test('audio and battery steps on the ACT-700 and ACT-500', () => {
  const cal = { aLow: 1, bLow: 1, aHigh: 2, bHigh: 2 };
  const at = (af, ba) => parseLevels(`$01${af.toString(16).padStart(2, '0')}0000${ba.toString(16).padStart(2, '0')}`, ACT7, cal);
  assert.deepEqual([158, 157, 130, 129, 115, 114, 102, 101, 99, 98, 0].map((v) => at(v, 0).af), [6, 5, 5, 4, 4, 3, 3, 2, 2, 0, 0]);
  assert.deepEqual([0, 18, 19, 23, 24, 28, 29, 32, 33, 36, 37, 255].map((v) => at(0, v).battery), [5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 0, 0]);
});

test('levels on a receiver that reads one antenna and says which is in use', () => {
  const cal = { aLow: 0x20, bLow: 0x24, aHigh: 0xa0, bHigh: 0xa8 };
  const l = parseLevels('$0104701203', ACT8, cal);
  assert.equal(l.af, 4);
  assert.equal(l.battery, 3);
  assert.equal(l.rfA, ((0x70 - 0x20) / 0x80) * 34 + 6);
  assert.equal(l.rfB, l.rfA);
  assert.equal(l.antenna, 'a');
  assert.equal(parseLevels('$0104700003', ACT6, cal).antenna, 'b');
  assert.equal(parseLevels('$0104700503', ACT6, cal).antenna, null);
  assert.equal(parseLevels('$01', ACT8, cal), null);
});

test('the calibration points read 6 and 40 dBuV', () => {
  const cal = { aLow: 0x20, bLow: 0x20, aHigh: 0xa0, bHigh: 0xa0 };
  assert.equal(parseLevels('$0100200000', ACT8, cal).rfA, 6);
  assert.equal(parseLevels('$0100A00000', ACT8, cal).rfA, 40);
  assert.equal(dbuvToDbm(40), -67);
  assert.equal(squelchDbuv(0), 6);
  assert.equal(squelchDbuv(5), 40);
});
