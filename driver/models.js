// The products: the receivers by model, and a single channel of each series for what is found on a cable.
//
// The cable speaks to receiver channels, each by its own ID, and nothing on it says which channels share a
// receiver. So a search finds channels, and each is offered as one channel of its series. A receiver added by
// hand is its model with the IDs of its channels.

import { SERIES, SERIES_NAME } from './wire.js';

export const PLUGIN_ID = 'mipro-act';
export const MANUFACTURER = {
  id: 'mipro', name: 'MIPRO',
  // shown in the corner of each card: one file per colour scheme
  logo: { light: 'logos/mipro-light.png', dark: 'logos/mipro-dark.png' },
};

const receiver = (name, series, channels) => ({ id: name.toLowerCase(), name, displayName: name, series, channels });
const single = (series) => ({
  id: `${series}-channel`, name: SERIES_NAME[series], displayName: `${SERIES_NAME[series]} channel`, series, channels: 1, single: true,
});

export const MODELS = [
  receiver('ACT-848', SERIES.ACT8, 4), receiver('ACT-828', SERIES.ACT8, 2), receiver('ACT-818', SERIES.ACT8, 1),
  receiver('ACT-747', SERIES.ACT7, 4), receiver('ACT-727', SERIES.ACT7, 2),
  receiver('ACT-646', SERIES.ACT6, 4), receiver('ACT-626', SERIES.ACT6, 2), receiver('ACT-616', SERIES.ACT6, 1),
  receiver('ACT-545', SERIES.ACT5, 4), receiver('ACT-525', SERIES.ACT5, 2), receiver('ACT-515', SERIES.ACT5, 1),
  single(SERIES.ACT8), single(SERIES.ACT7), single(SERIES.ACT6), single(SERIES.ACT5),
];

export const productId = (model) => `plugin:${PLUGIN_ID}/${model.id}`;
export const modelByProduct = (product) => MODELS.find((m) => productId(m) === product) ?? null;
/** The product a channel found on a cable is offered as. */
export const singleOf = (series) => MODELS.find((m) => m.single && m.series === series) ?? null;

export const key = (name) => `x.${PLUGIN_ID}.${name}`;
