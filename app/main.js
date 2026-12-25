import { t, localizedError, errorDetail, message, language, selectLanguage, localizeDiagnostic, diagnostic } from './i18n.js';
// Sofia Chaino Web IDE — Main controller for GitHub Pages static web app.
import { crc32 } from './cobs.js';
import {
  ERR_CLEANUP,
  ERR_LOCAL_CLEANUP,
  WebSerialChaino,
  isWebSerialSupported,
  parseI2cAddr,
} from './chaino-proto.js';
import {
  buildCustomFirmware,
  compilerInfo,
  compileProject,
  detectCustomBoard,
  initCompiler,
  inspectConfig,
  usesLocalOled,
} from './compiler.js';
import { CodeEditor } from './editor.js';
import { Workspace, isLocalFolderSupported, writeFileHandle } from './workspace.js';

const $ = (id) => document.getElementById(id);

const LAYOUT_STORAGE_KEY = 'chaino.web.layout.v1';
const DEFAULT_LAYOUT = Object.freeze({
  sidebarOpen: true,
  panelOpen: true,
  simOpen: true,
  sidebarWidth: 248,
  panelHeight: 195,
  simWidth: 300,
});

const MAX_OUTPUT_CHARS = 120000;
const MAX_OUTPUT_NODES = 600;

const LIB_ALIASES = Object.freeze({
  neopixel: 'np',
  servo: 'sv',
  ultrasonic: 'us',
  dht: 'dht',
  mpu6050: 'imu',
});

const DEFAULT_ADC_RAW = Object.freeze({
  26: 2048,
  27: 1024,
  28: 4095,
  29: 3072,
});

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const state = {
  hostlistPico: '',
  hostlistOled: '',
  examples: [],
  libsMeta: [],
  libsFiles: {},
  docs: [],
  stdlibApi: null,
  langConfig: null,
  activeFile: null,
  activeDocId: null,
  activeSideView: 'files',
  openTabs: [],
  running: false,
  runMode: null, // 'sim' | 'board'
  stopState: null,
  simWorker: null,
  simWorkerBoard: null,
  simWorkerBusy: false,
  simKillTimer: null,
  simPoolBytes: 207 * 1024,
  simPinModes: new Map(), // pin -> { mode, val }
  simPinOverrides: Object.create(null),
  simAdcOverrides: Object.create(null),
  simPwmMap: new Map(), // pin -> { duty, hz }
  simToneMap: new Map(), // pin -> hz
  simAudioEnabled: false,
  serial: new WebSerialChaino(),
  serialBusy: false,
  boardInfo: null,
  boardMem: null, // { used, peak, total }
  deviceApi: null,
  lastScan: null,
  lastCustomUf2: null, // { filename, bytes, apiFilename, apiJson, moduleName, board }
  gpioMap: new Map(),
  layout: { ...DEFAULT_LAYOUT },
};

const ws = new Workspace();
let editor = null;
let lastModalFocus = null;

// ---------------- Web Audio Simulator Buzzer ----------------

let audioCtx = null;
let buzzerOsc = null;
let buzzerGain = null;

function ensureAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function playSimBuzzer(hz) {
  if (!state.simAudioEnabled || !(hz >= 20 && hz <= 20000)) {
    stopSimBuzzer();
    return;
  }
  const ctx = ensureAudioCtx();
  if (!ctx) return;
  if (!buzzerOsc) {
    buzzerOsc = ctx.createOscillator();
    buzzerGain = ctx.createGain();
    buzzerOsc.type = 'square';
    buzzerGain.gain.value = 0.035;
    buzzerOsc.connect(buzzerGain);
    buzzerGain.connect(ctx.destination);
    buzzerOsc.start();
  }
  buzzerOsc.frequency.setValueAtTime(hz, ctx.currentTime);
}

function stopSimBuzzer() {
  if (buzzerOsc) {
    try { buzzerOsc.stop(); } catch {}
    try { buzzerOsc.disconnect(); } catch {}
    buzzerOsc = null;
  }
  if (buzzerGain) {
    try { buzzerGain.disconnect(); } catch {}
    buzzerGain = null;
  }
}

function hzToNoteLabel(hz) {
  if (!(hz > 0)) return '';
  const midi = Math.round(69 + 12 * Math.log2(hz / 440));
  if (midi < 12 || midi > 127) return '';
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const oct = Math.floor(midi / 12) - 1;
  return `${name}${oct}`;
}

// ---------------- Output & Diagnostics ----------------

const outState = {
  lastStream: null,
  lastTextNode: null,
  totalChars: 0,
  autoScroll: true,
  scrollRaf: 0,
};

const ERR_LOC_RE = /([A-Za-z0-9_./-]+\.(?:sf|sfon|api)):(\d+)/g;

function scheduleOutputScroll() {
  if (!outState.autoScroll || outState.scrollRaf) return;
  outState.scrollRaf = requestAnimationFrame(() => {
    outState.scrollRaf = 0;
    if (!outState.autoScroll) return;
    const wrap = $('output-wrap');
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
  });
}

function trimOutputRing(pre) {
  while (
    (outState.totalChars > MAX_OUTPUT_CHARS || pre.childNodes.length > MAX_OUTPUT_NODES) &&
    pre.firstChild
  ) {
    const first = pre.firstChild;
    if (pre.childNodes.length === 1 && first.firstChild && first.firstChild.nodeType === 3) {
      const tn = first.firstChild;
      const keepFrom = Math.max(0, tn.data.length - Math.floor(MAX_OUTPUT_CHARS * 0.75));
      const nlIdx = tn.data.indexOf('\n', keepFrom);
      const cut = nlIdx >= 0 && nlIdx < tn.data.length - 1 ? nlIdx + 1 : keepFrom;
      tn.data = t('olderOutput', tn.data.slice(cut));
      outState.totalChars = tn.data.length;
      break;
    }
    const len = first.textContent ? first.textContent.length : 0;
    if (outState.lastTextNode && first.contains(outState.lastTextNode)) {
      outState.lastTextNode = null;
      outState.lastStream = null;
    }
    pre.removeChild(first);
    outState.totalChars = Math.max(0, outState.totalChars - len);
  }
}

const outputMessages = new WeakMap();

function appendOutput(text, stream = 'stdout') {
  if (!text) return;
  const str = String(text);
  const pre = $('output');
  const cls = stream === 'stderr' ? 'out-err' : stream === 'info' ? 'out-info' : 'out-std';

  ERR_LOC_RE.lastIndex = 0;
  if (stream === 'stderr' && ERR_LOC_RE.test(str)) {
    ERR_LOC_RE.lastIndex = 0;
    const span = document.createElement('span');
    span.className = cls;
    let last = 0;
    let m;
    while ((m = ERR_LOC_RE.exec(str))) {
      if (m.index > last) {
        span.appendChild(document.createTextNode(str.slice(last, m.index)));
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'out-loc-link';
      btn.dataset.file = m[1];
      btn.dataset.line = m[2];
      btn.title = t('goLine', m[1], m[2]);
      btn.textContent = m[0];
      span.appendChild(btn);
      last = m.index + m[0].length;
    }
    if (last < str.length) {
      span.appendChild(document.createTextNode(str.slice(last)));
    }
    pre.appendChild(span);
    outState.lastStream = null;
    outState.lastTextNode = null;
  } else if (
    typeof text === 'string' &&
    outState.lastStream === stream &&
    outState.lastTextNode &&
    outState.lastTextNode.parentNode?.parentNode === pre
  ) {
    outState.lastTextNode.appendData(str);
  } else {
    const span = document.createElement('span');
    span.className = cls;
    const tn = document.createTextNode(str);
    span.appendChild(tn);
    pre.appendChild(span);
    outState.lastStream = stream;
    outState.lastTextNode = tn;
  }

  if (typeof text === 'object') {
    outputMessages.set(pre.lastChild, text);
    outState.lastTextNode = null;
  }
  outState.totalChars += str.length;
  trimOutputRing(pre);
  scheduleOutputScroll();
}

function clearOutput() {
  $('output').innerHTML = '';
  outState.lastStream = null;
  outState.lastTextNode = null;
  outState.totalChars = 0;
  outState.autoScroll = true;
}

function jumpToFileLine(file, line) {
  const rel = String(file || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (ws.readFile(rel) != null) {
    openWorkspaceFile(rel);
    const lineNum = Math.max(1, Number(line) || 1);
    setTimeout(() => editor?.revealLine(lineNum), 20);
    return true;
  }
  return false;
}

function setStatus(left, right) {
  // Also populate the badge if the initial fetch failed and a later run retried.
  if (compilerInfo && $('core-info').hidden) {
    $('core-info').textContent = `Core v${compilerInfo.version} · ${compilerInfo.sourceId.slice(0, 8)}`;
    $('core-info').hidden = false;
  }
  if (left != null) $('status-left').textContent = state.statusLeft = left;
  if (right != null) $('status-right').textContent = state.statusRight = right;
}

function bindKeyboardActivate(el, handler) {
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handler(e);
    }
  });
}

function renderProblems(diagnostics) {
  const box = $('problems');
  const badge = $('problem-count');
  box.innerHTML = '';
  state.diagnostics = diagnostics || [];
  const list = state.diagnostics.map(d => ({ ...d, message: localizeDiagnostic(d.message) }));
  badge.textContent = list.length ? `(${list.length})` : '';
  if (editor) editor.setDiagnostics(list);
  if (!list.length) {
    box.innerHTML = t('noProblems');
    return;
  }
  for (const d of list) {
    const row = document.createElement('div');
    row.className = 'prob-item';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    const tag = document.createElement('span');
    tag.className = d.severity === 'warning' ? 'prob-warn' : 'prob-err';
    tag.textContent = d.severity === 'warning' ? '⚠' : '✖';
    const loc = document.createElement('span');
    loc.textContent = `${d.file}:${d.line}`;
    const msg = document.createElement('span');
    msg.textContent = d.message;
    row.append(tag, loc, msg);
    const activate = () => jumpToFileLine(d.file, d.line || 1);
    row.onclick = activate;
    bindKeyboardActivate(row, activate);
    box.appendChild(row);
  }
}

function switchPanelTab(tab) {
  document.querySelectorAll('#panel-tabs button[data-tab]').forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('on', active);
    b.setAttribute('aria-selected', String(active));
  });
  $('output-wrap').hidden = tab !== 'output';
  $('problems').hidden = tab !== 'problems';
}

// ---------------- Pane Layout, Toggle & Drag Splitters ----------------

function loadLayout() {
  const narrow = window.innerWidth < 760;
  const fallback = {
    ...DEFAULT_LAYOUT,
    simOpen: !narrow,
    sidebarWidth: narrow ? 185 : window.innerWidth < 980 ? 205 : DEFAULT_LAYOUT.sidebarWidth,
    simWidth: window.innerWidth < 980 ? 250 : DEFAULT_LAYOUT.simWidth,
  };
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw);
    return {
      sidebarOpen: typeof saved.sidebarOpen === 'boolean' ? saved.sidebarOpen : fallback.sidebarOpen,
      panelOpen: typeof saved.panelOpen === 'boolean' ? saved.panelOpen : fallback.panelOpen,
      simOpen: typeof saved.simOpen === 'boolean' ? saved.simOpen : fallback.simOpen,
      sidebarWidth: Number.isFinite(saved.sidebarWidth) ? saved.sidebarWidth : fallback.sidebarWidth,
      panelHeight: Number.isFinite(saved.panelHeight) ? saved.panelHeight : fallback.panelHeight,
      simWidth: Number.isFinite(saved.simWidth) ? saved.simWidth : fallback.simWidth,
    };
  } catch {
    return fallback;
  }
}

function saveLayout() {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(state.layout));
  } catch {}
}

function clampSidebarWidth(w) {
  const workW = $('work')?.clientWidth || window.innerWidth;
  const activityW = $('activitybar')?.offsetWidth || 54;
  const simW = state.layout.simOpen ? state.layout.simWidth : 0;
  const maxW = Math.max(160, Math.min(540, workW - activityW - simW - 220));
  return Math.round(Math.max(160, Math.min(maxW, w)));
}

function clampSimWidth(w) {
  const workW = $('work')?.clientWidth || window.innerWidth;
  const activityW = $('activitybar')?.offsetWidth || 54;
  const sideW = state.layout.sidebarOpen ? state.layout.sidebarWidth : 0;
  const maxW = Math.max(200, Math.min(580, workW - activityW - sideW - 220));
  return Math.round(Math.max(200, Math.min(maxW, w)));
}

function clampPanelHeight(h) {
  const centerH = $('center-col')?.clientHeight || Math.max(320, window.innerHeight - 90);
  const maxH = Math.max(110, centerH - 120);
  return Math.round(Math.max(90, Math.min(maxH, h)));
}

