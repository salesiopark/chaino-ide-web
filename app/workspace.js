import { t, localizedError } from './i18n.js';
// Hybrid Workspace Manager:
// - Mode A ('memory'): Instant browser storage (localStorage), works on any browser/GitHub Pages.
// - Mode B ('fs'): Local disk folder via Chrome/Edge File System Access API (showDirectoryPicker).

const LEGACY_KEY = 'sofia_chaino_web_ws_v1';
const PROJECT_KEY = 'sofia_chaino_web_project_v2:';
const LAST_KEY = 'sofia_chaino_web_last_v2';
const MAX_FILE_BYTES = 512 * 1024;

function allowedPath(rel, directory = false) {
  return rel.split('/').every(part => part && !part.startsWith('.') && part !== 'build' && part !== 'node_modules')
    && (directory || /\.(sf|sfon|api|md|txt|json)$/i.test(rel));
}

function newFilePath(raw) {
  const clean = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!allowedPath(clean)) throw localizedError('invalidName');
  return clean;
}

export function isLocalFolderSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function writeFileHandle(fh, content) {
  const writable = await fh.createWritable();
  try {
    await writable.write(content);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(); } catch {}
    throw error;
  }
}

export class Workspace {
  constructor() {
    this.mode = 'memory'; // 'memory' | 'fs'
    this.name = 'my-chaino';
    this.files = Object.create(null); // relPath -> string
    this.dirHandle = null;
    this.dirty = new Set();
    this._diskQueue = Promise.resolve();
    this._revision = 0;
    this._lastSave = new Map();
    this.projectId = null;
    this._diskContents = new Map();
  }

  loadSavedOrDefault(defaultProject) {
    try {
      const last = localStorage.getItem(LAST_KEY);
      if (last) {
        this.openProject(last);
        return true;
      }
      // Missing means first launch after upgrade. Empty means deliberately deleted.
      const old = last === null && localStorage.getItem(LEGACY_KEY);
      if (old) {
        const { name, files } = Workspace.parseImportedProject(old, 'my-chaino');
        this.loadMemoryProject(name, files, false);
        try { this._persistMemory(); } catch { /* Keep v1 readable even at quota. */ }
        return true;
      }
    } catch {}
    // Startup also works when the browser denies storage access.
    this.loadMemoryProject(defaultProject.name, defaultProject.files, false);
    return false;
  }

