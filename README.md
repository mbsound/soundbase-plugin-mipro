# MIPRO ACT Receivers for SoundBase

MIPRO ACT-800, ACT-700, ACT-600 and ACT-500 series receivers as SoundBase devices: monitored on cards,
set from SoundBase, and usable as scanners.

| Series | Receivers |
| --- | --- |
| ACT-800 | ACT-848 (4 channels), ACT-828 (2), ACT-818 (1) |
| ACT-700 | ACT-747 (4), ACT-727 (2) |
| ACT-600 | ACT-646 (4), ACT-626 (2), ACT-616 (1) |
| ACT-500 | ACT-545 (4), ACT-525 (2), ACT-515 (1) |

## What you need

- A MIPRO DVU interface on a USB port of the computer, cabled to the receivers (RJ-11).
- An ID of its own on every receiver channel, 01 to 64, set on the receiver.
- MIPRO Wireless Console closed: the port takes one controller at a time.

While a receiver is connected here its front panel is locked, as it is with MIPRO's own software. The
panel is handed back when the last receiver on the port is removed from SoundBase or SoundBase quits.

## Adding receivers

**Found automatically.** The plugin searches every USB serial adapter for receiver channels. The cable
speaks to channels, each by its ID, and does not say which channels share a receiver, so each channel
found is offered on its own as "ACT-800 Series channel, ID 07" and the like. Add the ones you want.

**By hand, as a receiver.** Pick the model (ACT-848, ACT-727, ...) and fill in:

| Setting | |
| --- | --- |
| Serial port | the DVU's port: `/dev/cu.usbserial...` on a Mac, `COM5` on Windows |
| Channel 1 ID | the ID of the receiver's first channel |
| Channel 2 to 4 ID | leave empty when the IDs follow on from channel 1 |

A channel that is switched off is shown as off and picked up when it comes back.

The search opens every USB serial adapter and speaks to it. If another device on a USB serial port
must not be spoken to, turn off **Search USB serial ports for receivers** in the plugin settings and add
receivers by hand.

## On the card

- **RF** on the receivers' own scale, 0 to 60 dBµV, with a light over the antenna in use. ACT-700 and
  ACT-500 receivers show both antennas; ACT-800 and ACT-600 show one reading.
- **AF** in the six steps the receivers report.
- **Battery** of the transmitter, in five bars.
- Mute, the preset in use (group and channel, or "User" for a frequency of your own), squelch level, and
  on ACT-800 and ACT-600 whether encryption is on.

## Settings

Per channel, each offered in the receiver's own terms:

| Setting | Choices |
| --- | --- |
| Name | six characters |
| Mute | Live or Muted |
| Frequency | 25 kHz steps inside the receiver's band |
| Group, Channel | the preset frequencies, as many groups and channels as the receiver has |
| Squelch | levels 0 to 5, each shown with the signal it opens at: 6 dBµV (most sensitive) up to 40 dBµV |
| Antenna (ACT-800, ACT-600) | Automatic switching, Antenna A only, Antenna B only |
| Encryption (ACT-800, ACT-600) | On or Off |
| EQ preset (ACT-800) | EQ-00 to EQ-09 as on the receiver's display; EQ-09 is the custom preset written from PC software |
| ACT Sync | sends the channel's frequency to the transmitter held at the receiver's ACT window |

- **Identify** flashes the squelch bar on the receiver's display for five seconds.
- **ACT Sync** takes up to fifteen seconds; level reading on the whole port waits meanwhile. After
  changing encryption, sync again so the transmitter gets the new key.
- Antenna A only and B only are for checking one antenna during setup; a receiver goes back to
  automatic switching when it restarts. The setting cannot be read from a receiver: it shows "Not set
  here" until it is set from SoundBase, and after that what was last set.
- MIPRO does not publish what the factory EQ presets sound like, so they are listed by number.

The Device tab shows the receiver's serial port and channel IDs. A receiver has no settings of its
own: everything belongs to a channel.

## Scanning

Every channel can sweep its own band in steps of 25, 50, 100 or 125 kHz. A channel that scans cannot
receive its transmitter meanwhile; when the sweep stops it goes back to the frequency it was on. On a
receiver with several channels, choose the one that scans.

## Without hardware

Turn on **Simulated receivers** in the plugin settings: one simulated receiver of every product appears,
so the cards and settings can be looked at with nothing attached. A receiver added by hand with the
serial port `simulated` is made of the simulated channels with the IDs you give it.

## Development

```sh
npm ci
npm test            # the driver against a stand-in port, and the adapter through the real shell
npm run doctor
npm run smoke
npm run build:manifest   # after changing driver/models.js or driver/layouts.js
```

`driver/wire.js` is the serial language, `driver/bus.js` the port, `driver/channel.js` one receiver
channel, `driver/receiver.js` a receiver as SoundBase sees it, `driver/scan.js` the sweep.

MIT licensed. Not affiliated with or endorsed by MIPRO.
