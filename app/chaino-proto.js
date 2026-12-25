// Chaino RP2040 USB CDC binary protocol client over Browser Web Serial API.
// Matches host/firmware/rp_proto.h & host/firmware/chaino_proto.h.
import { crc32, decodeFrame, encodeFrame } from './cobs.js';
import { localizedError, message, errorDetail } from './i18n.js';

function serialNotice(key, ...args) {
  const notice = message(key, ...args);
  return { type: 'stdout', text: String(notice), notice, isStderr: true };
}

export const USB_VID_CHAINO = 0x2e8a;
export const USB_PID_CHAINO = 0xf05f;

export const PKT_HELLO = 0x01;
export const PKT_INFO = 0x02;
export const PKT_GET_HOSTLIST = 0x03;
export const PKT_HOSTLIST_CHUNK = 0x04;
export const PKT_STOP = 0x05;
export const PKT_UPLOAD_BEGIN = 0x06;
export const PKT_UPLOAD_CHUNK = 0x07;
export const PKT_UPLOAD_COMMIT = 0x08;
export const PKT_RUN = 0x09;
export const PKT_ERASE_SLOT = 0x0a;
export const PKT_BOOTSEL = 0x0b;
export const PKT_CHAIN_SCAN = 0x0c;
export const PKT_CHAIN_SET_ADDR = 0x0d;
export const PKT_MODULE_API = 0x0e;
export const PKT_ACK = 0x10;
export const PKT_NACK = 0x11;
export const PKT_STDOUT = 0x20;
export const PKT_STATUS = 0x21;
export const PKT_ERROR = 0x22;
export const PKT_CHAIN_RESULT = 0x23;

export const HELLO_FLAG_INFO_EXT = 0x01;
export const SLOT_FLAG_AUTORUN = 1;
export const CHUNK_DATA_MAX = 480;
export const MAX_FRAME_QUEUE = 256;
export const ERR_CLEANUP = 6;
export const ERR_LOCAL_CLEANUP = 7;

const decUtf8 = new TextDecoder('utf-8', { fatal: false });

export function stateName(code) {
  switch (code) {
    case 0: return 'IDLE';
    case 1: return 'RUNNING';
    case 2: return 'OOM';
    case 3: return 'ERROR';
    case 4: return 'SAFE';
    case 5: return 'SLAVE';
    case 6: return 'LOADING';
    case 7: return 'STOPPING';
    default: return String(code);
  }
}

export function errName(code) {
  switch (code) {
    case 1: return 'RUNTIME_ERROR';
    case 2: return 'STOPPED';
    case 3: return 'LOAD_OOM';
    case 4: return 'HARDFAULT';
    case 5: return 'UPLOAD_ERROR';
    case 6: return 'REMOTE_CLEANUP_FAILED';
    case 7: return 'LOCAL_CLEANUP_FAILED';
    default: return `ERR(${code})`;
  }
}

export function parseI2cAddr(spec) {
  const s = String(spec ?? '').trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(s) || Number(s) > 0xff) {
    throw localizedError('invalidAddress', s);
  }
  return Number(s);
}

export function validateChainAddrs(targetAddr, newAddr) {
  if (!Number.isInteger(targetAddr) || !Number.isInteger(newAddr)) {
    throw localizedError('integerAddress');
  }
  if (targetAddr !== 0 && (targetAddr < 0x08 || targetAddr > 0x77)) {
    throw localizedError('targetAddressRange', targetAddr.toString(16).toUpperCase());
  }
  if (newAddr < 0x08 || newAddr > 0x77) {
    throw localizedError('newAddressRange', newAddr.toString(16).toUpperCase());
  }
}