  listProjects() {
    const projects = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PROJECT_KEY)) continue;
      try {
        const { name, savedAt } = JSON.parse(localStorage.getItem(key));
        projects.push({ id: key.slice(PROJECT_KEY.length), name, savedAt });
      } catch { /* An unreadable record must not hide other projects. */ }
    }
    return projects.sort((a, b) => b.savedAt - a.savedAt);
  }

  openProject(id) {
    const saved = JSON.parse(localStorage.getItem(PROJECT_KEY + id));
    if (!saved?.files) throw localizedError('missingProject');
    this.loadMemoryProject(saved.name, saved.files, false);
    this.projectId = id;
    this._rememberProject(id);
  }

  deleteProject(id) {
    if (localStorage.getItem(LAST_KEY) === id) localStorage.setItem(LAST_KEY, '');
    localStorage.removeItem(PROJECT_KEY + id);
    if (this.projectId === id) this.projectId = null;
  }

  _rememberProject(id) {
    // The project record is authoritative if the small startup pointer cannot fit.
    try { localStorage.setItem(LAST_KEY, id); } catch {}
  }

  _persistMemory(files = this.files, name = this.name, onStorageError, id = this.projectId) {
    // Explicit saves and file mutations are strict. Only the UI can opt into a temporary project.
    const data = JSON.stringify({ name, files, savedAt: Date.now() });
    try {
      id ??= crypto.randomUUID();
      localStorage.setItem(PROJECT_KEY + id, data);
      if (id !== this.projectId) this._rememberProject(id);
      this.projectId = id;
      return true;
    } catch (error) {
      if (!onStorageError) throw error;
      onStorageError(error);
      return false;
    }
  }

  loadMemoryProject(name, filesObj, persist = true, onStorageError) {
    const files = Object.create(null);
    for (const [k, v] of Object.entries(filesObj || {})) {
      const clean = k.replace(/\\/g, '/').replace(/^\/+/, '');
      files[clean] = String(v);
    }
    name = name || 'chaino-project';
    const temporary = persist && !this._persistMemory(files, name, onStorageError, null);
    if (!persist || temporary) this.projectId = null;
    this._diskContents.clear();
    this.mode = 'memory';
    this.name = name;
    this.files = files;
    this.dirHandle = null;
    this.dirty.clear();
    if (temporary) for (const rel of Object.keys(files)) this.dirty.add(rel);
    this._revision++;
  }

  createNewProject(name, template = 'basic', onStorageError) {
    const safeName = (name || 'my-chaino').trim() || 'my-chaino';
    const files =
      template === 'oled'
        ? {
            'config.sfon': "HOST = 'chaino',\nMCU = 'rp2040',\nBOARD = 'oled',\n",
            'main.sf': [
              'import chaino (Oled)',
              '',
              'let d = Oled()',
              'd.Text("Hello Chaino!").setXY(64, 24)',
              'let box = d.Rect(24, 14).setXY(64, 48)',
              'd.refresh()',
              'for i = 0, 20 do',
              '    box.setX(20 + i * 4)',
              '    d.refresh()',
              '    sleep(50)',
              'end',
              'print("OLED demo done")',
              'd.close()',
              '',
            ].join('\n'),
          }
        : {
            'config.sfon': "HOST = 'chaino',\nMCU = 'rp2040',\n",
            'main.sf': [
              t('projectComment'),
              'let led = Pin(25).setOutput(false)',
              'for i = 1, 5 do',
              '    led.high()',
              '    print("LED ON", i)',
              '    sleep(200)',
              '    led.low()',
              '    sleep(200)',
              'end',
              'led.close()',
              'print("done")',
              '',
            ].join('\n'),
          };
    this.loadMemoryProject(safeName, files, true, onStorageError);
  }

  async openLocalFolder() {
    if (!isLocalFolderSupported()) {
      throw localizedError('folderUnsupported');
    }
    const revision = this._revision;
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await this.refreshLocalFolder(handle, revision);
  }

  async refreshLocalFolder(handle = this.dirHandle, revision = this._revision) {
    if (!handle) return;
    await this._diskQueue;
    const loaded = Object.create(null);
    async function walk(dir, prefix) {
      for await (const [name, entry] of dir.entries()) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (!allowedPath(rel, entry.kind === 'directory')) continue;
        if (entry.kind === 'directory') {
          await walk(entry, rel);
        } else if (entry.kind === 'file') {
          const file = await entry.getFile();
          if (file.size <= MAX_FILE_BYTES) {
            loaded[rel] = await file.text();
          }
        }
      }
    }
    await walk(handle, '');
    if (revision !== this._revision) {
      throw localizedError('projectChangedReading');
    }
    this.dirHandle = handle;
    this.projectId = null;
    this._diskContents = new Map(Object.entries(loaded));
    this.mode = 'fs';
    this.name = handle.name;
    this.files = loaded;
    this.dirty.clear();
    this._revision++;
  }

  listFiles() {
    return Object.keys(this.files).sort((a, b) => {
      const aDir = a.includes('/') ? 0 : 1;
      const bDir = b.includes('/') ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.localeCompare(b);
    });
  }

  readFile(rel) {
    return this.files[rel] ?? null;
  }

  setInMemory(rel, content) {
    this.files[rel] = content;
    this.dirty.add(rel);
    this._revision++;
  }

  // Serialize disk mutations. Queued work must never migrate to a new project.
  _onDisk(operation) {
    const files = this.files;
    const dir = this.dirHandle;
    const result = this._diskQueue.then(() => {
      if (files !== this.files) throw localizedError('projectChanged');
      return operation(dir, files);
    });
    this._diskQueue = result.catch(() => {});
    return result;
  }

  async _parent(dir, rel, create) {
    const parts = rel.split('/');
    const name = parts.pop();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return { dir, name };
  }

  async _checkOriginal(dir, name, rel, files, confirmOverwrite) {
    const fh = await dir.getFileHandle(name);
    if (this._diskContents.has(rel) && typeof fh.getFile === 'function') {
      const file = await fh.getFile();
      if (file.size > MAX_FILE_BYTES || await file.text() !== this._diskContents.get(rel)) {
        if (files !== this.files || !confirmOverwrite?.(rel)) throw localizedError('diskChanged', rel);
      }
    }
    if (files !== this.files) throw localizedError('projectChanged');
    return fh;
  }

  async saveFile(rel, content, confirmOverwrite) {
    if (!Object.hasOwn(this.files, rel)) throw localizedError('missingFile', rel);
    const pending = this._lastSave.get(rel);
    if (pending?.files === this.files && pending.content === content && this.files[rel] === content) {
      return pending.promise;
    }
    if ((this.mode === 'fs' || this.projectId) && !this.dirty.has(rel) && this.files[rel] === content && !pending) {
      return;
    }
    this.setInMemory(rel, content);
    if (this.mode === 'memory') {
      this._persistMemory();
      this.dirty.clear();
      return;
    }
    const save = { files: this.files, content };
    this._lastSave.set(rel, save);
    try {
      save.promise = this._onDisk(async (root, files) => {
        if (!Object.hasOwn(files, rel)) throw localizedError('missingFile', rel);
        const { dir, name } = await this._parent(root, rel, false);
        const fh = await this._checkOriginal(dir, name, rel, files, confirmOverwrite);
        await writeFileHandle(fh, content);
        if (this.files === files) this._diskContents.set(rel, content);
        if (this.files === files && this._lastSave.get(rel) === save && files[rel] === content) {
          this.dirty.delete(rel);
        }
      });
      await save.promise;
    } finally {
      if (this._lastSave.get(rel) === save) this._lastSave.delete(rel);
    }
  }

  async saveAll(onStorageError) {
    if (!this.dirty.size) return true;
    if (this.mode === 'memory') {
      if (!this._persistMemory(this.files, this.name, onStorageError)) return false;
      this.dirty.clear();
      return true;
    }
    const files = this.files;
    for (const rel of [...this.dirty]) {
      if (this.files !== files) throw localizedError('projectChangedSaving');
      if (this.dirty.has(rel)) await this.saveFile(rel, files[rel]);
    }
    return true;
  }

  async createFile(rel, content = '') {
    const clean = newFilePath(rel);
    const duplicate = () => localizedError('duplicate', clean);
    if (Object.hasOwn(this.files, clean)) throw duplicate();
    if (this.mode === 'memory') {
      this._persistMemory({ ...this.files, [clean]: content });
      this.dirty.clear();
    } else {
      await this._onDisk(async (root, files) => {
        const { dir, name } = await this._parent(root, clean, true);
        // The folder view omits large or unsupported files. Never truncate one.
        try {
          await dir.getFileHandle(name);
          throw duplicate();
        } catch (e) {
          if (e.name !== 'NotFoundError') throw e;
        }
        const fh = await dir.getFileHandle(name, { create: true });
        if (content) await writeFileHandle(fh, content);
        if (this.files !== files) throw localizedError('projectChangedCreating');
        this._diskContents.set(clean, content);
      });
    }
    this.files[clean] = content;
    this._revision++;
    return clean;
  }

  async deleteFile(rel) {
    if (!Object.hasOwn(this.files, rel)) return;
    if (this.mode === 'memory') {
      const next = { ...this.files };
      delete next[rel];
      this._persistMemory(next);
      this.dirty.clear();
    } else {
      await this._onDisk(async (root, files) => {
        const { dir, name } = await this._parent(root, rel, false);
        await this._checkOriginal(dir, name, rel, files);
        await dir.removeEntry(name);
        if (this.files !== files) throw localizedError('projectChangedDeleting');
        this._diskContents.delete(rel);
      });
    }
    delete this.files[rel];
    this.dirty.delete(rel);
    this._revision++;
  }

  async renameFile(oldRel, newRel) {
    if (!Object.hasOwn(this.files, oldRel)) throw localizedError('missingFile', oldRel);
    const clean = newFilePath(newRel);
    if (clean === oldRel) return oldRel;
    const duplicate = () => localizedError('duplicate', clean);
    if (Object.hasOwn(this.files, clean)) throw duplicate();
    const content = this.files[oldRel];
    if (this.mode === 'memory') {
      const next = { ...this.files };
      delete next[oldRel];
      next[clean] = content;
      this._persistMemory(next);
      this.files = next;
      this.dirty.clear();
    } else {
      await this._onDisk(async (root, files) => {
        if (!Object.hasOwn(files, oldRel)) throw localizedError('missingFile', oldRel);
        if (Object.hasOwn(files, clean)) throw duplicate();
        const src = await this._parent(root, oldRel, false);
        await this._checkOriginal(src.dir, src.name, oldRel, files);
        const dst = await this._parent(root, clean, true);
        try {
          await dst.dir.getFileHandle(dst.name);
          throw duplicate();
        } catch (e) {
          if (e.name !== 'NotFoundError') throw e;
        }
        const fh = await dst.dir.getFileHandle(dst.name, { create: true });
        await writeFileHandle(fh, content);
        // Never remove a source changed during the copy.
        await this._checkOriginal(src.dir, src.name, oldRel, files);
        if (files[oldRel] !== content) throw localizedError('editedDuringSave');
        await src.dir.removeEntry(src.name);
        if (this.files !== files) throw localizedError('projectChangedRenaming');
        this._diskContents.delete(oldRel);
        this._diskContents.set(clean, content);
      });
      delete this.files[oldRel];
      this.files[clean] = content;
      this.dirty.delete(oldRel);
      this.dirty.delete(clean);
    }
    this._revision++;
    return clean;
  }

  exportProjectData() {
    return {
      format: 'chaino-project-v1',
      name: this.name || 'my-chaino',
      files: { ...this.files },
    };
  }

  static parseImportedProject(rawText, fallbackName = 'imported-project') {
    let parsed;
    try {
      parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
    } catch {
      throw localizedError('invalidBackup');
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
      throw localizedError('noFilesObject');
    }
    const cleanFiles = Object.create(null);
    let count = 0;
    for (const [rawKey, val] of Object.entries(parsed.files)) {
      const clean = String(rawKey).trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (clean.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw localizedError('invalidPath', rawKey);
      }
      if (typeof val !== 'string') {
        throw localizedError('invalidContents', clean);
      }
      cleanFiles[clean] = val;
      count++;
    }
    if (count === 0) {
      throw localizedError('emptyProject');
    }
    const name = (typeof parsed.name === 'string' && parsed.name.trim()) ? parsed.name.trim() : fallbackName;
    return { name, files: cleanFiles };
  }

  pickEntryFile(activeFile) {
    if (activeFile && activeFile.endsWith('.sf') && Object.prototype.hasOwnProperty.call(this.files, activeFile)) {
      if (activeFile !== 'init.sf') return activeFile;
    }
    if (Object.prototype.hasOwnProperty.call(this.files, 'main.sf')) return 'main.sf';
    const sf = this.listFiles().find((f) => f.endsWith('.sf') && f !== 'init.sf');
    return sf || this.listFiles().find((f) => f.endsWith('.sf')) || null;
  }
}
