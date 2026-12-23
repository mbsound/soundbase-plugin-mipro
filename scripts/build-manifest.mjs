// Writes the manifest's products and state keys from driver/models.js and driver/layouts.js, so the
// catalog and the manifest cannot drift apart.
//   npm run build:manifest

import { readFileSync, writeFileSync } from 'node:fs';
import { MODELS, MANUFACTURER, productId, key } from '../driver/models.js';
import { SERIES_NAME, NAME_LENGTH } from '../driver/wire.js';
import { layoutFor, CHANNEL_KEYS, DEVICE_KEYS } from '../driver/layouts.js';

const path = new URL('../soundbase-plugin.json', import.meta.url);
const m = JSON.parse(readFileSync(path, 'utf8'));

m.products = MODELS.map((model) => ({
  deviceTypeId: productId(model),
  manufacturer: MANUFACTURER,
  model: { id: model.id, name: model.name, displayName: model.displayName },
  family: { id: `mipro-${model.series}`, name: SERIES_NAME[model.series] },
  capabilities: { deviceProperties: true, name: true, frequency: true, meters: true, mute: true, battery: true, spectrumAnalyzer: true },
  traits: { isReceiver: true, isRackDevice: true, channelCount: model.channels, isSpectrumAnalyzer: true },
  channelName: { maxLength: NAME_LENGTH, allowsSpaces: true, allowedChars: '^[\\x20-\\x7E]*$' },
  layout: layoutFor(model),
}));

m.stateKeys = [
  'connection', 'deviceName', 'channelName', 'frequency', 'mute', 'meters', 'battery',
  ...DEVICE_KEYS.map((k) => ({ key: key(k), scope: 'device', op: 'replace' })),
  ...CHANNEL_KEYS.map((k) => ({ key: key(k), scope: 'channel', op: 'merge' })),
];

writeFileSync(path, `${JSON.stringify(m, null, 2)}\n`);
console.log(`[build-manifest] ${m.products.length} products, ${m.stateKeys.length} state keys`);
