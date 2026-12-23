// What a channel's card shows.
//
// RF is drawn on the receivers' own scale, 0 to 60 dBµV. Where both antennas are read, a light over a bar
// marks the antenna in use; where there is one reading, a cell names it. Then
// audio as the six steps and the transmitter's battery as the five steps the receivers report. The same RF
// readings go out in dBm as well, for the timeline.

import { twoReadings, hasEncryption } from './wire.js';
import { key } from './models.js';

const rf = (bind, label) => ({ type: 'meter', bind: key(bind), metric: 'RF_LEVEL', label, scale: { min: 0, max: 60, steps: 12 } });
const lamp = (bind, label) => ({ type: 'meter', bind: key(bind), metric: 'DIVERSITY', label, shape: 'square', tone: 'success', scale: { min: 0, max: 1, steps: 1 } });
const timeline = (bind, label) => ({ type: 'meter', bind, metric: 'RF_LEVEL', label, visibleWhen: { bind: key('timelineOnly'), equals: true } });

export function layoutFor(model) {
  const two = twoReadings(model.series);
  const channel = [
    ...(two
      ? [rf('rfA', 'A'), lamp('antennaA', 'A'), rf('rfB', 'B'), lamp('antennaB', 'B')]
      : [rf('rfA', 'RF')]),
    { type: 'meter', bind: key('af'), metric: 'AUDIO_LEVEL', label: 'AF', scale: { min: 0, max: 6, steps: 6 } },
    timeline('meters.rf1', 'A'),
    ...(two ? [timeline('meters.rf2', 'B')] : []),
    { type: 'indicator', bind: 'mute', label: 'Mute' },
    { type: 'indicator', bind: key('status'), label: 'Off', tone: 'destructive', on: 'offline', visibleWhen: { bind: key('status'), equals: 'offline' } },
    { type: 'indicator', bind: key('act'), label: 'ACT', tone: 'info', visibleWhen: { bind: key('act'), equals: true } },
    { type: 'value', bind: key('preset'), label: 'Preset', format: 'text' },
    { type: 'value', bind: key('squelchText'), label: 'Squelch', format: 'text' },
    // one RF reading: the antenna in use is said in words
    ...(two ? [] : [{ type: 'value', bind: key('antennaText'), label: 'Antenna', format: 'text' }]),
    ...(hasEncryption(model.series)
      ? [{ type: 'indicator', bind: key('encryption'), label: 'Enc', tone: 'info', visibleWhen: { bind: key('encryption'), equals: true } }]
      : []),
    { type: 'battery', bind: 'battery', region: 'footer' },
    { type: 'text', text: 'Battery', region: 'footer' },
    { type: 'value', bind: key('id'), label: 'ID', format: 'text', region: 'detail' },
    { type: 'value', bind: key('firmware'), label: 'Firmware', format: 'text', region: 'detail' },
    { type: 'value', bind: key('band'), label: 'Band', format: 'text', region: 'detail' },
  ];
  const device = [
    { type: 'value', bind: key('port'), label: 'Port', format: 'text' },
    { type: 'indicator', bind: 'connection.connected', label: 'Link', tone: 'success' },
  ];
  return { meterStyle: 'bar', channel, device };
}

/** The extension state keys the cards and settings read. */
export const CHANNEL_KEYS = [
  'rfA', 'rfB', 'antennaA', 'antennaB', 'antennaText', 'af', 'timelineOnly', 'status', 'act', 'locate', 'preset', 'squelchText',
  'encryption', 'id', 'firmware', 'band', 'series', 'group', 'channel', 'squelch', 'eq', 'antenna', 'locked',
];
export const DEVICE_KEYS = ['port'];