function applyLayout({ persist = false } = {}) {
  const L = state.layout;
  L.sidebarWidth = clampSidebarWidth(L.sidebarWidth);
  L.simWidth = clampSimWidth(L.simWidth);
  L.panelHeight = clampPanelHeight(L.panelHeight);

  const sidebar = $('sidebar');
  const splitSidebar = $('split-sidebar');
  sidebar.hidden = !L.sidebarOpen;
  splitSidebar.hidden = !L.sidebarOpen;
  sidebar.style.width = `${L.sidebarWidth}px`;

  const panel = $('panel');
  const splitPanel = $('split-panel');
  panel.hidden = !L.panelOpen;
  splitPanel.hidden = !L.panelOpen;
  panel.style.height = `${L.panelHeight}px`;

  const simPane = $('sim-pane');
  const splitSim = $('split-sim');
  simPane.hidden = !L.simOpen;
  splitSim.hidden = !L.simOpen;
  simPane.style.width = `${L.simWidth}px`;

  const syncToggleBtn = (id, isOpen) => {
    const btn = $(id);
    if (!btn) return;
    btn.classList.toggle('on', isOpen);
    btn.setAttribute('aria-pressed', String(isOpen));
  };
  syncToggleBtn('btn-toggle-sidebar', L.sidebarOpen);
  syncToggleBtn('btn-toggle-panel', L.panelOpen);
  syncToggleBtn('btn-toggle-sim', L.simOpen);

  document.querySelectorAll('#activitybar .ab-btn').forEach((b) => {
    const isActive = L.sidebarOpen && b.dataset.view === state.activeSideView;
    b.classList.toggle('on', isActive);
    b.setAttribute('aria-selected', String(isActive));
  });

  if (persist) saveLayout();
  if (editor) requestAnimationFrame(() => editor.layout());
}

function setPaneVisible(pane, visible) {
  const key = pane === 'sidebar' ? 'sidebarOpen' : pane === 'panel' ? 'panelOpen' : 'simOpen';
  if (state.layout[key] === visible) return;
  state.layout[key] = visible;
  applyLayout({ persist: true });
}

function togglePane(pane) {
  const key = pane === 'sidebar' ? 'sidebarOpen' : pane === 'panel' ? 'panelOpen' : 'simOpen';
  setPaneVisible(pane, !state.layout[key]);
}

function bindSplitter(el, { axis, getStartSize, applySize, onReset }) {
  if (!el) return;
  let dragging = false;
  let startPos = 0;
  let startSize = 0;

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    document.body.classList.remove(axis === 'x' ? 'resizing-col' : 'resizing-row');
    if (e && typeof el.releasePointerCapture === 'function') {
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {}
    }
    saveLayout();
    if (editor) editor.layout();
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragging = true;
    startPos = axis === 'x' ? e.clientX : e.clientY;
    startSize = getStartSize();
    el.classList.add('dragging');
    document.body.classList.add(axis === 'x' ? 'resizing-col' : 'resizing-row');
    if (typeof el.setPointerCapture === 'function') {
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
    }
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const delta = (axis === 'x' ? e.clientX : e.clientY) - startPos;
    applySize(startSize, delta);
  });

  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);

  el.addEventListener('dblclick', (e) => {
    e.preventDefault();
    onReset();
    applyLayout({ persist: true });
  });
}

function setupSplitters() {
  bindSplitter($('split-sidebar'), {
    axis: 'x',
    getStartSize: () => $('sidebar').getBoundingClientRect().width,
    applySize: (start, delta) => {
      state.layout.sidebarWidth = clampSidebarWidth(start + delta);
      $('sidebar').style.width = `${state.layout.sidebarWidth}px`;
      if (editor) editor.layout();
    },
    onReset: () => {
      state.layout.sidebarWidth = DEFAULT_LAYOUT.sidebarWidth;
    },
  });

  bindSplitter($('split-sim'), {
    axis: 'x',
    getStartSize: () => $('sim-pane').getBoundingClientRect().width,
    applySize: (start, delta) => {
      state.layout.simWidth = clampSimWidth(start - delta);
      $('sim-pane').style.width = `${state.layout.simWidth}px`;
      if (editor) editor.layout();
    },
    onReset: () => {
      state.layout.simWidth = DEFAULT_LAYOUT.simWidth;
    },
  });

  bindSplitter($('split-panel'), {
    axis: 'y',
    getStartSize: () => $('panel').getBoundingClientRect().height,
    applySize: (start, delta) => {
      state.layout.panelHeight = clampPanelHeight(start - delta);
      $('panel').style.height = `${state.layout.panelHeight}px`;
      if (editor) editor.layout();
    },
    onReset: () => {
      state.layout.panelHeight = DEFAULT_LAYOUT.panelHeight;
    },
  });
}

// ---------------- OLED Canvas & Simulator Peripherals ----------------

const oledCanvas = $('oled-canvas');
const oledCtx = oledCanvas.getContext('2d');
const oledImg = oledCtx.createImageData(128, 64);

function clearOledCanvas() {
  oledCtx.fillStyle = '#000';
  oledCtx.fillRect(0, 0, 128, 64);
  $('oled-meta').textContent = state.oledLabel = message('idle');
}

function drawOledFramebuffer(fbBytes, { power = true, invert = false, rot180 = false, contrast = 207 } = {}) {
  const data = oledImg.data;
  const alpha = Math.max(80, Math.min(255, Math.round((contrast / 255) * 200 + 55)));
  for (let y = 0; y < 64; y++) {
    const page = y >> 3;
    const bit = 1 << (y & 7);
    for (let x = 0; x < 128; x++) {
      const sx = rot180 ? 127 - x : x;
      const sy = rot180 ? 63 - y : y;
      const onBit = (fbBytes[page * 128 + x] & bit) !== 0;
      const lit = power && (invert ? !onBit : onBit);
      const idx = (sy * 128 + sx) * 4;
      if (lit) {
        data[idx] = 125;
        data[idx + 1] = 225;
        data[idx + 2] = 255;
        data[idx + 3] = alpha;
      } else {
        data[idx] = 4;
        data[idx + 1] = 10;
        data[idx + 2] = 18;
        data[idx + 3] = 255;
      }
    }
  }
  oledCtx.putImageData(oledImg, 0, 0);
  $('oled-meta').textContent = state.oledLabel = message(power ? 'displayOn' : 'displayOff');
}

function updateGpioDisplay(pin, val) {
  const bit = val ? 1 : 0;
  state.gpioMap.set(pin, bit);
  const modeInfo = state.simPinModes.get(pin);
  if (modeInfo) {
    modeInfo.val = bit;
    if (modeInfo.mode !== 0) renderSimInputPins();
  }
  if (pin === 25) {
    $('led-bulb').classList.toggle('on', !!bit);
    $('led-label').textContent = t(bit ? 'ledOn' : 'ledOff');
  }
  const active = [];
  for (const [p, v] of state.gpioMap.entries()) {
    active.push(`GP${p}=${v}`);
  }
  $('gpio-summary').textContent = active.slice(0, 10).join(' ') || t('noOutput');
}

function modeLabel(mode) {
  if (mode === 2) return 'PULL_UP';
  if (mode === 3) return 'PULL_DOWN';
  return 'IN';
}

function renderSimInputPins() {
  const box = $('sim-input-pins');
  if (!box) return;
  box.innerHTML = '';
  const entries = [...state.simPinModes.entries()]
    .filter(([, m]) => m.mode > 0)
    .sort((a, b) => a[0] - b[0]);
  if (!entries.length) return;
  for (const [pin, info] of entries) {
    const chip = document.createElement('div');
    chip.className = 'sim-pin-chip';
    const lbl = document.createElement('span');
    lbl.textContent = `GP${pin} (${modeLabel(info.mode)}): ${info.val ? 'HIGH' : 'LOW'}`;
    const btns = document.createElement('div');
    btns.className = 'sim-pin-chip-btns';
    const pulseBtn = document.createElement('button');
    pulseBtn.type = 'button';
    pulseBtn.className = 'tb-btn sim-mini-btn';
    pulseBtn.textContent = t('pulse');
    pulseBtn.onclick = () => pulseSimPin(pin);
    const togBtn = document.createElement('button');
    togBtn.type = 'button';
    togBtn.className = 'tb-btn sim-mini-btn';
    togBtn.textContent = info.val ? '→LOW' : '→HIGH';
    togBtn.onclick = () => toggleSimPin(pin);
    btns.append(pulseBtn, togBtn);
    chip.append(lbl, btns);
    box.appendChild(chip);
  }
}

function updateSimGpioMode(pin, mode, val) {
  if (mode < 0) {
    state.simPinModes.delete(pin);
    state.gpioMap.delete(pin);
  } else {
    state.simPinModes.set(pin, { mode, val: val ? 1 : 0 });
    if (mode > 0 && $('sim-pin-select')) {
      $('sim-pin-select').value = String(pin);
    }
  }
  renderSimInputPins();
}

function currentSimPinLevel(pin) {
  const m = state.simPinModes.get(pin);
  if (m) return m.val ? 1 : 0;
  if (typeof state.simPinOverrides[pin] === 'number') return state.simPinOverrides[pin] ? 1 : 0;
  return 1;
}

function pulseSimPin(pin) {
  const cur = currentSimPinLevel(pin);
  const activeLevel = cur ? 0 : 1;
  state.simPinOverrides[pin] = cur;
  if (state.simWorker && state.runMode === 'sim') {
    state.simWorker.postMessage({ type: 'pin_pulse', pin, activeLevel });
  }
  setStatus(message('pulseSent', pin, cur ? 'HIGH→LOW→HIGH' : 'LOW→HIGH→LOW'));
}

function toggleSimPin(pin) {
  const next = currentSimPinLevel(pin) ? 0 : 1;
  state.simPinOverrides[pin] = next;
  const m = state.simPinModes.get(pin);
  if (m) m.val = next;
  renderSimInputPins();
  if (state.simWorker && state.runMode === 'sim') {
    state.simWorker.postMessage({ type: 'pin_input', pin, level: next });
  }
  setStatus(message('pinChanged', pin, next ? 'HIGH (1)' : 'LOW (0)'));
}

function updateSimPwm(pin, active, duty, hz) {
  if (!active) state.simPwmMap.delete(pin);
  else state.simPwmMap.set(pin, { duty, hz });
  const el = $('sim-pwm-summary');
  if (!el) return;
  if (!state.simPwmMap.size) {
    el.textContent = t('pwmIdle');
    return;
  }
  const parts = [];
  for (const [p, v] of state.simPwmMap.entries()) {
    parts.push(`GP${p} ${Math.round(v.duty * 100)}% @ ${Math.round(v.hz)}Hz`);
  }
  el.textContent = `PWM: ${parts.join(', ')}`;
}

function updateSimTone(pin, active, hz) {
  if (!active || !(hz > 0)) state.simToneMap.delete(pin);
  else state.simToneMap.set(pin, hz);
  const el = $('sim-tone-summary');
  if (!state.simToneMap.size) {
    if (el) el.textContent = t('toneIdle');
    stopSimBuzzer();
    return;
  }
  const parts = [];
  let latestHz = 0;
  for (const [p, f] of state.simToneMap.entries()) {
    latestHz = f;
    const note = hzToNoteLabel(f);
    parts.push(`GP${p} ${f.toFixed(1)}Hz${note ? ` (${note})` : ''}`);
  }
  if (el) el.textContent = `Tone: ${parts.join(', ')}`;
  playSimBuzzer(latestHz);
}

function updateSimNeopixel(pin, count, rgbBytes) {
  const meta = $('sim-neo-meta');
  const strip = $('sim-neo-strip');
  if (!meta || !strip) return;
  strip.innerHTML = '';
  if (!count || !rgbBytes || !rgbBytes.length) {
    meta.textContent = state.neoLabel = message('neoIdle');
    return;
  }
  const shown = Math.min(count, Math.floor(rgbBytes.length / 3));
  meta.textContent = state.neoLabel = message('neoInfo', pin, count, count > shown ? message('neoShown', shown) : '');
  for (let i = 0; i < shown; i++) {
    const r = rgbBytes[i * 3];
    const g = rgbBytes[i * 3 + 1];
    const b = rgbBytes[i * 3 + 2];
    const dot = document.createElement('span');
    dot.className = 'sim-neo-dot';
    dot.title = `#${i}: RGB(${r}, ${g}, ${b})`;
    if (r || g || b) {
      dot.style.background = `rgb(${r}, ${g}, ${b})`;
      dot.style.borderColor = `rgb(${Math.min(255, r + 60)}, ${Math.min(255, g + 60)}, ${Math.min(255, b + 60)})`;
      dot.style.boxShadow = `0 0 7px rgba(${r}, ${g}, ${b}, 0.85)`;
    }
    strip.appendChild(dot);
  }
}

