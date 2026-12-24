// COBS framing & IEEE CRC-32 matching host/firmware/rp_proto.h

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function cobsEncode(data) {
  const out = [];
  let codeIdx = 0;
  out.push(0);
  let code = 1;
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === 0) {
      out[codeIdx] = code;
      code = 1;
      codeIdx = out.length;
      out.push(0);
    } else {
      out.push(b);
      code++;
      if (code === 0xff) {
        out[codeIdx] = code;
        code = 1;
        codeIdx = out.length;
        out.push(0);
      }
    }
  }
  out[codeIdx] = code;
  return new Uint8Array(out);
}

export function cobsDecode(data) {
  if (!data || data.length === 0) throw new Error('empty COBS frame');
  const out = [];
  let i = 0;
  const n = data.length;
  while (i < n) {
    const code = data[i++];
    if (code === 0 || i + (code - 1) > n) {
      throw new Error('malformed COBS frame');
    }
    const span = code - 1;
    for (let j = 0; j < span; j++) out.push(data[i++]);
    if (code < 0xff && i < n) out.push(0);
  }
  return new Uint8Array(out);
}

export function encodeFrame(pktType, seq, payload = new Uint8Array(0)) {
  const plen = payload.length;
  const raw = new Uint8Array(8 + plen);
  raw[0] = pktType & 0xff;
  raw[1] = seq & 0xff;
  raw[2] = plen & 0xff;
  raw[3] = (plen >>> 8) & 0xff;
  raw.set(payload, 4);
  const crc = crc32(raw.subarray(0, 4 + plen));
  raw[4 + plen] = crc & 0xff;
  raw[5 + plen] = (crc >>> 8) & 0xff;
  raw[6 + plen] = (crc >>> 16) & 0xff;
  raw[7 + plen] = (crc >>> 24) & 0xff;

  const enc = cobsEncode(raw);
  const framed = new Uint8Array(enc.length + 1);
  framed.set(enc, 0);
  framed[enc.length] = 0x00;
  return framed;
}

export function decodeFrame(cobsBytes) {
  const raw = cobsDecode(cobsBytes);
  if (raw.length < 8) throw new Error('short frame');
  const pktType = raw[0];
  const seq = raw[1];
  const plen = raw[2] | (raw[3] << 8);
  if (plen + 8 !== raw.length) throw new Error('frame length mismatch');
  const gotCrc =
    (raw[4 + plen] |
      (raw[5 + plen] << 8) |
      (raw[6 + plen] << 16) |
      (raw[7 + plen] << 24)) >>>
    0;
  const calcCrc = crc32(raw.subarray(0, 4 + plen));
  if (gotCrc !== calcCrc) {
    throw new Error(
      `frame CRC mismatch (got 0x${gotCrc.toString(16).toUpperCase()}, calc 0x${calcCrc.toString(16).toUpperCase()})`,
    );
  }
  return {
    pktType,
    seq,
    payload: raw.slice(4, 4 + plen),
  };
}
