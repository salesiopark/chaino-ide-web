// Web Worker running the Emscripten WASM Chaino Simulator (Pico or OLED).
/* global self, importScripts, createChainoSim */
'use strict';

let currentBoard = null;
let mod = null;

self.simPinQueue = [];
self.simPinInputs = Object.create(null);
self.simAdcRaw = Object.create(null);

self.onSimStdout = function (text, isStderr) {
  self.postMessage({ type: 'stdout', text, isStderr: !!isStderr });
};

self.onSimOled = function (fbBytes, power, invert, rot180, contrast) {
  self.postMessage(
    { type: 'oled', fb: fbBytes.buffer, power, invert, rot180, contrast },
    [fbBytes.buffer],
  );
};

self.onSimGpio = function (pin, val) {
  self.postMessage({ type: 'gpio', pin, val });
};

self.onSimGpioMode = function (pin, mode, val) {
  self.postMessage({ type: 'gpio_mode', pin, mode, val });
};

self.onSimPwm = function (pin, active, duty, hz) {
  self.postMessage({ type: 'pwm', pin, active, duty, hz });
};

self.onSimTone = function (pin, active, hz) {
  self.postMessage({ type: 'tone', pin, active, hz });
};

self.onSimNeopixel = function (pin, count, rgbBytes) {
  self.postMessage(
    { type: 'neopixel', pin, count, rgb: rgbBytes.buffer },
    rgbBytes.buffer && rgbBytes.byteLength ? [rgbBytes.buffer] : [],
  );
};

self.onSimMem = function (used, peak) {
  self.postMessage({ type: 'mem', used, peak });
};

async function ensureSim(board) {
  if (mod && currentBoard === board) return mod;
  const name = board === 'oled' ? 'sim-oled' : 'sim-pico';
  importScripts(`../wasm/${name}.js`);
  mod = await createChainoSim({
    locateFile(p) {
      return `../wasm/${p}`;
    },
  });
  const rc = mod._sim_init();
  if (rc !== 0) {
    throw new Error(`Simulator initialization failed (rc=${rc})`);
  }
  currentBoard = board;
  return mod;
}

self.onmessage = async function (ev) {
  const msg = ev.data || {};
  if (msg.type === 'stop') {
    if (mod && mod._sim_request_stop) {
      mod._sim_request_stop();
    }
    return;
  }

  if (msg.type === 'pin_input') {
    const pin = msg.pin | 0;
    const level = msg.level ? 1 : 0;
    if (pin >= 0 && pin < 30) {
      self.simPinInputs[pin] = level;
      self.simPinQueue.push((pin << 1) | level);
    }
    return;
  }

  if (msg.type === 'pin_pulse') {
    const pin = msg.pin | 0;
    const activeLevel = msg.activeLevel ? 1 : 0;
    const idleLevel = activeLevel ? 0 : 1;
    if (pin >= 0 && pin < 30) {
      self.simPinInputs[pin] = idleLevel;
      self.simPinQueue.push((pin << 1) | activeLevel);
      self.simPinQueue.push((pin << 1) | idleLevel);
    }
    return;
  }

  if (msg.type === 'adc') {
    const pin = msg.pin | 0;
    if (pin >= 26 && pin <= 29) {
      if (msg.raw == null) {
        delete self.simAdcRaw[pin];
      } else {
        const raw = Math.max(0, Math.min(4095, Math.round(Number(msg.raw))));
        self.simAdcRaw[pin] = raw;
      }
    }
    return;
  }

  if (msg.type === 'run') {
    const board = msg.board === 'oled' ? 'oled' : 'pico';
    self.simPinQueue.length = 0;
    self.simPinInputs = Object.assign(Object.create(null), msg.pinInputs || {});
    self.simAdcRaw = Object.assign(Object.create(null), msg.adcRaw || {});
    try {
      const m = await ensureSim(board);
      const sfc = new Uint8Array(msg.sfc);
      const ptr = m._malloc(sfc.length);
      m.HEAPU8.set(sfc, ptr);
      const poolBytes = m._sim_get_pool_bytes ? m._sim_get_pool_bytes() : 207 * 1024;
      self.postMessage({
        type: 'started',
        board,
        poolBytes,
      });
      let exitCode = 0;
      try {
        exitCode = await m.ccall('sim_run_sfc', 'number', ['number', 'number'], [ptr, sfc.length], {
          async: true,
        });
      } finally {
        m._free(ptr);
      }
      self.postMessage({ type: 'done', exitCode });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
    }
  }
};