function resetSimPeripheralsForRun() {
  clearOledCanvas();
  state.gpioMap.clear();
  state.simPinModes.clear();
  state.simPwmMap.clear();
  state.simToneMap.clear();
  stopSimBuzzer();
  $('led-bulb').classList.remove('on');
  $('led-label').textContent = t('ledOff');
  $('gpio-summary').textContent = state.gpioLabel = message('gpioWait');
  renderSimInputPins();
  if ($('sim-pwm-summary')) $('sim-pwm-summary').textContent = t('pwmIdle');
  if ($('sim-tone-summary')) $('sim-tone-summary').textContent = t('toneIdle');
  updateSimNeopixel(0, 0, null);
}

function resetSimMemDisplay(total = state.simPoolBytes) {
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  $('mem-label').textContent = `${t('peak')} 0.0 KB / ${kb(total)} (0%)`;
  $('mem-bar-fill').style.width = '0%';
}

function updateSimMemDisplay(used, peak, total = state.simPoolBytes) {
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  const pct = total > 0 ? Math.min(100, Math.round((peak / total) * 100)) : 0;
  $('mem-label').textContent = `${t('peak')} ${kb(peak)} / ${kb(total)} (${pct}%)`;
  $('mem-bar-fill').style.width = `${pct}%`;
}

function setupSimControls() {
  const pinSel = $('sim-pin-select');
  if (pinSel) {
    for (let p = 0; p <= 29; p++) {
      const opt = document.createElement('option');
      opt.value = String(p);
      opt.textContent = `GP${p}`;
      if (p === 14) opt.selected = true;
      pinSel.appendChild(opt);
    }
  }
  const btnPulse = $('btn-sim-pin-pulse');
  if (btnPulse) btnPulse.onclick = () => pulseSimPin(Number(pinSel?.value || 14));
  const btnToggle = $('btn-sim-pin-toggle');
  if (btnToggle) btnToggle.onclick = () => toggleSimPin(Number(pinSel?.value || 14));

  const btnAudio = $('btn-sim-audio');
  if (btnAudio) {
    btnAudio.onclick = () => {
      state.simAudioEnabled = !state.simAudioEnabled;
      btnAudio.classList.toggle('on', state.simAudioEnabled);
      btnAudio.setAttribute('aria-pressed', String(state.simAudioEnabled));
      btnAudio.textContent = state.simAudioEnabled ? t('audioOn') : t('audioOff');
      if (state.simAudioEnabled) {
        ensureAudioCtx();
        const lastTone = [...state.simToneMap.values()].pop();
        if (lastTone) playSimBuzzer(lastTone);
      } else {
        stopSimBuzzer();
      }
    };
  }

  const adcBox = $('sim-adc-sliders');
  const renderAdcSliders = () => {
    if (!adcBox) return;
    adcBox.innerHTML = '';
    for (const pin of [26, 27, 28, 29]) {
      const raw = state.simAdcOverrides[pin] ?? DEFAULT_ADC_RAW[pin];
      const row = document.createElement('div');
      row.className = 'sim-adc-row';
      const lbl = document.createElement('span');
      lbl.textContent = `GP${pin}`;
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '4095';
      slider.step = '1';
      slider.value = String(raw);
      slider.setAttribute('aria-label', t('adcLabel', pin));
      const valSpan = document.createElement('span');
      valSpan.className = 'sim-adc-val';
      valSpan.textContent = (raw / 4095).toFixed(2);
      slider.oninput = () => {
        const nextRaw = Number(slider.value);
        state.simAdcOverrides[pin] = nextRaw;
        valSpan.textContent = (nextRaw / 4095).toFixed(2);
        if (state.simWorker) {
          state.simWorker.postMessage({ type: 'adc', pin, raw: nextRaw });
        }
      };
      row.append(lbl, slider, valSpan);
      adcBox.appendChild(row);
    }
  };
  renderAdcSliders();

  const btnAdcReset = $('btn-sim-adc-reset');
  if (btnAdcReset) {
    btnAdcReset.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.simAdcOverrides = Object.create(null);
      renderAdcSliders();
      if (state.simWorker) {
        for (const pin of [26, 27, 28, 29]) {
          state.simWorker.postMessage({ type: 'adc', pin, raw: null });
        }
      }
      setStatus(message('adcReset'));
    };
  }
}

// ---------------- Running State & Buttons ----------------

function syncRunButtons() {
  const running = state.running;
  const canStopBoard = !running && state.serial.connected && state.boardInfo?.role !== 'slave';
  $('btn-run-board').disabled = running;
  $('btn-run-sim').disabled = running;
  $('btn-compile').disabled = running;
  $('btn-stop').disabled = !running && !canStopBoard;
}

function setRunning(running, mode = null) {
  clearTimeout(state.simKillTimer);
  state.simKillTimer = null;
  if (!running) {
    stopSimBuzzer();
    state.stopState = null;
  }
  state.running = running;
  state.runMode = running ? mode : null;
  syncRunButtons();
}

// ---------------- Dynamic Custom .api Completion ----------------

function parseCustomApiClass(rawJson, baseChainoMethods) {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const obj = JSON.parse(rawJson.replace(/^\uFEFF/, ''));
    if (!obj || typeof obj.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(obj.name)) return null;
    if (!Array.isArray(obj.methods)) return null;
    const methods = { ...(baseChainoMethods || {}) };
    for (const entry of obj.methods) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
      const mName = entry[0];
      const arity = Math.max(0, Math.min(8, Number(entry[1]) || 0));
      const params = [];
      for (let i = 0; i < arity; i++) {
        params.push({ name: `p${i}`, type: 'any', optional: false });
      }
      methods[mName] = {
        params,
        rest: false,
        doc: `${obj.name}.${mName} (${obj.id || 'custom'} v${obj.version || '1.0.0'})`,
        returns: null,
      };
    }
    return {
      name: obj.name,
      cls: {
        parent: 'chaino.Chaino',
        doc: t('customModule', obj.name, obj.id || 'custom', obj.version || '1.0.0'),
        init: {
          params: [{ name: 'addr', type: 'num', optional: true }],
          rest: false,
          doc: t('customHandle', obj.name),
          returns: null,
        },
        methods,
      },
    };
  } catch {
    return null;
  }
}

function getExtraChainoClasses(baseApi) {
  const baseMethods = baseApi?.modules?.chaino?.classes?.Chaino?.methods || {};
  const extra = {};
  if (state.deviceApi) {
    const parsed = parseCustomApiClass(state.deviceApi, baseMethods);
    if (parsed) extra[parsed.name] = parsed.cls;
  }
  for (const [rel, content] of Object.entries(ws.files)) {
    if (!/^api\/[^/]+\.api$/.test(rel)) continue;
    const live = state.activeFile === rel && editor ? editor.getValue() : content;
    const parsed = parseCustomApiClass(live, baseMethods);
    if (parsed) extra[parsed.name] = parsed.cls;
  }
  return extra;
}

// ---------------- Workspace & Tabs ----------------

function buildVfsWithLibs() {
  const input = /\.(sf|sfon|api)$/i;
  const vfs = { ...state.libsFiles };
  for (const k of Object.keys(ws.files)) {
    if (input.test(k)) vfs[k] = ws.files[k];
  }
  if (state.activeFile && editor && input.test(state.activeFile)) {
    vfs[state.activeFile] = editor.getValue();
  }
  return vfs;
}

function renderFileTree() {
  $('ws-title').textContent = ws.name;
  const badge = $('ws-mode-badge');
  badge.textContent = ws.mode === 'fs' ? t('folder') : t('browser');
  badge.classList.toggle('fs', ws.mode === 'fs');
  const refreshBtn = $('btn-refresh-folder');
  if (refreshBtn) refreshBtn.hidden = ws.mode !== 'fs';

  const box = $('file-tree');
  box.innerHTML = '';
  const files = ws.listFiles();
  for (const rel of files) {
    const row = document.createElement('div');
    row.className = 'tree-item' + (rel === state.activeFile ? ' active' : '');
    row.tabIndex = 0;
    row.setAttribute('role', 'listitem');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'tree-name';
    const icon = rel.endsWith('.sf')
      ? '📄'
      : rel.endsWith('.sfon')
        ? '⚙'
        : rel.endsWith('.api')
          ? '🧩'
          : '📝';
    nameSpan.textContent = `${icon} ${rel}${ws.dirty.has(rel) ? ' •' : ''}`;
    row.appendChild(nameSpan);

    const actions = document.createElement('span');
    actions.className = 'tree-actions';

    const ren = document.createElement('button');
    ren.type = 'button';
    ren.className = 'tree-ren';
    ren.title = t('renameFile');
    ren.setAttribute('aria-label', t('rename', rel));
    ren.textContent = '✎';
    ren.onclick = (e) => {
      e.stopPropagation();
      openRenameFileModal(rel);
    };
    actions.appendChild(ren);

    if (files.length > 1) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'tree-del';
      del.title = t('deleteFile');
      del.setAttribute('aria-label', t('delete', rel));
      del.textContent = '✕';
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(t('deletePrompt', rel))) return;
        try {
          await ws.deleteFile(rel);
        } catch (error) {
          showWorkspaceError(message('deleteFile'), error);
          return;
        }
        editor?.disposeModel(rel);
        state.openTabs = state.openTabs.filter((t) => t !== rel);
        if (state.activeFile === rel) {
          const next = state.openTabs[0] || ws.listFiles()[0] || null;
          state.activeFile = null;
          if (next) openWorkspaceFile(next);
          else editor?.closeActiveFile();
        }
        renderFileTree();
        renderTabs();
      };
      actions.appendChild(del);
    }

    row.appendChild(actions);
    row.onclick = () => openWorkspaceFile(rel);
    row.addEventListener('keydown', (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openWorkspaceFile(rel);
      } else if (e.key === 'F2') {
        e.preventDefault();
        openRenameFileModal(rel);
      }
    });
    box.appendChild(row);
  }
  updateEntryBadge();
}

function closeTab(rel) {
  const idx = state.openTabs.indexOf(rel);
  if (idx < 0) return;
  state.openTabs.splice(idx, 1);
  if (state.activeFile === rel) {
    const next = state.openTabs[Math.min(idx, state.openTabs.length - 1)] || null;
    state.activeFile = null;
    if (next) {
      openWorkspaceFile(next);
      return;
    }
    editor?.closeActiveFile();
  }
  renderFileTree();
  renderTabs();
}

function renderTabs() {
  const bar = $('tabs');
  bar.innerHTML = '';
  for (const rel of state.openTabs) {
    const isActive = rel === state.activeFile;
    const tab = document.createElement('div');
    tab.className = 'tab' + (isActive ? ' active' : '');
    tab.tabIndex = 0;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(isActive));
    const label = document.createElement('span');
    label.textContent = rel;
    tab.appendChild(label);
    if (ws.dirty.has(rel)) {
      const dot = document.createElement('span');
      dot.className = 'tab-dirty';
      dot.textContent = '●';
      tab.appendChild(dot);
    }
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.title = t('closeTab');
    closeBtn.setAttribute('aria-label', t('closeNamedTab', rel));
    closeBtn.textContent = '✕';
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(rel);
    };
    tab.appendChild(closeBtn);

    tab.onclick = () => openWorkspaceFile(rel);
    tab.onauxclick = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(rel);
      }
    };
    bindKeyboardActivate(tab, () => openWorkspaceFile(rel));
    bar.appendChild(tab);
  }
}

function updateEntryBadge() {
  const entry = ws.pickEntryFile(state.activeFile);
  $('panel-entry-badge').textContent = entry ? t('entry', entry) : '';
}

function closeDocView() {
  const wasOpen = !$('doc-view').hidden;
  $('doc-bar').hidden = true;
  $('doc-view').hidden = true;
  $('editor-host').hidden = false;
  if (state.activeDocId != null) {
    state.activeDocId = null;
    updateDocListActive();
  }
  if (wasOpen && editor) {
    requestAnimationFrame(() => editor.layout());
  }
}

function openWorkspaceFile(rel) {
  closeDocView();
  const content = ws.readFile(rel);
  if (content == null) return;
  if (!state.openTabs.includes(rel)) state.openTabs.push(rel);
  state.activeFile = rel;
  if (editor) editor.openFile(rel, content);
  renderFileTree();
  renderTabs();
}

function showWorkspaceError(action, error) {
  const failure = message('failed', action, errorDetail(error));
  setPaneVisible('panel', true);
  switchPanelTab('output');
  appendOutput(message('workspaceError', failure), 'stderr');
  setStatus(failure);
}

function warnTemporaryProject(error) {
  setPaneVisible('panel', true);
  switchPanelTab('output');
  appendOutput(
    message('temporary', errorDetail(error)),
    'stderr',
  );
}

function canSwitchProject(promptText = t('discardProject')) {
  return !ws.dirty.size || confirm(promptText);
}

