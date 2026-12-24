// Pure-WASM loader & JS wrapper for wasm/chaino-compiler.wasm (zero wasm-bindgen).

const enc = new TextEncoder();
const dec = new TextDecoder();

let instancePromise = null;
export let compilerInfo = null;

async function loadCompiler() {
  const response = await fetch(new URL('../wasm/chaino-compiler.wasm', import.meta.url));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A static host may serve .wasm as application/octet-stream.
  const mime = response.headers.get('Content-Type')?.trim().toLowerCase();
  const result = typeof WebAssembly.instantiateStreaming === 'function' && mime === 'application/wasm'
    ? await WebAssembly.instantiateStreaming(response, {})
    : await WebAssembly.instantiate(await response.arrayBuffer(), {});
  const wasm = result.instance.exports;
  // The loaded module is authoritative, even with an older cached WASM.
  if (wasm.wasm_build_info) {
    wasm.wasm_build_info();
    compilerInfo = readJsonResult(wasm);
  }
  return wasm;
}

export function initCompiler() {
  if (!instancePromise) {
    instancePromise = loadCompiler().catch(error => {
      instancePromise = null;
      throw error;
    });
  }
  return instancePromise;
}

function writeBytes(wasm, bytes) {
  const ptr = wasm.wasm_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function readJsonResult(wasm) {
  const jPtr = wasm.wasm_last_json_ptr();
  const jLen = wasm.wasm_last_json_len();
  const jsonText = dec.decode(new Uint8Array(wasm.memory.buffer, jPtr, jLen));
  return JSON.parse(jsonText);
}

function readResult(wasm) {
  const meta = readJsonResult(wasm);
  const bPtr = wasm.wasm_last_bin_ptr();
  const bLen = wasm.wasm_last_bin_len();
  const bin = bLen > 0 ? new Uint8Array(wasm.memory.buffer, bPtr, bLen).slice() : new Uint8Array(0);
  return { meta, bin };
}

export async function inspectConfig({ files }) {
  const wasm = await initCompiler();
  // Match the compiler's root path normalization without serializing library sources.
  const config = {};
  for (const key of Object.keys(files)) {
    if (/^[\\/]*config\.sfon$/.test(key)) config[key] = files[key];
  }
  const reqBytes = enc.encode(JSON.stringify({ files: config }));
  const { ptr, len } = writeBytes(wasm, reqBytes);
  try {
    wasm.wasm_inspect_config(ptr, len);
  } finally {
    wasm.wasm_free(ptr, len);
  }
  return readJsonResult(wasm);
}

export async function compileProject({ entry, hostlist, deviceApi = null, files }) {
  const wasm = await initCompiler();
  const reqBytes = enc.encode(
    JSON.stringify({
      entry,
      hostlist,
      device_api: deviceApi || null,
      files,
    }),
  );
  const { ptr, len } = writeBytes(wasm, reqBytes);
  try {
    wasm.wasm_compile(ptr, len);
  } finally {
    wasm.wasm_free(ptr, len);
  }
  const { meta, bin } = readResult(wasm);
  return { ...meta, sfcBytes: bin };
}

export async function usesLocalOled({ entry, hostlistOled, files }) {
  const wasm = await initCompiler();
  const reqBytes = enc.encode(
    JSON.stringify({
      entry,
      hostlist_oled: hostlistOled,
      files,
    }),
  );
  const { ptr, len } = writeBytes(wasm, reqBytes);
  try {
    return wasm.wasm_uses_local_oled(ptr, len) === 1;
  } finally {
    wasm.wasm_free(ptr, len);
  }
}

export async function detectCustomBoard({ hostlistPico = '', hostlistOled = '', files }) {
  const wasm = await initCompiler();
  const reqBytes = enc.encode(
    JSON.stringify({
      hostlist_pico: hostlistPico,
      hostlist_oled: hostlistOled,
      files,
    }),
  );
  const { ptr, len } = writeBytes(wasm, reqBytes);
  try {
    wasm.wasm_detect_custom_board(ptr, len);
  } finally {
    wasm.wasm_free(ptr, len);
  }
  return readJsonResult(wasm);
}

export async function buildCustomFirmware({ hostlistPico, hostlistOled, files, baseUf2Bytes }) {
  const wasm = await initCompiler();
  const reqBytes = enc.encode(
    JSON.stringify({
      hostlist_pico: hostlistPico,
      hostlist_oled: hostlistOled,
      files,
    }),
  );
  const reqBuf = writeBytes(wasm, reqBytes);
  const uf2Buf = writeBytes(wasm, baseUf2Bytes);
  try {
    wasm.wasm_build_custom_firmware(reqBuf.ptr, reqBuf.len, uf2Buf.ptr, uf2Buf.len);
  } finally {
    wasm.wasm_free(reqBuf.ptr, reqBuf.len);
    wasm.wasm_free(uf2Buf.ptr, uf2Buf.len);
  }
  const { meta, bin } = readResult(wasm);
  return { ...meta, uf2Bytes: bin };
}