function u16le(b, o) {
  return b[o] | (b[o + 1] << 8);
}
function u32le(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function i8(v) {
  return v > 127 ? v - 256 : v;
}

function parseDiagnostics(d) {
  if (d.length < 72) return null;
  return {
    mem_used: u32le(d, 0),
    mem_peak: u32le(d, 4),
    largest_free: u32le(d, 8),
    pin_drops: u32le(d, 12),
    uart0_drops: u32le(d, 16),
    uart1_drops: u32le(d, 20),
    stdout_drops: u32le(d, 24),
    tx_errors: u32le(d, 28),
    stack0: u16le(d, 32),
    stack1: u16le(d, 34),
    pwm_mask: d[36],
    pio_mask: d[37],
    pio_words: d[38],
    last_error: d[39],
    owners: Array.from(d.subarray(40, 70)),
    local_warnings: d[70],
    remote_warnings: d[71],
  };
}

export function parseInfoPayload(p) {
  if (p.length < 44) throw localizedError('malformedPacket', 'INFO');
  const info = {
    sfc_format_ver: u16le(p, 0),
    state: stateName(p[2]),
    active_slot: i8(p[3]),
    vm_pool_bytes: u32le(p, 4),
    max_loadable_sfc_bytes: u32le(p, 8),
    slot_max_bytes: u32le(p, 12),
    host_api_hash: u32le(p, 16),
    fault_pc: u32le(p, 20),
    fault_lr: u32le(p, 24),
    board_id: decUtf8.decode(p.subarray(28, 44)),
    fw_version: '',
    diagnostics: null,
    host_id: null,
    chip: null,
    board: null,
    proto_ver: null,
    role: null,
    chain_addr: null,
    chain_addr_hex: null,
    saved_addr: null,
    saved_addr_hex: null,
  };

  const tail = p.subarray(44);
  const nul = tail.indexOf(0);
  if (nul >= 0) {
    info.fw_version = decUtf8.decode(tail.subarray(0, nul));
    const ext = tail.subarray(nul + 1);
    let pos = 0;
    let ok = true;
    const tmp = {};
    while (pos < ext.length) {
      if (pos + 2 > ext.length) { ok = false; break; }
      const tag = ext[pos];
      const tlen = ext[pos + 1];
      pos += 2;
      if (pos + tlen > ext.length) { ok = false; break; }
      const val = ext.subarray(pos, pos + tlen);
      pos += tlen;
      switch (tag) {
        case 0x01: tmp.host_id = decUtf8.decode(val); break;
        case 0x02: tmp.chip = decUtf8.decode(val); break;
        case 0x03: tmp.board = decUtf8.decode(val); break;
        case 0x04: if (tlen >= 1) tmp.proto_ver = val[0]; break;
        case 0x05: if (tlen >= 1) tmp.role = val[0] === 1 ? 'slave' : 'master'; break;
        case 0x06: if (tlen >= 1) tmp.chain_addr = val[0]; break;
        case 0x07: if (tlen >= 1) tmp.saved_addr = val[0]; break;
        case 0x08: tmp.diagnostics = parseDiagnostics(val); break;
      }
    }
    if (ok) {
      Object.assign(info, tmp);
      if (tmp.chain_addr != null) {
        info.chain_addr_hex = `0x${tmp.chain_addr.toString(16).toUpperCase().padStart(2, '0')}`;
      }
      if (tmp.saved_addr != null) {
        info.saved_addr_hex = `0x${tmp.saved_addr.toString(16).toUpperCase().padStart(2, '0')}`;
      }
    }
  } else {
    info.fw_version = decUtf8.decode(tail);
  }
  return info;
}

export function isWebSerialSupported() {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

// A disconnected USB device may never drain a pending write. Do not let an
// unresponsive stream block all subsequent openPort() calls.
async function closeStep(action) {
  let timer;
  try {
    await Promise.race([action(), new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
  } catch {} finally {
    clearTimeout(timer);
  }
}

export class WebSerialChaino {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.seq = 1;
    this.rxBytes = [];
    this.frameQueue = [];
    this.frameWaiters = [];
    this.readLoopDone = null;
    this.closing = null;
    this.stdoutDecoder = new TextDecoder();
    this.stdoutDropBaseline = 0;
    this.connected = false;
    this.holdAsync = false;
    this._activeReaders = 0;
    this.cleanupWarnings = [];
    this.lastUploadCleanupWarnings = [];
    this.onDisconnect = null;
    this.onAsyncEvent = null;
  }

  _nextSeq() {
    const s = this.seq;
    this.seq = (this.seq + 1) & 0xff;
    return s;
  }

  async requestAndOpen() {
    if (!isWebSerialSupported()) {
      throw localizedError('serialUnsupported');
    }
    const port = await navigator.serial.requestPort({
      filters: [{ usbVendorId: USB_VID_CHAINO, usbProductId: USB_PID_CHAINO }],
    });
    return this.openPort(port);
  }

  async autoReconnect() {
    if (!isWebSerialSupported()) return false;
    const ports = await navigator.serial.getPorts();
    const match = ports.find((p) => {
      const info = p.getInfo ? p.getInfo() : {};
      return info.usbVendorId === USB_VID_CHAINO && info.usbProductId === USB_PID_CHAINO;
    });
    if (!match) return false;
    try {
      await this.openPort(match);
      return true;
    } catch {
      return false;
    }
  }

  async openPort(port) {
    await this.close();
    await port.open({ baudRate: 115200, bufferSize: 8192 });
    this.port = port;
    try {
      // TinyUSB CDC requires DTR. Some virtual ports do not support signals.
      try { await port.setSignals({ dataTerminalReady: true, requestToSend: true }); } catch {}
      this.writer = port.writable.getWriter();
      this.reader = port.readable.getReader();
      this.connected = true;
      this.readLoopDone = this._readLoop();
      return true;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async close(reason = null) {
    if (this.closing) return this.closing;
    const { reader, writer, port, connected } = this;
    this.connected = false;
    this.holdAsync = false;
    this.reader = this.writer = this.port = null;
    this.rxBytes.length = this.frameQueue.length = 0;
    this.stdoutDecoder.decode();
    this.stdoutDropBaseline = 0;
    for (const waiter of this.frameWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(reason || localizedError('serialClosed'));
    }
    this.closing = (async () => {
      if (reader) await closeStep(() => reader.cancel());
      try { reader?.releaseLock(); } catch {}
      if (writer) await closeStep(() => reason && writer.abort ? writer.abort(reason) : writer.close());
      try { writer?.releaseLock(); } catch {}
      if (port) await closeStep(() => port.close());
    })();
    try {
      if (connected && reason) this.onDisconnect?.(reason);
      await this.closing;
    } finally {
      this.closing = null;
    }
  }

  async _readLoop() {
    const reader = this.reader;
    try {
      while (this.connected && reader === this.reader) {
        const { value, done } = await reader.read();
        if (reader !== this.reader) return;
        if (done) {
          await this.close(localizedError('serialEnded'));
          return;
        }
        if (!value || value.length === 0) continue;
        for (let i = 0; i < value.length; i++) {
          const b = value[i];
          if (b === 0x00) {
            if (this.rxBytes.length > 0) {
              const raw = new Uint8Array(this.rxBytes);
              this.rxBytes.length = 0;
              try {
                const frame = decodeFrame(raw);
                this._pushFrame(frame);
              } catch {
                // Ignore corrupted/partial frame like proto.rs
              }
            }
          } else {
            this.rxBytes.push(b);
            if (this.rxBytes.length > 2048) this.rxBytes.length = 0;
          }
        }
      }
    } catch (err) {
      if (reader === this.reader) {
        await this.close(localizedError('serialLost', err.message || err));
      }
    }
  }

  _isAsyncPacket(pktType) {
    return pktType === PKT_STDOUT || pktType === PKT_STATUS || pktType === PKT_ERROR;
  }

  _pushFrame(frame) {
    if (this.frameWaiters.length > 0) {
      const w = this.frameWaiters.shift();
      clearTimeout(w.timer);
      w.resolve(frame);
      return;
    }
    if (
      this._activeReaders === 0 &&
      !this.holdAsync &&
      typeof this.onAsyncEvent === 'function' &&
      this._isAsyncPacket(frame.pktType)
    ) {
      const deferDrop = frame.pktType === PKT_STDOUT && this.stdoutDropBaseline > 0;
      this._dispatchAsync(frame, null, deferDrop);
      return;
    }
    if (this.frameQueue.length >= MAX_FRAME_QUEUE) {
      const dropIdx = this.frameQueue.findIndex((f) => this._isAsyncPacket(f.pktType));
      this.frameQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
    }
    this.frameQueue.push(frame);
  }

  drainIdleAsync() {
    if (this._activeReaders > 0 || this.holdAsync || typeof this.onAsyncEvent !== 'function') return;
    const kept = [];
    for (const frame of this.frameQueue) {
      if (this._isAsyncPacket(frame.pktType)) {
        const deferDrop = frame.pktType === PKT_STDOUT && this.stdoutDropBaseline > 0;
        this._dispatchAsync(frame, null, deferDrop);
      } else {
        kept.push(frame);
      }
    }
    this.frameQueue = kept;
  }

  async _recvFrame(timeoutMs) {
    if (this.frameQueue.length > 0) return this.frameQueue.shift();
    if (!this.connected) throw localizedError('notConnected');
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const idx = this.frameWaiters.indexOf(waiter);
        if (idx >= 0) this.frameWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      this.frameWaiters.push(waiter);
    });
  }

  async send(pktType, payload = new Uint8Array(0)) {
    if (!this.connected || !this.writer) throw localizedError('notConnected');
    const seq = this._nextSeq();
    const frame = encodeFrame(pktType, seq, payload);
    await this.writer.write(frame);
    return seq;
  }

  _flushStdout(cb) {
    const text = this.stdoutDecoder.decode();
    if (text) (cb || this.onAsyncEvent)?.({ type: 'stdout', text, isStderr: false });
  }

  _warnStdoutDrop(cb) {
    (cb || this.onAsyncEvent)?.(serialNotice('dropped'));
  }

  _dispatchAsync(frame, cb, deferDrop = false) {
    const { pktType, payload } = frame;
    if (pktType === PKT_STDOUT && payload.length > 0) {
      // The flag reports a counter change, not the position of the missing bytes.
      // Bytes already queued may still complete a UTF-8 character.
      const emit = cb || this.onAsyncEvent;
      this.stdoutDropBaseline = 0;
      if ((payload[0] & 1) && !deferDrop) this._warnStdoutDrop(cb);
      const text = this.stdoutDecoder.decode(payload.subarray(1), { stream: true });
      if (text) emit?.({ type: 'stdout', text, isStderr: false });
    } else if (pktType === PKT_ERROR && payload.length > 0) {
      this._flushStdout(cb);
      const code = payload[0];
      const message = decUtf8.decode(payload.subarray(1));
      if (code === ERR_CLEANUP || code === ERR_LOCAL_CLEANUP) {
        this.cleanupWarnings.push(message);
      }
      const ev = { type: 'error', code, kind: errName(code), message };
      if (cb) cb(ev);
      else if (this.onAsyncEvent) this.onAsyncEvent(ev);
    } else if (pktType === PKT_STATUS && payload.length >= 10) {
      if (stateName(payload[0]) !== 'RUNNING') this._flushStdout(cb);
      const ev = {
        type: 'status',
        state: stateName(payload[0]),
        slot: i8(payload[1]),
        mem_used: u32le(payload, 2),
        mem_peak: u32le(payload, 6),
        message: decUtf8.decode(payload.subarray(10)),
      };
      if (cb) cb(ev);
      else if (this.onAsyncEvent) this.onAsyncEvent(ev);
    }
  }

  async waitFor(expectTypes, seq, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    this._activeReaders++;
    try {
      while (true) {
        const rem = Math.max(50, deadline - performance.now());
        if (performance.now() >= deadline) {
          throw localizedError('responseTimeout', expectTypes.join(','));
        }
        const frame = await this._recvFrame(rem);
        if (!frame) {
          throw localizedError('responseTimeout', expectTypes.join(','));
        }
        if (expectTypes.includes(frame.pktType) && (seq == null || frame.seq === seq)) {
          return frame;
        }
        this._dispatchAsync(frame, null);
      }
    } finally {
      this._activeReaders--;
    }
  }

  async hello(ext = true) {
    const payload = ext ? new Uint8Array([HELLO_FLAG_INFO_EXT]) : new Uint8Array(0);
    const seq = await this.send(PKT_HELLO, payload);
    const fr = await this.waitFor([PKT_INFO], seq, 3000);
    const info = parseInfoPayload(fr.payload);
    this.stdoutDropBaseline = info.diagnostics?.stdout_drops ?? 0;
    return info;
  }

  async verifyChainoTarget() {
    const info = await this.hello(true);
    if (info.host_id && info.host_id !== 'chaino' && info.host_id !== 'rp2040') {
      throw localizedError('wrongHost', info.host_id);
    }
    return info;
  }

  async moduleApi(addr = null) {
    const payload = addr != null ? new Uint8Array([addr & 0xff]) : new Uint8Array(0);
    const seq = await this.send(PKT_MODULE_API, payload);
    const fr = await this.waitFor([PKT_MODULE_API, PKT_NACK], seq, 3000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'module API unavailable';
      throw new Error(msg);
    }
    return decUtf8.decode(fr.payload);
  }

  async getHostlist() {
    const seq = await this.send(PKT_GET_HOSTLIST);
    let buf = null;
    let total = null;
    let received = 0;
    while (true) {
      const fr = await this.waitFor([PKT_HOSTLIST_CHUNK], seq, 3000);
      const p = fr.payload;
      if (p.length < 4) throw localizedError('malformedPacket', 'HOSTLIST_CHUNK');
      const off = u16le(p, 0);
      const tot = u16le(p, 2);
      const data = p.subarray(4);
      if (total == null) {
        total = tot;
        buf = new Uint8Array(tot);
      }
      if (tot !== total || off !== received || off + data.length > total || (!data.length && total)) {
        throw localizedError('badHostlist');
      }
      buf.set(data, off);
      received += data.length;
      if (received === total) return decUtf8.decode(buf);
    }
  }

  async chainScan() {
    const seq = await this.send(PKT_CHAIN_SCAN);
    const fr = await this.waitFor([PKT_CHAIN_RESULT, PKT_NACK], seq, 6000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('scanRejected', msg);
    }
    const p = fr.payload;
    if (p.length === 0) return { nodes: [], total: 0, truncated: false };
    const count = p[0];
    let pos = 1;
    const nodes = [];
    for (let i = 0; i < count; i++) {
      if (pos + 2 > p.length) break;
      const addr = p[pos];
      const wlen = p[pos + 1];
      pos += 2;
      const end = Math.min(pos + wlen, p.length);
      const who = decUtf8.decode(p.subarray(pos, end));
      pos = end;
      nodes.push({
        addr,
        addr_hex: `0x${addr.toString(16).toUpperCase().padStart(2, '0')}`,
        who,
      });
    }
    const total = pos < p.length ? Math.max(p[pos], nodes.length) : nodes.length;
    return { nodes, total, truncated: total > nodes.length };
  }

  async chainSetAddr(targetAddr, newAddr) {
    validateChainAddrs(targetAddr, newAddr);
    const seq = await this.send(PKT_CHAIN_SET_ADDR, new Uint8Array([targetAddr, newAddr]));
    const fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('addressRejected', msg);
    }
    return fr.payload.length >= 2 ? fr.payload[1] : newAddr;
  }

  async stop() {
    this.cleanupWarnings = [];
    const seq = await this.send(PKT_STOP);
    const fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 4000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('stopRejected', msg);
    }
    return [...this.cleanupWarnings];
  }

  async erase(slot = -1) {
    const seq = await this.send(PKT_ERASE_SLOT, new Uint8Array([slot & 0xff]));
    const fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('eraseRejected', msg);
    }
  }

  async bootsel() {
    const seq = await this.send(PKT_BOOTSEL);
    const fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 1500);
    if (fr.pktType === PKT_NACK) {
      throw localizedError('bootselRejected', decUtf8.decode(fr.payload.subarray(2)));
    }
  }

  async uploadSfc(sfcBytes, sfcVer, autorun = true, stopState = null, onProgress = null) {
    this.cleanupWarnings = [];
    this.lastUploadCleanupWarnings = [];
    if (stopState?.requested) throw localizedError('uploadCancelled');
    const totalBytes = sfcBytes.length;
    const reportProgress = (sentBytes) => {
      if (typeof onProgress === 'function') {
        const pct = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 100;
        onProgress({ sentBytes, totalBytes, pct });
      }
    };
    const checksum = crc32(sfcBytes);
    const flags = autorun ? SLOT_FLAG_AUTORUN : 0;
    const begin = new Uint8Array(12);
    const dv = new DataView(begin.buffer);
    dv.setUint32(0, sfcBytes.length, true);
    dv.setUint32(4, checksum, true);
    dv.setUint16(8, sfcVer, true);
    dv.setUint16(10, flags, true);

    let seq = await this.send(PKT_UPLOAD_BEGIN, begin);
    let fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
    if (this.cleanupWarnings.length) {
      this.lastUploadCleanupWarnings.push(...this.cleanupWarnings.splice(0));
    }
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('beginRejected', msg);
    }
    reportProgress(0);

    let off = 0;
    // Check cancellation after each ACK, including the last one before COMMIT.
    while (true) {
      if (stopState && stopState.requested) {
        try {
          const w = await this.stop();
          this.lastUploadCleanupWarnings.push(...w);
        } catch {}
        throw localizedError('uploadStopped');
      }
      if (off === sfcBytes.length) break;
      const end = Math.min(off + CHUNK_DATA_MAX, sfcBytes.length);
      const chunk = new Uint8Array(4 + (end - off));
      new DataView(chunk.buffer).setUint32(0, off, true);
      chunk.set(sfcBytes.subarray(off, end), 4);
      seq = await this.send(PKT_UPLOAD_CHUNK, chunk);
      fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
      if (this.cleanupWarnings.length) {
        this.lastUploadCleanupWarnings.push(...this.cleanupWarnings.splice(0));
      }
      if (fr.pktType === PKT_NACK) {
        const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'failed';
        throw localizedError('chunkFailed', off, msg);
      }
      off = end;
      reportProgress(off);
    }

    seq = await this.send(PKT_UPLOAD_COMMIT);
    fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
    if (this.cleanupWarnings.length) {
      this.lastUploadCleanupWarnings.push(...this.cleanupWarnings.splice(0));
    }
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'failed';
      throw localizedError('commitFailed', msg);
    }
    reportProgress(totalBytes);
    return fr.payload.length >= 2 ? fr.payload[1] : 0;
  }

  async runSlot(slot) {
    const seq = await this.send(PKT_RUN, new Uint8Array([slot & 0xff]));
    const fr = await this.waitFor([PKT_ACK, PKT_NACK], seq, 5000);
    if (fr.pktType === PKT_NACK) {
      const msg = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
      throw localizedError('runRejected', msg);
    }
    return fr.payload.length >= 2 ? fr.payload[1] : 0;
  }

  async monitorUntilIdle(stopState, onEvent) {
    this.cleanupWarnings = [];
    let done = false;
    let rc = 0;
    let stopSent = false;
    let stopSeq = null;
    let stopAck = false;
    let stopDeadline = 0;
    let dropCheck = null;
    let lastRx = performance.now();
    let probeSeq = null;
    let terminalInfo = null;
    const terminal = state => ['IDLE', 'ERROR', 'OOM', 'SAFE'].includes(state);
    const drainMs = 500;

    this._activeReaders++;
    try {
      while (true) {
        if (dropCheck && performance.now() >= dropCheck.deadline) {
          this._warnStdoutDrop(onEvent);
          dropCheck = null;
        }
        const quiet = performance.now() - lastRx;
        if (!dropCheck) {
          if (done && (!stopSent || stopAck || quiet >= drainMs)) break;
          // INFO is sent ahead of buffered output. Prefer the real final STATUS
          // and wait for a quiet interval before falling back to diagnostics.
          if (!done && (terminalInfo || stopAck) && quiet >= drainMs && !this.frameQueue.length) {
            const diag = terminalInfo?.diagnostics;
            if ((terminalInfo && terminalInfo.state !== 'IDLE') || (diag?.last_error && diag.last_error !== 2)) rc = 1;
            else if (rc !== 1 && (diag?.last_error === 2 || stopSent)) rc = 2;
            else if (!rc && (diag?.local_warnings || diag?.remote_warnings)) rc = 3;
            break;
          }
        }
        if (!done && !terminalInfo && stopState?.requested && !stopSent) {
          stopSent = true;
          stopDeadline = performance.now() + 2500;
          onEvent(serialNotice('sendingStop'));
          try {
            stopSeq = await this.send(PKT_STOP);
          } catch (e) {
            onEvent(serialNotice('stopFailed', errorDetail(e)));
            rc = 1;
            break;
          }
        }

        if (stopSent && !stopAck && !done && !terminalInfo) {
          if (performance.now() >= stopDeadline) {
            onEvent(serialNotice('stopTimeout'));
            rc = 1;
            break;
          }
        }

        let fr;
        try {
          // Keep a single receiver. A timeout or a missing INFO is never EOF.
          if (!done && !terminalInfo && !stopAck && !dropCheck && quiet >= 2000 && !this.frameQueue.length) {
            probeSeq = await this.send(PKT_HELLO, Uint8Array.of(HELLO_FLAG_INFO_EXT));
            lastRx = performance.now();
          }
          fr = await this._recvFrame(80);
        } catch (e) {
          onEvent(serialNotice('commError', errorDetail(e)));
          rc = 1;
          break;
        }
        if (!fr) continue;
        lastRx = performance.now();
        if (probeSeq !== null && fr.pktType === PKT_INFO && fr.seq === probeSeq) {
          probeSeq = null;
          try {
            const info = parseInfoPayload(fr.payload);
            if (terminal(info.state)) terminalInfo = info;
          } catch { /* A malformed probe cannot confirm termination. */ }
          continue;
        }

        if (dropCheck && fr.pktType === PKT_INFO && fr.seq === dropCheck.seq) {
          let drops;
          try { drops = parseInfoPayload(fr.payload).diagnostics?.stdout_drops; } catch {}
          if (drops !== dropCheck.baseline) this._warnStdoutDrop(onEvent);
          dropCheck = null;
          continue;
        }
        // Offline autorun can leave an unreported loss count. Only the first
        // STDOUT after HELLO is ambiguous. Keep receiving STOP and STATUS here.
        if (fr.pktType === PKT_STDOUT && (fr.payload[0] & 1) && this.stdoutDropBaseline) {
          const baseline = this.stdoutDropBaseline;
          this._dispatchAsync(fr, onEvent, true);
          try {
            const seq = await this.send(PKT_HELLO, Uint8Array.of(HELLO_FLAG_INFO_EXT));
            dropCheck = { seq, baseline, deadline: performance.now() + 500 };
          } catch {
            this._warnStdoutDrop(onEvent);
          }
          continue;
        }

        if (fr.pktType === PKT_ACK && fr.payload.length > 0 && fr.payload[0] === PKT_STOP) {
          if (stopSent && stopSeq === fr.seq) stopAck = true;
          continue;
        }
        if (fr.pktType === PKT_NACK && fr.payload.length > 0 && fr.payload[0] === PKT_STOP) {
          if (stopSeq === fr.seq) {
            const reason = fr.payload.length > 2 ? decUtf8.decode(fr.payload.subarray(2)) : 'rejected';
            onEvent(serialNotice('stopRefused', reason));
            rc = 1;
            break;
          }
        }

        if (fr.pktType === PKT_ERROR && fr.payload.length) {
          const code = fr.payload[0];
          if (code === 2 && rc !== 1) rc = 2;
          else if (code !== ERR_CLEANUP && code !== ERR_LOCAL_CLEANUP) rc = 1;
        }
        if (fr.pktType === PKT_STATUS && fr.payload.length >= 10) {
          const st = stateName(fr.payload[0]);
          const msg = decUtf8.decode(fr.payload.subarray(10));
          if (terminal(st) && ['finished', 'stopped', 'error'].includes(msg)) {
            done = true;
            if (msg === 'error' || st !== 'IDLE') rc = 1;
            else if (msg === 'stopped' && rc !== 1) rc = 2;
          }
        }

        this._dispatchAsync(fr, onEvent);
      }

      this._flushStdout(onEvent);
      if (rc === 0 && this.cleanupWarnings.length > 0) rc = 3;
      return { exitCode: rc, cleanupWarnings: [...this.cleanupWarnings] };
    } finally {
      this._activeReaders--;
    }
  }
}