function showProject(entry) {
  state.activeFile = null;
  state.openTabs = [];
  editor?.clearModels();
  closeDocView();
  if (entry) openWorkspaceFile(entry);
  else {
    renderFileTree();
    renderTabs();
  }
  renderProblems([]);
  switchSideView('files');
}

async function saveWorkspace(rel = null) {
  if (rel && (ws.mode === 'fs' || ws.projectId) && !ws.dirty.has(rel) && editor && ws.readFile(rel) === editor.getValue()) {
    setStatus(message('saved', rel));
    return true;
  }
  if (!rel && !ws.dirty.size) return true;
  const files = ws.files;
  try {
    let temporary = false;
    if (rel) await ws.saveFile(rel, editor.getValue(), path => confirm(t('overwriteDisk', path)));
    else temporary = !(await ws.saveAll(warnTemporaryProject));
    if (files !== ws.files) throw localizedError('projectChangedSaving');
    if (temporary) return true;
    if (rel ? ws.dirty.has(rel) : ws.dirty.size) {
      throw localizedError('editedDuringSave');
    }
    if (rel) setStatus(message('saved', rel));
    return true;
  } catch (error) {
    showWorkspaceError(message('save'), error);
    return false;
  } finally {
    renderFileTree();
    renderTabs();
  }
}

function saveCurrentFile() {
  if (state.activeFile && editor) return saveWorkspace(state.activeFile);
}

async function doRefreshLocalFolder() {
  if (ws.mode !== 'fs' || !ws.dirHandle) return;
  if (!canSwitchProject(t('reloadPrompt'))) return;
  const prevActive = state.activeFile;
  const prevTabs = [...state.openTabs];
  try {
    await ws.refreshLocalFolder();
    editor?.clearModels();
    state.openTabs = prevTabs.filter((t) => ws.readFile(t) != null);
    const next =
      (prevActive && ws.readFile(prevActive) != null ? prevActive : null) ||
      state.openTabs[0] ||
      ws.pickEntryFile(null) ||
      ws.listFiles()[0] ||
      null;
    state.activeFile = null;
    if (next) openWorkspaceFile(next);
    else {
      renderFileTree();
      renderTabs();
    }
    appendOutput(message('reloadedFolder', ws.name), 'info');
    setStatus(message('refreshed', ws.name));
  } catch (e) {
    showWorkspaceError(message('refreshFolder'), e);
  }
}

async function saveTextFile(filename, text, description = t('jsonFile'), mime = 'application/json', ext = '.json') {
  const bytes = new TextEncoder().encode(text);
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description, accept: { [mime]: [ext] } }],
      });
      await writeFileHandle(handle, bytes);
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
      if (e.name !== 'SecurityError') throw e;
    }
  }
  const blob = new Blob([bytes], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  ta.remove();
  return ok;
}

async function doExportProject() {
  if (state.activeFile && editor && ws.readFile(state.activeFile) !== editor.getValue()) {
    ws.setInMemory(state.activeFile, editor.getValue());
  }
  const data = ws.exportProjectData();
  const safe = (data.name || 'my-chaino').replace(/[^A-Za-z0-9_.-]+/g, '-') || 'my-chaino';
  const filename = `${safe}.chaino.json`;
  try {
    const saved = await saveTextFile(
      filename,
      JSON.stringify(data, null, 2) + '\n',
      t('projectBackup'),
      'application/json',
      '.json',
    );
    if (saved) {
      appendOutput(message('backupSaved', filename), 'info');
      setStatus(message('exported', filename));
    }
  } catch (e) {
    showWorkspaceError(message('exportProject'), e);
  }
}

async function doImportProjectFile(file) {
  if (!file) return;
  try {
    const raw = await file.text();
    const fallbackName = file.name.replace(/(?:\.chaino)?\.json$/i, '') || 'imported-project';
    const imported = Workspace.parseImportedProject(raw, fallbackName);
    if (!canSwitchProject()) return;
    ws.loadMemoryProject(imported.name, imported.files, true, warnTemporaryProject);
    const entry = ws.pickEntryFile(null) || ws.listFiles()[0] || null;
    showProject(entry);
    appendOutput(
      message('importedLog', imported.name, Object.keys(imported.files).length),
      'info',
    );
    setStatus(message('imported', imported.name));
  } catch (e) {
    showWorkspaceError(message('importProject'), e);
  }
}

// ---------------- Examples, Libraries, Docs ----------------

function renderExamples() {
  const box = $('examples-list');
  box.innerHTML = '';
  const groups = new Map();
  for (const ex of state.examples) {
    if (!groups.has(ex.category)) groups.set(ex.category, []);
    groups.get(ex.category).push(ex);
  }
  for (const [cat, items] of groups.entries()) {
    const head = document.createElement('div');
    head.className = 'cat-head';
    head.textContent = cat;
    box.appendChild(head);
    for (const ex of items) {
      const card = document.createElement('div');
      card.className = 'list-card';
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.innerHTML = `<div class="list-card-title">${escapeHtml(t(ex.name) || ex.name)}</div><div class="list-card-sub">${escapeHtml(ex.name)} · ${escapeHtml(Object.keys(ex.files).join(', '))}</div>`;
      const activate = () => {
        if (!canSwitchProject()) return;
        try {
          ws.loadMemoryProject(ex.name, ex.files, false);
        } catch (error) {
          showWorkspaceError(message('openExample'), error);
          return;
        }
        showProject(ex.entry);
        appendOutput(message('exampleOpen', ex.id), 'info');
      };
      card.onclick = activate;
      bindKeyboardActivate(card, activate);
      box.appendChild(card);
    }
  }
}

function renderLibs() {
  const box = $('libs-list');
  box.innerHTML = '';
  for (const lib of state.libsMeta) {
    const alias = LIB_ALIASES[lib.name] || lib.name;
    const modName = `lib.${lib.name}`;
    const lineText = alias === lib.name ? `import ${modName} as ${alias}` : `${lib.importLine} as ${alias}`;
    const card = document.createElement('div');
    card.className = 'list-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.innerHTML = `<div class="list-card-title">${escapeHtml(modName)} <span class="muted">(as ${escapeHtml(alias)})</span></div><div class="list-card-sub">${escapeHtml(t(lib.name) || lib.summary || t('addImport'))}</div>`;
    const activate = () => {
      if (!editor || !state.activeFile) return;
      if (!state.activeFile.endsWith('.sf')) {
        setStatus(message('sfRequired'));
        return;
      }
      if (editor.hasModuleImport(modName)) {
        setStatus(message('alreadyImported', modName));
        return;
      }
      editor.insertAtTop(lineText);
      setStatus(message('importAdded', lineText));
    };
    card.onclick = activate;
    bindKeyboardActivate(card, activate);
    box.appendChild(card);
  }
}

function updateDocListActive() {
  document.querySelectorAll('#docs-list .list-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.docId === state.activeDocId);
  });
}

function renderDocs() {
  const box = $('docs-list');
  box.innerHTML = '';
  for (const doc of state.docs) {
    const docId = doc.id || doc.name;
    const card = document.createElement('div');
    card.className = 'list-card' + (docId === state.activeDocId ? ' active' : '');
    card.dataset.docId = docId;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.innerHTML = `<div class="list-card-title">${escapeHtml(doc.title)}</div><div class="list-card-sub">${escapeHtml(doc.name)}</div>`;
    const activate = () => openDoc(doc);
    card.onclick = activate;
    bindKeyboardActivate(card, activate);
    box.appendChild(card);
  }
}

