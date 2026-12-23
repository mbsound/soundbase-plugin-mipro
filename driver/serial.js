// Serial ports.
//
//   openSerial(path)        -> a socket-like object (write, destroy, 'data', 'close')
//   listUsbSerialPorts()    -> [{ path, vendorId, productId, serialNumber }] for every USB serial adapter present

import fs from 'node:fs';
import tty from 'node:tty';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, realpathSync } from 'node:fs';

const run = (cmd, args, timeoutMs = 3000) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });

const configure = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, _stdout, stderr) => {
    if (err) return reject(new Error(`${cmd} serial configuration failed: ${String(stderr || err.message).trim()}`, { cause: err }));
    resolve();
  });
});

/**
 * Opens a serial device for reading and writing.
 * POSIX: a non-blocking tty stream in raw mode. Windows: the COM device path.
 */
export function openSerial(path, { baud = 115200 } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform === 'win32') {
      const dev = /^\\\\\.\\/.test(path) ? path : `\\\\.\\${path}`;
      configure('mode', [`${path.replace(/^\\\\\.\\/, '')}:`, `baud=${baud}`, 'parity=n', 'data=8', 'stop=1', 'dtr=on', 'rts=off', 'xon=off', 'octs=off', 'odsr=off', 'idsr=off']).then(() => {
        fs.open(dev, 'r+', (err, fd) => {
          if (err) return reject(err);
          resolve(wrapFd(fd, fs.createReadStream(null, { fd, autoClose: false }), (b, cb) => fs.write(fd, b, cb)));
        });
      }, reject);
      return;
    }
    fs.open(path, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK, async (err, fd) => {
      if (err) return reject(err);
      // 8N1, no flow control. Set while the port is held open, so the setting stays.
      let rs, ws;
      try {
        await configure('stty', [process.platform === 'darwin' ? '-f' : '-F', path, String(baud), 'cs8', '-parenb', '-cstopb', 'clocal', '-crtscts', 'raw', '-echo']);
        rs = new tty.ReadStream(fd);
        rs.setRawMode(true);
        ws = new tty.WriteStream(fd);
      } catch (e) {
        try { fs.closeSync(fd); } catch {}
        return reject(e);
      }
      resolve(wrapFd(fd, rs, (b, cb) => ws.write(b, cb), () => { try { ws.destroy(); } catch {} }));
    });
  });
}

function wrapFd(fd, readable, write, extraClose = () => {}) {
  const s = new EventEmitter();
  s.destroyed = false;
  s.readyState = 'open';
  s.write = (b) => {
    if (s.destroyed) return false;
    write(b, (err) => { if (err) s.destroy(); });
    return true;
  };
  s.destroy = () => {
    if (s.destroyed) return;
    s.destroyed = true;
    s.readyState = 'closed';
    try { readable.destroy(); } catch {}
    extraClose();
    try { fs.closeSync(fd); } catch {}
    s.emit('close');
  };
  readable.on('data', (d) => s.emit('data', d));
  readable.on('error', () => s.destroy());
  readable.on('end', () => s.destroy());
  return s;
}

// ---------------------------------------------------------------- enumeration

const hex = (n) => Number.parseInt(String(n), 16);

/**
 * The serial ports in an I/O registry listing, each with the USB device it belongs to. The listing is a tree:
 * a device on a hub is printed inside the hub's own entry, so a port takes the ids of the nearest USB device
 * above it, not of the first one in the listing.
 */
export function portsFromIoreg(text) {
  const ports = [];
  const stack = []; // the entries above the current line: { depth, usb, vid, pid, serial }
  for (const line of String(text).split('\n')) {
    const node = /^([ |]*)\+-o (.*)$/.exec(line);
    if (node) {
      const depth = node[1].length;
      while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
      stack.push({ depth, usb: /<class IOUSBHostDevice\b/.test(node[2]), vid: null, pid: null, serial: null });
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) continue;
    let m;
    if ((m = /"idVendor" = (\d+)/.exec(line))) top.vid = Number(m[1]);
    else if ((m = /"idProduct" = (\d+)/.exec(line))) top.pid = Number(m[1]);
    else if ((m = /"USB Serial Number" = "([^"]*)"/.exec(line))) top.serial = m[1];
    else if ((m = /"IOCalloutDevice" = "([^"]+)"/.exec(line))) {
      const dev = [...stack].reverse().find((n) => n.usb && n.vid !== null);
      if (dev) ports.push({ path: m[1], vendorId: dev.vid, productId: dev.pid, serialNumber: dev.serial });
    }
  }
  return ports;
}

/** macOS: USB devices from the I/O registry, with the serial device each one provides. */
async function listMac() {
  return portsFromIoreg(await run('ioreg', ['-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0']));
}

/** Linux: /sys tells which USB device a ttyUSB or ttyACM belongs to. */
function listLinux() {
  const ports = [];
  let names = [];
  try { names = readdirSync('/sys/class/tty').filter((n) => /^tty(ACM|USB)\d+$/.test(n)); } catch { return ports; }
  for (const n of names) {
    try {
      let dir = realpathSync(`/sys/class/tty/${n}/device`);
      for (let i = 0; i < 4 && dir !== '/'; i++) {
        if (existsSync(`${dir}/idVendor`)) {
          const vid = hex(readFileSync(`${dir}/idVendor`, 'utf8').trim());
          const pid = hex(readFileSync(`${dir}/idProduct`, 'utf8').trim());
          ports.push({ path: `/dev/${n}`, vendorId: vid, productId: pid, serialNumber: null });
          break;
        }
        dir = dir.replace(/\/[^/]+$/, '');
      }
    } catch {}
  }
  return ports;
}

/** The COM ports in a Plug and Play listing, one device per line as "<device id>|<caption>". */
export function portsFromPnp(text) {
  const ports = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /VID_([0-9A-F]{4})[&+]PID_([0-9A-F]{4})[^|]*\|.*\((COM\d+)\)/i.exec(line);
    if (m) ports.push({ path: m[3], vendorId: hex(m[1]), productId: hex(m[2]), serialNumber: null });
  }
  return ports;
}

/** What is asked of Plug and Play: the USB devices that work (no driver or device fault) and have a COM port in their caption. */
export const PNP_QUERY = "Get-CimInstance Win32_PnPEntity | Where-Object { $_.ConfigManagerErrorCode -eq 0 -and $_.PNPDeviceID -match 'VID_[0-9A-F]{4}' -and $_.Caption -match '\\(COM\\d+\\)' } | ForEach-Object { $_.PNPDeviceID + '|' + $_.Caption }";

async function listWindows() {
  return portsFromPnp(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PNP_QUERY], 8000));
}

/** Every USB serial adapter on this computer. Bluetooth serial ports are never listed. */
export async function listUsbSerialPorts() {
  let ports = [];
  try {
    if (process.platform === 'darwin') ports = await listMac();
    else if (process.platform === 'linux') ports = listLinux();
    else if (process.platform === 'win32') ports = await listWindows();
  } catch {}
  return ports.filter((p) => !/Bluetooth/i.test(p.path));
}