function slugifyHeading(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function scrollDocToHash(hash) {
  if (!hash) {
    $('doc-view').scrollTop = 0;
    return;
  }
  const target = decodeURIComponent(hash.replace(/^#/, '')).toLowerCase();
  const body = $('doc-body');
  const byId = body.querySelector(`[id="${CSS.escape(target)}"]`);
  if (byId) {
    byId.scrollIntoView({ block: 'start' });
    return;
  }
  for (const h of body.querySelectorAll('h1, h2, h3, h4')) {
    if (slugifyHeading(h.textContent) === target) {
      h.scrollIntoView({ block: 'start' });
      return;
    }
  }
}

function openDoc(doc, anchorHash = '') {
  state.activeDocId = doc.id || doc.name;
  updateDocListActive();
  $('doc-title').textContent = `${doc.title} (${doc.name})`;
  let html = '';
  if (window.marked && window.DOMPurify) {
    html = window.DOMPurify.sanitize(window.marked.parse(doc.content));
  } else {
    html = `<pre>${escapeHtml(doc.content)}</pre>`;
  }
  const body = $('doc-body');
  body.innerHTML = html;

  // Assign heading IDs for anchor navigation
  for (const h of body.querySelectorAll('h1, h2, h3, h4')) {
    if (!h.id) h.id = slugifyHeading(h.textContent);
  }

  // Attach copy buttons to code blocks
  for (const pre of body.querySelectorAll('pre')) {
    const codeEl = pre.querySelector('code') || pre;
    const text = codeEl.textContent || '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'doc-copy-btn';
    btn.textContent = t('copy');
    btn.title = t('copyCode');
    btn.onclick = async () => {
      const ok = await copyTextToClipboard(text);
      btn.textContent = ok ? t('copied') : t('failure');
      setTimeout(() => {
        btn.textContent = t('copy');
      }, 1400);
    };
    pre.appendChild(btn);
  }

  // Handle internal doc links & secure external links
  for (const a of body.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#')) {
      a.onclick = (e) => {
        e.preventDefault();
        scrollDocToHash(href);
      };
      continue;
    }
    if (!/^[a-z]+:/i.test(href)) {
      const [filePart, hashPart] = href.replace(/^\.\//, '').split('#');
      const baseName = filePart.split('/').pop();
      const targetDoc = state.docs.find((d) => d.name === baseName || d.id === baseName);
      if (targetDoc) {
        a.onclick = (e) => {
          e.preventDefault();
          openDoc(targetDoc, hashPart ? `#${hashPart}` : '');
        };
        continue;
      }
    }
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  }

  $('editor-host').hidden = true;
  $('doc-bar').hidden = false;
  $('doc-view').hidden = false;
  $('doc-view').scrollTop = 0;
  if (anchorHash) scrollDocToHash(anchorHash);
}

// ---------------- Compile, Simulator, Board Run ----------------

async function resolveProfileForOffline(entry, vfs) {
  const sel = $('sim-profile').value;
  if (sel === 'pico' || sel === 'oled') return sel;
  const cfg = await inspectConfig({ files: vfs });
  if (cfg.ok && (cfg.board === 'pico' || cfg.board === 'oled')) {
    return cfg.board;
  }
  const isOled = await usesLocalOled({
    entry,
    hostlistOled: state.hostlistOled,
    files: vfs,
  });
  return isOled ? 'oled' : 'pico';
}

async function doCompileOnly() {
  if (state.running || !(await saveWorkspace())) return;
  const entry = ws.pickEntryFile(state.activeFile);
  if (!entry) {
    appendOutput(message('noCompileFile'), 'stderr');
    return;
  }
  const vfs = buildVfsWithLibs();
  setStatus(message('compiling'));
  try {
    const profile = await resolveProfileForOffline(entry, vfs);
    const hostlist = profile === 'oled' ? state.hostlistOled : state.hostlistPico;
    const res = await compileProject({ entry, hostlist, files: vfs });
    renderProblems(res.diagnostics || []);
    if (res.ok) {
      appendOutput(message('compiled', profile.toUpperCase(), entry, res.sfc_size, res.sfc_ver), 'info');
      setStatus(message('compileOK', res.sfc_size));
    } else {
      appendOutput(message('compileErrors', diagnostic(res.stderr || res.message)), 'stderr');
      setPaneVisible('panel', true);
      switchPanelTab('problems');
      setStatus(message('compileFailed'));
    }
  } catch (e) {
    appendOutput(message('compileErrorLog', errorDetail(e)), 'stderr');
    setStatus(message('compileError'));
  }
}

const pendingDisplay = new Map();
let displayFrame = null;

function flushSimDisplay() {
  if (displayFrame !== null) cancelAnimationFrame(displayFrame);
  displayFrame = null;
  for (const msg of pendingDisplay.values()) {
    switch (msg.type) {
      case 'oled': drawOledFramebuffer(new Uint8Array(msg.fb), msg); break;
      case 'gpio': updateGpioDisplay(msg.pin, msg.val); break;
      case 'pwm': updateSimPwm(msg.pin, msg.active, msg.duty, msg.hz); break;
      case 'neopixel': updateSimNeopixel(msg.pin, msg.count, new Uint8Array(msg.rgb)); break;
      case 'mem': updateSimMemDisplay(msg.used, msg.peak, state.simPoolBytes); break;
    }
  }
  pendingDisplay.clear();
}

function terminateSimWorker() {
  flushSimDisplay();
  if (state.simWorker) {
    state.simWorker.terminate();
    state.simWorker = null;
  }
  state.simWorkerBoard = null;
  state.simWorkerBusy = false;
}

function getOrCreateSimWorker(profile) {
  if (state.simWorker && state.simWorkerBoard === profile && !state.simWorkerBusy) {
    return state.simWorker;
  }
  terminateSimWorker();
  const worker = new Worker('./app/sim-worker.js');
  state.simWorker = worker;
  state.simWorkerBoard = profile;
  return worker;
}

async function prepareRun(mode) {
  if (state.running) return null;
  setRunning(true, mode);
  const stop = { requested: false };
  state.stopState = stop;
  const saved = await saveWorkspace();
  const entry = ws.pickEntryFile(state.activeFile);
  if (!saved || !entry || stop.requested) {
    if (stop.requested) setStatus(message('cancelled'));
    else if (saved && !entry) appendOutput(message('noRunFile'), 'stderr');
    setRunning(false);
    return null;
  }
  return { entry, vfs: buildVfsWithLibs(), stopState: stop };
}

async function doRunSimulator() {
  const run = await prepareRun('sim');
  if (!run) return;
  const { entry, vfs, stopState } = run;
  setPaneVisible('sim', true);
  setPaneVisible('panel', true);
  switchPanelTab('output');
  resetSimPeripheralsForRun();

  setStatus(message('simCompiling'));

  try {
    const profile = await resolveProfileForOffline(entry, vfs);
    state.simPoolBytes = (profile === 'oled' ? 192 : 207) * 1024;
    resetSimMemDisplay(state.simPoolBytes);

    const hostlist = profile === 'oled' ? state.hostlistOled : state.hostlistPico;
    appendOutput(message('simCompile', profile.toUpperCase(), entry), 'info');
    const res = await compileProject({ entry, hostlist, files: vfs });
    renderProblems(res.diagnostics || []);
    if (!res.ok) {
      appendOutput(message('compilerDetails', diagnostic(res.stderr || res.message)), 'stderr');
      switchPanelTab('problems');
      setRunning(false);
      setStatus(message('compileFailed'));
      return;
    }

    if (stopState.requested) {
      setRunning(false);
      setStatus(message('cancelled'));
      return;
    }
    appendOutput(message('simStart', res.sfc_size), 'info');
    setStatus(message('simRunning', profile.toUpperCase()));

    const worker = getOrCreateSimWorker(profile);
    state.simWorkerBusy = true;

    worker.onmessage = (ev) => {
      if (state.simWorker !== worker || state.stopState !== stopState) return;
      const msg = ev.data || {};
      if (msg.type === 'display') {
        for (const update of msg.updates) {
          // The IDE shows one strip, but tracks each GPIO and PWM pin.
          const key = update.type === 'neopixel' ? update.type : update.type + (update.pin ?? '');
          pendingDisplay.set(key, update);
        }
        if (displayFrame === null) displayFrame = requestAnimationFrame(flushSimDisplay);
        return;
      }
      if (msg.type !== 'stdout') flushSimDisplay();
      if (msg.type === 'started') {
        state.simPoolBytes = msg.poolBytes || (profile === 'oled' ? 192 : 207) * 1024;
      } else if (msg.type === 'stdout') {
        appendOutput(msg.isStderr ? diagnostic(msg.text) : msg.text, msg.isStderr ? 'stderr' : 'stdout');
      } else if (msg.type === 'gpio_mode') {
        updateSimGpioMode(msg.pin, msg.mode, msg.val);
      } else if (msg.type === 'tone') {
        updateSimTone(msg.pin, msg.active, msg.hz);
      } else if (msg.type === 'done') {
        state.simWorkerBusy = false;
        const label =
          msg.exitCode === 0
            ? message('finished')
            : msg.exitCode === 2
              ? message('stopped')
              : message('exitCode', msg.exitCode);
        appendOutput(message('simResult', label), msg.exitCode === 0 ? 'info' : 'stderr');
        setRunning(false);
        setStatus(label);
      } else if (msg.type === 'error') {
        terminateSimWorker();
        appendOutput(message('simErrorLog', diagnostic(msg.message)), 'stderr');
        setRunning(false);
        setStatus(message('simError'));
      }
    };
    worker.onerror = (err) => {
      if (state.simWorker !== worker || state.stopState !== stopState) return;
      terminateSimWorker();
      appendOutput(message('workerError', errorDetail(err)), 'stderr');
      setRunning(false);
      setStatus(message('simError'));
    };

    const sfc = res.sfcBytes.buffer;
    worker.postMessage(
      {
        type: 'run',
        board: profile,
        sfc,
        pinInputs: { ...state.simPinOverrides },
        adcRaw: { ...state.simAdcOverrides },
      },
      [sfc],
    );
  } catch (e) {
    terminateSimWorker();
    appendOutput(message('simErrorLog', errorDetail(e)), 'stderr');
    setRunning(false);
    setStatus(message('simError'));
  }
}

// The protocol has one receive queue. A second command must not consume a run's replies.
async function boardCommand(action) {
  if (state.serialBusy || state.runMode === 'board') {
    setStatus(message('boardBusy'));
    return false;
  }
  state.serialBusy = true;
  state.serial.holdAsync = true;
  try {
    return await action();
  } catch (error) {
    appendOutput(message('chainoError', errorDetail(error)), 'stderr');
    return false;
  } finally {
    state.serialBusy = false;
    if (state.runMode !== 'board') {
      state.serial.holdAsync = false;
      state.serial.drainIdleAsync();
    }
  }
}

async function refreshBoardInfoQuietly() {
  if (!state.serial.connected) return null;
  try {
    state.boardInfo = await state.serial.verifyChainoTarget();
    renderBoardStatus();
    return state.boardInfo;
  } catch {
    return state.boardInfo;
  }
}

async function ensureBoardConnected(promptUser = true) {
  if (state.serial.connected) {
    try {
      state.boardInfo = await state.serial.verifyChainoTarget();
      renderBoardStatus();
      return state.boardInfo;
    } catch {
      await state.serial.close();
      state.boardInfo = null;
      state.boardMem = null;
    }
  }
  if (!state.serial.connected) {
    const ok = await state.serial.autoReconnect();
    if (!ok) {
      if (!promptUser) {
        renderBoardStatus();
        return null;
      }
      await state.serial.requestAndOpen();
    }
  }
  try {
    state.boardInfo = await state.serial.verifyChainoTarget();
    return state.boardInfo;
  } catch (error) {
    await state.serial.close();
    state.boardInfo = null;
    state.boardMem = null;
    throw error;
  } finally {
    renderBoardStatus();
  }
}

function boardStateLabel(value) {
  return ['RUNNING', 'IDLE', 'ERROR', 'SLAVE', 'LOADING', 'OOM', 'SAFE', 'STOPPING'].includes(value) ? message(value) : value;
}

function handleBoardAsyncEvent(ev, poolBytes = state.boardInfo?.vm_pool_bytes || 0) {
  if (ev.type === 'stdout') {
    appendOutput(ev.notice || ev.text, ev.isStderr ? 'stderr' : 'stdout');
  } else if (ev.type === 'error') {
    const suffix =
      ev.code === ERR_CLEANUP
        ? message('remoteWarning')
        : ev.code === ERR_LOCAL_CLEANUP
          ? message('hookWarning')
          : '';
    appendOutput(message('boardEvent', ev.code >= 1 && ev.code <= 7 ? message(ev.kind) : ev.kind, diagnostic(ev.message), suffix), 'stderr');
  } else if (ev.type === 'status') {
    state.boardMem = { used: ev.mem_used, peak: ev.mem_peak, total: poolBytes || state.boardInfo?.vm_pool_bytes || 0 };
    const memEl = $('bp-mem-live');
    if (memEl && state.boardMem.total > 0) {
      const pct = Math.min(100, Math.round((state.boardMem.peak / state.boardMem.total) * 100));
      memEl.textContent = `${t('peak')} ${(state.boardMem.peak / 1024).toFixed(1)} KB (${pct}%)`;
    }
    if (state.boardInfo && ev.state && state.boardInfo.state !== ev.state) {
      state.boardInfo.state = ev.state;
      const stEl = $('bp-state-live');
      if (stEl) stEl.textContent = boardStateLabel(ev.state);
      syncRunButtons();
    }
  }
}

async function doRunBoard() {
  if (state.running) return;
  if (state.serialBusy) {
    setStatus(message('boardBusy'));
    return;
  }
  if (!isWebSerialSupported()) {
    appendOutput(message('serialRequired'), 'stderr');
    return;
  }
  state.serial.holdAsync = true;
  const run = await prepareRun('board');
  if (!run) {
    state.serial.holdAsync = false;
    state.serial.drainIdleAsync();
    return;
  }
  const { entry, vfs, stopState } = run;
  setPaneVisible('panel', true);
  switchPanelTab('output');

  try {
    setStatus(message('checkingBoard'));
    const info = await ensureBoardConnected(true);
    if (info.state === 'SLAVE' || info.role === 'slave') {
      throw localizedError('slaveMode');
    }
    appendOutput(
      message('connectedLog', info.board || 'rp2040', info.fw_version, Math.round(info.vm_pool_bytes / 1024), boardStateLabel(info.state)),
      'info',
    );

    const hostlist = await state.serial.getHostlist();
    const hlCheck = hostlist.endsWith('\n') ? hostlist.slice(0, -1) : hostlist;
    const hlHash = hlCheck ? crc32(new TextEncoder().encode(hlCheck)) : 0;
    if (hlHash !== info.host_api_hash) {
      throw localizedError('hostMismatch', info.host_api_hash.toString(16).toUpperCase(), hlHash.toString(16).toUpperCase());
    }

    let deviceApi = null;
    if (hostlist.includes('moduleCall:func(')) {
      try {
        const api = await state.serial.moduleApi(null);
        if (api && api.trim()) {
          deviceApi = api;
          state.deviceApi = api;
          appendOutput(message('foundApi'), 'info');
        }
      } catch {}
    } else {
      state.deviceApi = null;
    }

    if (stopState.requested) {
      setStatus(message('cancelled'));
      return;
    }
    appendOutput(message('boardCompile', entry), 'info');
    setStatus(message('compiling'));
    const compiled = await compileProject({ entry, hostlist, deviceApi, files: vfs });
    renderProblems(compiled.diagnostics || []);
    if (!compiled.ok) {
      appendOutput(message('compilerDetails', diagnostic(compiled.stderr || compiled.message)), 'stderr');
      switchPanelTab('problems');
      throw new Error(compiled.message);
    }

    if (compiled.sfc_ver > info.sfc_format_ver) {
      throw localizedError('bytecodeVersion', compiled.sfc_ver, info.sfc_format_ver);
    }
    if (compiled.host_api_hash !== info.host_api_hash) {
      throw localizedError('apiMismatch');
    }
    if (compiled.sfcBytes.length > info.max_loadable_sfc_bytes) {
      throw localizedError('bytecodeSize', compiled.sfcBytes.length, info.max_loadable_sfc_bytes);
    }

    appendOutput(message('uploadLog', compiled.sfcBytes.length), 'info');
    setStatus(message('uploadStart'));
    const slot = await state.serial.uploadSfc(
      compiled.sfcBytes,
      compiled.sfc_ver,
      true,
      stopState,
      ({ sentBytes, totalBytes, pct }) => {
        setStatus(message('uploadProgress', pct, sentBytes, totalBytes));
      },
    );
    if (state.serial.lastUploadCleanupWarnings.length) {
      appendOutput(
        message('previousCleanup', state.serial.lastUploadCleanupWarnings.join('; ')),
        'stderr',
      );
    }

    if (stopState.requested) {
      appendOutput(message('cancelAfterFlash'), 'info');
      setStatus(message('uploadedCancelled'));
      return;
    }
    appendOutput(
      message('uploaded', message('slot', slot === 0 ? 'A' : 'B')),
      'info',
    );
    setStatus(message('boardRunning'));
    await state.serial.runSlot(slot);
    if (state.boardInfo) {
      state.boardInfo.state = 'RUNNING';
      renderBoardStatus();
    }

    const outcome = await state.serial.monitorUntilIdle(stopState, (ev) => {
      handleBoardAsyncEvent(ev, info.vm_pool_bytes);
    });

    await refreshBoardInfoQuietly();

    if (outcome.exitCode === 0) {
      appendOutput(message('boardFinish'), 'info');
      setStatus(message('boardFinished'));
    } else if (outcome.exitCode === 2) {
      appendOutput(message('boardStoppedLog'), 'info');
      setStatus(message('boardStopped'));
    } else if (outcome.exitCode === 3) {
      appendOutput(message('boardCleanup'), 'stderr');
      setStatus(message('cleanupWarning'));
    } else {
      appendOutput(message('boardExit', outcome.exitCode), 'stderr');
      setStatus(message('exitCode', outcome.exitCode));
    }
  } catch (e) {
    appendOutput(message('boardErrorLog', errorDetail(e)), 'stderr');
    setStatus(message('boardError'));
  } finally {
    state.serial.holdAsync = false;
    setRunning(false);
    state.serial.drainIdleAsync();
  }
}

async function doStop() {
  if (!state.running) {
    if (state.serial.connected) {
      await boardCommand(async () => {
        const warnings = await state.serial.stop();
        if (warnings.length) {
          appendOutput(message('cleanupLog', warnings.join('; ')), 'stderr');
        }
        await refreshBoardInfoQuietly();
        appendOutput(message('boardStopSent'), 'info');
        setStatus(message('boardStopped'));
      });
    }
    return;
  }

  if (state.stopState) state.stopState.requested = true;
  if (state.runMode === 'sim' && state.simWorkerBusy && state.simKillTimer === null) {
    const run = state.stopState;
    state.simWorker.postMessage({ type: 'stop' });
    const w = state.simWorker;
    state.simKillTimer = setTimeout(() => {
      if (state.stopState === run && state.simWorkerBusy && state.simWorker === w) {
        terminateSimWorker();
        appendOutput(message('simKilled'), 'stderr');
        setRunning(false);
        setStatus(message('simStopped'));
      }
    }, 600);
  }
}

// ---------------- Board Panel & Actions ----------------

function renderBoardStatus() {
  const dot = $('conn-dot');
  const label = $('conn-label');
  const info = state.boardInfo;

  if (state.serial.connected && info) {
    dot.className = 'chaino-dot ' + (info.role === 'slave' ? 'dot-warn' : 'dot-on');
    label.textContent = `${(info.board || 'Chaino').toUpperCase()} · fw ${info.fw_version}`;
  } else {
    dot.className = 'chaino-dot dot-off';
    label.textContent = isWebSerialSupported() ? t('connect') : t('noSerial');
  }
  syncRunButtons();

  const panel = $('board-panel');
  if (!isWebSerialSupported()) {
    panel.innerHTML = `<div class="board-box">${t('boardUnavailable')}</div>`;
    return;
  }

  let html = '';
  if (state.serial.connected && info) {
    const addrPending =
      info.saved_addr_hex && info.saved_addr_hex !== info.chain_addr_hex
        ? t('pendingAddress', escapeHtml(info.saved_addr_hex))
        : '';
    const memPeak =
      state.boardMem && state.boardMem.total > 0
        ? `${t('peak')} ${(state.boardMem.peak / 1024).toFixed(1)} KB (${Math.min(100, Math.round((state.boardMem.peak / state.boardMem.total) * 100))}%)`
        : info.diagnostics?.mem_peak
          ? `${t('peak')} ${(info.diagnostics.mem_peak / 1024).toFixed(1)} KB`
          : '-';
    html += `<div class="board-box">
      <div class="board-kv"><span>${t('board')}</span><span><b>${escapeHtml(info.board || 'rp2040')}</b></span></div>
      <div class="board-kv"><span>${t('firmware')}</span><span>${escapeHtml(info.fw_version)}</span></div>
      <div class="board-kv"><span>${t('role')}</span><span>${t(info.role === 'slave' ? 'slave' : 'master')}</span></div>
      <div class="board-kv"><span>${t('state')}</span><span id="bp-state-live">${escapeHtml(boardStateLabel(info.state))}</span></div>
      <div class="board-kv"><span>${t('pool')}</span><span>${Math.round(info.vm_pool_bytes / 1024)} KB</span></div>
      <div class="board-kv"><span>${t('usage')}</span><span id="bp-mem-live">${escapeHtml(memPeak)}</span></div>
      <div class="board-kv"><span>${t('address')}</span><span>${escapeHtml(info.chain_addr_hex || '-')}${addrPending}</span></div>
      <div class="board-kv"><span>${t('boardId')}</span><span>${escapeHtml(info.board_id)}</span></div>
      <div class="board-actions">
        <button id="bp-scan" class="tb-btn">${t('scan')}</button>
        <button id="bp-erase" class="tb-btn">${t('erase')}</button>
        <button id="bp-bootsel" class="tb-btn">${t('bootsel')}</button>
        <button id="bp-disconnect" class="tb-btn">${t('disconnect')}</button>
      </div>
    </div>`;

    html += `<div class="board-box">
      <div style="font-weight:600;margin-bottom:4px">${t('setAddress')}</div>
      <div class="muted">${t('addressHelp')}</div>
      <div class="addr-row">
        <input id="bp-target-addr" placeholder="${t('target')}" value="0" aria-label="${t('targetAddress')}">
        <input id="bp-new-addr" placeholder="${t('newAddress')}" value="${escapeHtml(info.saved_addr_hex || '0x41')}" aria-label="${t('i2cAddress')}">
      </div>
      <div class="board-actions">
        <button id="bp-set-addr" class="tb-btn">${t('saveAddress')}</button>
      </div>
    </div>`;
  } else {
    html += `<div class="board-box">
      <div class="muted" style="margin-bottom:8px">${t('noBoard')}</div>
      <div class="board-actions">
        <button id="bp-connect" class="tb-btn btn-primary">${t('serialConnect')}</button>
      </div>
    </div>`;
  }

  if (state.lastScan) {
    const nodes = state.lastScan.nodes || [];
    const total = state.lastScan.total ?? nodes.length;
    const scanHeading = state.lastScan.truncated
      ? t('partialScan', nodes.length, total)
      : t('scanCount', nodes.length);
    html += `<div class="board-box">
      <div style="font-weight:600;margin-bottom:4px">${escapeHtml(scanHeading)}</div>
      ${
        nodes.length
          ? nodes
              .map(
                (n) =>
                  `<div class="board-kv"><span>${escapeHtml(n.addr_hex)}</span><span>${escapeHtml(n.who)}</span></div>`,
              )
              .join('')
          : t('noSlaves')
      }
    </div>`;
  }

  const custom = state.lastCustomUf2;
  html += `<div class="board-box">
    <div style="font-weight:600;margin-bottom:4px">${t('customFirmware')}</div>
    <div class="muted">${t('buildHint')}</div>
    <div class="board-actions">
      <button id="bp-build-custom" class="tb-btn tb-tool">${t('buildCustom')}</button>
      ${
        custom
          ? `<div class="muted" style="margin-top:3px">${t('lastBuild')}<b>${escapeHtml(custom.filename)}</b> / <code>${escapeHtml(custom.apiFilename)}</code></div>
             <div class="board-actions-row">
               <button id="bp-save-api" type="button" class="tb-btn" title="${t('saveAs', escapeHtml(custom.apiFilename))}">${t('saveApi')}</button>
               <button id="bp-copy-api" type="button" class="tb-btn" title="${t('copyApiHint')}">${t('copyApi')}</button>
             </div>
             <button id="bp-add-api-ws" type="button" class="tb-btn" title="${t('addApiHint', escapeHtml(custom.apiPath))}">${t('addApiButton', escapeHtml(custom.apiPath))}</button>`
          : ''
      }
    </div>
  </div>`;

  panel.innerHTML = html;

  const btnConn = $('bp-connect');
  if (btnConn) btnConn.onclick = () => boardCommand(connectBoardInteractive);
  const btnDisc = $('bp-disconnect');
  if (btnDisc) {
    btnDisc.onclick = () =>
      boardCommand(async () => {
        await state.serial.close();
        state.boardInfo = null;
        state.boardMem = null;
        state.deviceApi = null;
        state.lastScan = null;
        renderBoardStatus();
        setStatus(message('disconnected'));
      });
  }
  const btnScan = $('bp-scan');
  if (btnScan) {
    btnScan.onclick = () =>
      boardCommand(async () => {
        try {
          setStatus(message('scanning'));
          state.lastScan = await state.serial.chainScan();
          renderBoardStatus();
          const { nodes, total, truncated } = state.lastScan;
          const tail = truncated ? message('partialResults', total, nodes.length) : '';
          appendOutput(message('scanned', nodes.length, tail), 'info');
          setStatus(message('scanComplete', nodes.length, truncated ? message('scanTotal', total) : ''));
        } catch (e) {
          appendOutput(message('scanFailed', errorDetail(e)), 'stderr');
        }
      });
  }
  const btnErase = $('bp-erase');
  if (btnErase) {
    btnErase.onclick = () =>
      boardCommand(async () => {
        if (!confirm(t('erasePrompt'))) return;
        try {
          await state.serial.stop();
          await state.serial.erase(-1);
          await refreshBoardInfoQuietly();
          appendOutput(message('erasedLog'), 'info');
          setStatus(message('erased'));
        } catch (e) {
          appendOutput(message('eraseError', errorDetail(e)), 'stderr');
        }
      });
  }
  const btnBootsel = $('bp-bootsel');
  if (btnBootsel) {
    btnBootsel.onclick = () =>
      boardCommand(async () => {
        try {
          await state.serial.bootsel();
          await state.serial.close();
          state.boardInfo = null;
          state.boardMem = null;
          renderBoardStatus();
          appendOutput(message('bootselLog'), 'info');
        } catch (e) {
          appendOutput(message('bootselError', errorDetail(e)), 'stderr');
        }
      });
  }
  const btnSetAddr = $('bp-set-addr');
  if (btnSetAddr) {
    btnSetAddr.onclick = () =>
      boardCommand(async () => {
        try {
          const target = parseI2cAddr($('bp-target-addr').value || '0');
          const next = parseI2cAddr($('bp-new-addr').value);
          const saved = await state.serial.chainSetAddr(target, next);
          const hex = `0x${saved.toString(16).toUpperCase().padStart(2, '0')}`;
          if (target === 0) {
            if (state.boardInfo) state.boardInfo.saved_addr_hex = hex;
            await refreshBoardInfoQuietly();
          }
          appendOutput(message('addressSavedLog', hex), 'info');
          setStatus(message('addressSaved', hex));
        } catch (e) {
          appendOutput(message('addressError', errorDetail(e)), 'stderr');
        }
      });
  }
  const btnCustom = $('bp-build-custom');
  if (btnCustom) btnCustom.onclick = () => doBuildCustomFirmware();
  const btnSaveApi = $('bp-save-api');
  if (btnSaveApi) btnSaveApi.onclick = () => saveLastCustomApiFile();
  const btnCopyApi = $('bp-copy-api');
  if (btnCopyApi) btnCopyApi.onclick = () => copyLastCustomApiJson();
  const btnAddApiWs = $('bp-add-api-ws');
  if (btnAddApiWs) btnAddApiWs.onclick = () => addLastCustomApiToWorkspace();
}

async function connectBoardInteractive() {
  if (!isWebSerialSupported()) {
    showModal(
      t('unsupportedSerial'),
      t('serialHelp'),
      [{ label: t('ok'), primary: true }],
    );
    return;
  }
  try {
    setStatus(message('connecting'));
    const info = await ensureBoardConnected(true);
    appendOutput(message('connectedBoardLog', info.board || 'rp2040', info.fw_version), 'info');
    setStatus(message('connected', info.board || 'rp2040', info.fw_version));
  } catch (e) {
    if (e && e.name === 'NotFoundError') {
      setStatus(message('portCancelled'));
      return;
    }
    appendOutput(message('connectionError', errorDetail(e)), 'stderr');
    setStatus(message('connectFailed'));
  }
}

// ---------------- Firmware Download / Custom Build & .api Helpers ----------------

async function saveBinaryFile(filename, bytes) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: t('uf2Firmware'), accept: { 'application/octet-stream': ['.uf2'] } }],
      });
      await writeFileHandle(handle, bytes);
      return true;
    } catch (e) {
      if (e.name === 'AbortError') return false;
      if (e.name !== 'SecurityError') throw e;
    }
  }
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

async function saveLastCustomApiFile() {
  const custom = state.lastCustomUf2;
  if (!custom?.apiJson) return false;
  try {
    const ok = await saveTextFile(
      custom.apiFilename,
      custom.apiJson.endsWith('\n') ? custom.apiJson : `${custom.apiJson}\n`,
      t('moduleApi'),
      'application/json',
      '.api',
    );
    if (ok) {
      appendOutput(message('apiSavedLog', custom.apiFilename), 'info');
      setStatus(message('apiSaved', custom.apiFilename));
    }
    return ok;
  } catch (e) {
    appendOutput(message('apiSaveFailed', errorDetail(e)), 'stderr');
    return false;
  }
}

async function copyLastCustomApiJson() {
  const custom = state.lastCustomUf2;
  if (!custom?.apiJson) return false;
  const ok = await copyTextToClipboard(custom.apiJson);
  if (ok) {
    appendOutput(message('apiCopiedLog', custom.apiFilename), 'info');
    setStatus(message('clipboardCopied', custom.apiFilename));
  } else {
    appendOutput(message('clipboardFailed'), 'stderr');
  }
  return ok;
}

async function addLastCustomApiToWorkspace() {
  const custom = state.lastCustomUf2;
  if (!custom?.apiJson) return false;
  const rel = custom.apiPath;
  const content = custom.apiJson.endsWith('\n') ? custom.apiJson : `${custom.apiJson}\n`;
  try {
    if (ws.readFile(rel) != null) {
      await ws.saveFile(rel, content);
      if (state.activeFile === rel && editor) editor.openFile(rel, content);
    } else {
      await ws.createFile(rel, content);
    }
    openWorkspaceFile(rel);
    appendOutput(message('apiAddedLog', rel), 'info');
    setStatus(message('added', rel));
    return true;
  } catch (e) {
    showWorkspaceError(message('addApi'), e);
    return false;
  }
}

async function fetchBaseUf2(board) {
  const filename = board === 'oled' ? 'sofia-chaino-oled.uf2' : 'sofia-chaino-pico.uf2';
  const resp = await fetch(`./assets/firmware/${filename}`);
  if (!resp.ok) throw localizedError('firmwareLoad', filename);
  return { filename, bytes: new Uint8Array(await resp.arrayBuffer()) };
}

async function doBuildCustomFirmware() {
  if (!(await saveWorkspace())) return;
  const vfs = buildVfsWithLibs();
  try {
    setStatus(message('customBuilding'));
    const det = await detectCustomBoard({
      hostlistPico: state.hostlistPico,
      hostlistOled: state.hostlistOled,
      files: vfs,
    });
    if (!det.ok || !det.board) {
      renderProblems(det.diagnostics || []);
      appendOutput(message('customErrorLog', diagnostic(det.stderr || det.message)), 'stderr');
      setPaneVisible('panel', true);
      switchPanelTab('problems');
      setStatus(message('customConfigError'));
      return;
    }
    const board = det.board;
    appendOutput(message('loadingUf2', board.toUpperCase()), 'info');
    const base = await fetchBaseUf2(board);
    const res = await buildCustomFirmware({
      hostlistPico: state.hostlistPico,
      hostlistOled: state.hostlistOled,
      files: vfs,
      baseUf2Bytes: base.bytes,
    });
    renderProblems(res.diagnostics || []);
    if (!res.ok) {
      appendOutput(message('customErrorLog', diagnostic(res.stderr || res.message)), 'stderr');
      setPaneVisible('panel', true);
      switchPanelTab('problems');
      setStatus(message('customFailed'));
      return;
    }
    const filename = `chaino-${res.module_name}.uf2`;
    const apiFilename = `${res.module_name}.api`;
    state.lastCustomUf2 = {
      filename,
      bytes: res.uf2Bytes,
      apiFilename,
      apiPath: 'api/' + apiFilename,
      apiJson: res.api_json,
      moduleName: res.module_name,
      board: res.board,
    };
    renderBoardStatus();
    appendOutput(
      message('customSuccessLog', diagnostic(res.message), apiFilename),
      'info',
    );
    setStatus(message('customDone', filename));
    if (!(await saveBinaryFile(filename, res.uf2Bytes))) {
      setStatus(message('uf2Cancelled'));
    }
  } catch (e) {
    appendOutput(message('customErrorDetails', errorDetail(e)), 'stderr');
    setStatus(message('customError'));
  }
}

function openFirmwareModal() {
  const custom = state.lastCustomUf2;
  const customOpt = custom
    ? `<option value="custom" selected>${t('customOption', escapeHtml(custom.filename))}</option>`
    : '';
  const apiStep = custom
    ? `<div class="modal-step">
         <b>${t('moduleApi')} (<code>${escapeHtml(custom.apiPath)}</code>)</b><br>
         ${t('apiHint')}
       </div>`
    : '';
  const body = `
    <div>${t('firmwareHint')}</div>
    <select id="fw-select" aria-label="${t('selectFirmware')}">
      <option value="pico">Raspberry Pi Pico (sofia-chaino-pico.uf2)</option>
      <option value="oled">Chaino OLED (sofia-chaino-oled.uf2)</option>
      ${customOpt}
    </select>
    <div class="modal-step">
      <b>${t('install')}</b><br>
      1. ${t('installStep1')}<br>
      2. ${t('installStep2')}
    </div>
    ${apiStep}
  `;
  const actions = [];
  if (state.serial.connected) {
    actions.push({
      label: t('enterBootsel'),
      onClick: () =>
        boardCommand(async () => {
          try {
            await state.serial.bootsel();
            await state.serial.close();
            state.boardInfo = null;
            state.boardMem = null;
            renderBoardStatus();
            appendOutput(message('bootselEntered'), 'info');
          } catch (e) {
            appendOutput(message('bootselError', errorDetail(e)), 'stderr');
          }
          return false;
        }),
    });
  }
  if (custom) {
    actions.push({
      label: t('copyApi'),
      onClick: async () => {
        await copyLastCustomApiJson();
        return false;
      },
    });
    actions.push({
      label: t('saveApi'),
      onClick: async () => {
        await saveLastCustomApiFile();
        return false;
      },
    });
  }
  actions.push({
    label: t('saveUf2'),
    primary: true,
    onClick: async () => {
      const sel = $('fw-select').value;
      try {
        const file = sel === 'custom' ? state.lastCustomUf2 : await fetchBaseUf2(sel);
        if (!file || !(await saveBinaryFile(file.filename, file.bytes))) {
          setStatus(message('firmwareCancelled'));
          return false;
        }
        appendOutput(message('firmwareSaved'), 'info');
      } catch (e) {
        appendOutput(message('firmwareSaveFailed', errorDetail(e)), 'stderr');
      }
      return true;
    },
  });
  actions.push({ label: t('close') });
  showModal(t('firmwareTitle'), body, actions);
}

// ---------------- Modal & Dialogs ----------------

function isModalOpen() {
  return !$('modal-backdrop').hidden;
}

function setModalError(message) {
  const errEl = $('modal-error');
  if (!errEl) return;
  if (!message) {
    errEl.hidden = true;
    errEl.textContent = '';
  } else {
    errEl.textContent = message;
    errEl.hidden = false;
  }
}

function closeModal() {
  $('modal-backdrop').hidden = true;
  setModalError('');
  if (lastModalFocus && typeof lastModalFocus.focus === 'function') {
    try { lastModalFocus.focus(); } catch {}
  }
  lastModalFocus = null;
}

function showModal(title, bodyHtml, actions) {
  lastModalFocus = document.activeElement;
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  setModalError('');

  $('modal-body').querySelectorAll('input, select').forEach((inp) => {
    inp.addEventListener('input', () => setModalError(''));
  });

  const actBox = $('modal-actions');
  actBox.innerHTML = '';
  let primaryBtn = null;
  for (const a of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tb-btn' + (a.primary ? ' btn-primary' : '');
    btn.textContent = a.label;
    btn.onclick = async () => {
      const close = a.onClick ? (await a.onClick()) !== false : true;
      if (close) closeModal();
    };
    if (a.primary) primaryBtn = btn;
    actBox.appendChild(btn);
  }
  $('modal-backdrop').hidden = false;
  const firstInput = $('modal-body').querySelector('input, select');
  if (firstInput) firstInput.focus();
  else (primaryBtn || actBox.querySelector('button'))?.focus();
}

function openSavedProjects() {
  let projects;
  try {
    projects = ws.listProjects();
  } catch (e) {
    showWorkspaceError(message('savedProjects'), e);
    return;
  }
  const actions = [{ label: t('cancel') }];
  if (!projects.length) {
    showModal(t('savedProjects'), t('noProjects'), actions);
    return;
  }
  const selected = () => projects[$('saved-projects').selectedIndex];
  actions.push({
    label: t('deleteProject'),
    onClick() {
      const { id, name } = selected();
      const current = ws.projectId === id;
      if ((current && !canSwitchProject()) || !confirm(t('confirmDeleteProject', name))) return false;
      try {
        ws.deleteProject(id);
        if (current) {
          ws.loadMemoryProject('my-chaino', {}, false);
          showProject(null);
        }
      } catch (e) {
        setModalError(e.message);
        return false;
      }
    },
  }, {
    label: t('openProject'), primary: true,
    onClick() {
      if (!canSwitchProject()) return false;
      try {
        ws.openProject(selected().id);
        showProject(ws.pickEntryFile(null) || ws.listFiles()[0]);
      } catch (e) {
        setModalError(e.message);
        return false;
      }
    },
  });
  showModal(t('savedProjects'), '<select id="saved-projects" aria-labelledby="modal-title" size="6"></select>', actions);
  const list = $('saved-projects');
  for (const { id, name, savedAt } of projects) {
    const date = new Date(savedAt).toLocaleString(document.documentElement.lang);
    list.add(new Option(name + ' · ' + date, id));
  }
  list.selectedIndex = Math.max(0, projects.findIndex(p => p.id === ws.projectId));
}

function openNewProjectModal() {
  showModal(
    t('newProject'),
    `<div>${t('projectName')}</div>
     <input id="np-name" value="my-chaino" placeholder="${t('projectName')}">
     <div style="margin-top:8px">${t('template')}</div>
     <select id="np-tpl">
       <option value="basic">${t('basicTemplate')} (config.sfon + main.sf)</option>
       <option value="oled">${t('oledTemplate')} (config.sfon + main.sf)</option>
     </select>`,
    [
      { label: t('cancel') },
      {
        label: t('createProject'),
        primary: true,
        onClick: () => {
          const name = $('np-name').value.trim() || 'my-chaino';
          const tpl = $('np-tpl').value;
          if (!canSwitchProject()) return false;
          try {
            ws.createNewProject(name, tpl, warnTemporaryProject);
          } catch (error) {
            setModalError(error.message);
            showWorkspaceError(message('projectCreate'), error);
            return false;
          }
          showProject('main.sf');
          setStatus(message('createdProject', name));
        },
      },
    ],
  );
}

function openNewFileModal() {
  showModal(
    t('newFile'),
    `<div>${t('pathHint')}<code>helper.sf</code>, <code>api/motor.api</code>)</div>
     <input id="nf-name" placeholder="helper.sf">`,
    [
      { label: t('cancel') },
      {
        label: t('create'),
        primary: true,
        onClick: async () => {
          const rel = $('nf-name').value.trim();
          try {
            const created = await ws.createFile(rel, '');
            openWorkspaceFile(created);
            setStatus(message('createdFile', created));
          } catch (e) {
            setModalError(e.message);
            return false;
          }
        },
      },
    ],
  );
}

function openRenameFileModal(oldRel) {
  showModal(
    t('renameFile'),
    `<div>${t('oldName')}<code>${escapeHtml(oldRel)}</code></div>
     <input id="rf-name" value="${escapeHtml(oldRel)}" placeholder="${escapeHtml(oldRel)}">`,
    [
      { label: t('cancel') },
      {
        label: t('renameAction'),
        primary: true,
        onClick: async () => {
          const nextRaw = $('rf-name').value.trim();
          try {
            if (state.activeFile === oldRel && editor && ws.readFile(oldRel) !== editor.getValue()) {
              ws.setInMemory(oldRel, editor.getValue());
            }
            const renamed = await ws.renameFile(oldRel, nextRaw);
            if (renamed === oldRel) return true;
            const tabIdx = state.openTabs.indexOf(oldRel);
            if (tabIdx >= 0) state.openTabs[tabIdx] = renamed;
            const wasActive = state.activeFile === oldRel;
            editor?.disposeModel(oldRel);
            if (wasActive) {
              state.activeFile = null;
              openWorkspaceFile(renamed);
            } else {
              renderFileTree();
              renderTabs();
            }
            setStatus(message('renamed', oldRel, renamed));
          } catch (e) {
            setModalError(e.message);
            return false;
          }
        },
      },
    ],
  );
  const inp = $('rf-name');
  if (inp) {
    const dot = oldRel.lastIndexOf('.');
    inp.setSelectionRange(0, dot > 0 ? dot : oldRel.length);
  }
}

// ---------------- Navigation & Shortcuts ----------------

function switchSideView(view, { toggleIfActive = false } = {}) {
  if (toggleIfActive && state.layout.sidebarOpen && state.activeSideView === view) {
    setPaneVisible('sidebar', false);
    return;
  }
  state.activeSideView = view;
  document.querySelectorAll('#sidebar .side-view').forEach((v) => {
    v.hidden = v.id !== `view-${view}`;
  });
  state.layout.sidebarOpen = true;
  applyLayout({ persist: true });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------- Boot ----------------

function selectDocs() {
  state.docs = state.docBundles.map(doc => language === 'ko' ? doc : { ...doc.en, id: doc.id });
}

function selectExamples() {
  state.examples = state.exampleBundles.map(ex => language === 'ko' ? ex : { ...ex, files: ex.filesEn });
}

// Capture the default English text before any labels change.
const captions = [];
for (const attr of ['', 'title', 'aria-label']) {
  const key = attr ? 'data-ko-' + attr : 'data-ko';
  for (const el of document.querySelectorAll('[' + key + ']')) {
    captions.push({ el, attr, ko: el.getAttribute(key), en: attr ? el.getAttribute(attr) : el.textContent });
  }
}

function paintLanguage() {
  document.documentElement.lang = language;
  $('lang-en').setAttribute('aria-pressed', String(language === 'en'));
  $('lang-kr').setAttribute('aria-pressed', String(language === 'ko'));
  for (const caption of captions) {
    const { el, attr } = caption;
    if (attr) el.setAttribute(attr, caption[language]);
    else if (el.id !== 'gpio-summary' || !state.gpioMap.size) el.textContent = caption[language];
  }
  $('led-label').textContent = t(state.gpioMap.get(25) ? 'ledOn' : 'ledOff');
  $('sim-hint').innerHTML = t('hint');
  $('btn-sim-audio').textContent = t(state.simAudioEnabled ? 'audioOn' : 'audioOff');
  $('oled-meta').textContent = state.oledLabel || t('idle');
  $('sim-neo-meta').textContent = state.neoLabel || t('neoIdle');
  if (state.gpioLabel && !state.gpioMap.size) $('gpio-summary').textContent = state.gpioLabel;
  if (!state.simPwmMap.size) $('sim-pwm-summary').textContent = t('pwmIdle');
  if (!state.simToneMap.size) $('sim-tone-summary').textContent = t('toneIdle');
  $('mem-label').textContent = $('mem-label').textContent.replace(/^(peak|최대) /, t('peak') + ' ');
  document.querySelectorAll('#sim-adc-sliders input').forEach((el, i) =>
    el.setAttribute('aria-label', t('adcLabel', i + 26)));
  renderSimInputPins();
  setStatus(state.statusLeft, state.statusRight);
  renderProblems(state.diagnostics);
}

function switchLanguage(next) {
  if (language === next) return;
  selectLanguage(next);
  paintLanguage();
  const pre = $('output');
  const history = Array.from(pre.children, el => [
    outputMessages.get(el) || el.textContent,
    el.className === 'out-err' ? 'stderr' : el.className === 'out-info' ? 'info' : 'stdout',
  ]);
  const position = $('output-wrap').scrollTop;
  pre.replaceChildren();
  outState.lastTextNode = null;
  outState.totalChars = 0;
  for (const [text, stream] of history) appendOutput(text, stream);
  if (!outState.autoScroll) $('output-wrap').scrollTop = position;
  if (!editor) return;
  editor.setLanguage();
  renderFileTree();
  renderTabs();
  updateEntryBadge();
  const fields = Array.from($('board-panel').querySelectorAll('input'), el => [el.id, el.value]);
  renderBoardStatus();
  for (const [id, value] of fields) if ($(id)) $(id).value = value;
  selectExamples();
  renderExamples();
  renderLibs();
  selectDocs();
  renderDocs();
  const active = state.docs.find(d => d.id === state.activeDocId);
  if (active) openDoc(active);
  editor.layout();
}

async function boot() {
  $('core-info').onclick = () => {
    const info = compilerInfo;
    const rows = [
      ['Sofia Core', info.version], ['SofiaScript', info.language],
      [t('coreSource'), info.sourceId], [t('coreTarget'), info.target], [t('coreProfile'), info.profile],
    ];
    showModal(t('coreBuild'), rows.map(([key, value]) =>
      `<div class="board-kv"><span>${escapeHtml(key)}</span><span>${escapeHtml(value)}</span></div>`
    ).join(''), [{ label: t('close'), primary: true }]);
  };
  $('lang-en').onclick = () => switchLanguage('en');
  $('lang-kr').onclick = () => switchLanguage('ko');
  paintLanguage();
  clearOledCanvas();
  setupSimControls();
  state.layout = loadLayout();
  applyLayout();
  setupSplitters();

  // Output scroll tracking & clickable runtime error locations
  const outWrap = $('output-wrap');
  outWrap.addEventListener('scroll', () => {
    outState.autoScroll = outWrap.scrollHeight - outWrap.scrollTop - outWrap.clientHeight <= 36;
  });
  $('output').addEventListener('click', (e) => {
    const btn = e.target.closest('.out-loc-link');
    if (btn) {
      jumpToFileLine(btn.dataset.file, btn.dataset.line);
    }
  });

  // Wire UI events
  document.querySelectorAll('#activitybar .ab-btn').forEach((btn) => {
    btn.onclick = () => switchSideView(btn.dataset.view, { toggleIfActive: true });
  });
  document.querySelectorAll('#panel-tabs button[data-tab]').forEach((btn) => {
    btn.onclick = () => switchPanelTab(btn.dataset.tab);
  });
  document.querySelectorAll('[data-close-pane]').forEach((btn) => {
    btn.onclick = () => setPaneVisible(btn.dataset.closePane, false);
  });

  $('btn-open-folder').onclick = async () => {
    if (!isLocalFolderSupported()) {
      showModal(
        t('unsupportedFolder'),
        t('folderHelp'),
        [{ label: t('ok'), primary: true }],
      );
      return;
    }
    try {
      if (!canSwitchProject()) return;
      await ws.openLocalFolder();
      showProject(ws.pickEntryFile(null) || ws.listFiles()[0]);
      appendOutput(message('openedFolder', ws.name), 'info');
    } catch (e) {
      if (e && e.name !== 'AbortError') {
        showWorkspaceError(message('openFolder'), e);
      }
    }
  };
  $('btn-refresh-folder').onclick = doRefreshLocalFolder;
  $('btn-export-project').onclick = doExportProject;
  $('btn-import-project').onclick = () => {
    const inp = $('project-import-input');
    inp.value = '';
    inp.click();
  };
  $('project-import-input').onchange = (e) => {
    const f = e.target.files?.[0];
    if (f) void doImportProjectFile(f);
  };

  $('btn-new-project').onclick = openNewProjectModal;
  $('btn-projects').onclick = openSavedProjects;
  $('btn-new-file').onclick = openNewFileModal;
  $('btn-save').onclick = saveCurrentFile;
  $('btn-run-board').onclick = doRunBoard;
  $('btn-run-sim').onclick = doRunSimulator;
  $('btn-compile').onclick = doCompileOnly;
  $('btn-stop').onclick = doStop;
  $('btn-connect').onclick = () => boardCommand(connectBoardInteractive);
  $('btn-refresh-board').onclick = () => boardCommand(() => ensureBoardConnected(false));
  $('btn-firmware').onclick = openFirmwareModal;
  $('btn-clear-out').onclick = clearOutput;
  $('btn-doc-close').onclick = closeDocView;
  $('btn-toggle-sidebar').onclick = () => togglePane('sidebar');
  $('btn-toggle-panel').onclick = () => togglePane('panel');
  $('btn-toggle-sim').onclick = () => togglePane('sim');
  $('modal-backdrop').onclick = (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  };

  window.addEventListener('resize', () => applyLayout());

  window.addEventListener(
    'keydown',
    (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const code = e.code;

      if (isModalOpen()) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeModal();
          return;
        }
        if (e.key === 'Enter' && (e.target?.tagName === 'INPUT' || e.target?.tagName === 'SELECT')) {
          const primary = $('modal-actions')?.querySelector('.btn-primary');
          if (primary) {
            e.preventDefault();
            e.stopPropagation();
            primary.click();
            return;
          }
        }
        // Shield background IDE shortcuts while modal is active
        if (
          e.key === 'F5' ||
          e.key === 'F7' ||
          (mod && ['KeyS', 'KeyB', 'KeyJ'].includes(code)) ||
          (mod && ['s', 'b', 'j'].includes(e.key.toLowerCase()))
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      if (e.key === 'F5' && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        doRunBoard();
      } else if (e.key === 'F5' && e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        doRunSimulator();
      } else if (e.key === 'F5' && e.shiftKey) {
        e.preventDefault();
        doStop();
      } else if (e.key === 'F7') {
        e.preventDefault();
        doCompileOnly();
      } else if (mod && !e.altKey && !e.shiftKey && (code === 'KeyS' || e.key.toLowerCase() === 's')) {
        e.preventDefault();
        saveCurrentFile();
      } else if (mod && !e.altKey && !e.shiftKey && (code === 'KeyB' || e.key.toLowerCase() === 'b')) {
        e.preventDefault();
        togglePane('sidebar');
      } else if (mod && e.altKey && !e.shiftKey && (code === 'KeyB' || e.key.toLowerCase() === 'b')) {
        e.preventDefault();
        togglePane('sim');
      } else if (mod && !e.altKey && !e.shiftKey && (code === 'KeyJ' || e.key.toLowerCase() === 'j')) {
        e.preventDefault();
        togglePane('panel');
      }
    },
    true,
  );

  window.addEventListener('beforeunload', (event) => {
    if (ws.dirty.size) {
      event.preventDefault();
      event.returnValue = true;
    }
  });

  state.serial.onAsyncEvent = (ev) => {
    handleBoardAsyncEvent(ev);
  };

  state.serial.onDisconnect = () => {
    state.boardInfo = null;
    state.boardMem = null;
    state.deviceApi = null;
    state.lastScan = null;
    renderBoardStatus();
    appendOutput(message('usbLostLog'), 'stderr');
  };

  if (isWebSerialSupported()) {
    navigator.serial.addEventListener('disconnect', (event) => {
      if (event.target === state.serial.port) {
        void state.serial.close(localizedError('usbLost'));
      }
    });
  }

  // Fetch static assets in parallel
  setStatus(message('loading'));
  const [hlPico, hlOled, exJson, libsJson, docsJson, stdlibApi, langConfig] = await Promise.all([
    fetch('./assets/hostlist.txt').then((r) => r.text()),
    fetch('./assets/hostlist-oled.txt').then((r) => r.text()),
    fetch('./assets/examples.json').then((r) => r.json()),
    fetch('./assets/libs.json').then((r) => r.json()),
    fetch('./assets/docs.json').then((r) => r.json()),
    fetch('./assets/vendor/stdlib-api.json').then((r) => r.json()).catch(() => null),
    fetch('./assets/vendor/language-configuration.json').then((r) => r.json()).catch(() => null),
  ]);

  state.hostlistPico = hlPico;
  state.hostlistOled = hlOled;
  state.exampleBundles = exJson;
  selectExamples();
  state.libsMeta = libsJson.meta || [];
  state.libsFiles = libsJson.files || {};
  state.docBundles = docsJson;
  selectDocs();
  state.stdlibApi = stdlibApi;
  state.langConfig = langConfig;

  renderExamples();
  renderLibs();
  renderDocs();
  renderBoardStatus();

  // Initialize code editor (mounts fallback immediately, upgrades to Monaco from CDN asynchronously)
  editor = new CodeEditor($('editor-host'), {
    onChange(rel, val) {
      const changed = !ws.dirty.has(rel);
      ws.setInMemory(rel, val);
      if (changed) {
        renderFileTree();
        renderTabs();
      }
    },
    onCursor(line, col) {
      setStatus(null, message('cursor', line, col));
    },
    getExtraChainoClasses,
  });

  // Load saved workspace or default OLED bouncing-ball / PWM fade example
  const defaultEx =
    state.examples.find((e) => e.id === 'oled/02-bouncing-ball') ||
    state.examples.find((e) => e.id === 'rpp/03-pwm-fade') ||
    state.examples[0];
  ws.loadSavedOrDefault(
    defaultEx || {
      name: 'my-chaino',
      files: { 'config.sfon': "HOST = 'chaino',\nMCU = 'rp2040',\n", 'main.sf': 'print("Hello Chaino!")\n' },
    },
  );

  // Boot editor + pre-warm compiler WASM in parallel
  const editorReady = editor.init({ stdlibApi, langConfig });
  const entry = ws.pickEntryFile(null) || ws.listFiles()[0];
  if (entry) openWorkspaceFile(entry);

  const compilerReady = initCompiler().catch((error) => {
    appendOutput(message('compilerWarning', errorDetail(error)), 'stderr');
    return null;
  });
  const [, compiler] = await Promise.all([editorReady, compilerReady]);
  if (!state.running) {
    const label = editor.isMonacoReady() ? 'Monaco' : message('lightEditor');
    setStatus(compiler ? message('ready', label) : message('retryCompiler'));
  }

  // Silently check if a previously permitted Chaino board is already plugged in
  if (!state.serialBusy && !state.serial.connected && state.runMode !== 'board') {
    await boardCommand(() => ensureBoardConnected(false));
  }
}

boot().catch((e) => {
  console.error(e);
  appendOutput(message('startupErrorLog', errorDetail(e)), 'stderr');
  setStatus(message('startupError'));
});
