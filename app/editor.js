import { language, t } from './i18n.js';
import { englishHelp } from './help-en.js';
// Lightweight Code Editor Wrapper:
// Loads Monaco Editor asynchronously from jsDelivr CDN (keeping the GitHub Pages repo tiny),
// wires SofiaScript syntax highlighting, auto-completion, signature help & diagnostics,
// and gracefully falls back to a built-in zero-dependency code editor if offline/blocked.

const MONACO_CDN_VS = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class CodeEditor {
  constructor(container, { onChange, onCursor, getExtraChainoClasses } = {}) {
    this.container = container;
    this.onChange = onChange || (() => {});
    this.onCursor = onCursor || (() => {});
    this.getExtraChainoClasses = getExtraChainoClasses || null;
    this.monaco = null;
    this.editor = null;
    this.baseApi = null;
    this.models = new Map();
    this.currentFile = null;
    this.suppressChange = false;
    this.usingFallback = false;
    this.fallbackArea = null;
    this.fallbackGutter = null;
    this.fallbackStore = new Map();
    this.pendingValue = null;
    this.pendingFile = null;
    this.pendingDiagnostics = [];
  }

  async init({ stdlibApi, langConfig }) {
    this._mountFallback();
    try {
      await this._loadMonaco(stdlibApi, langConfig);
    } catch (err) {
      console.warn('[editor] Monaco CDN load failed, using built-in lightweight editor:', err.message);
      this.usingFallback = true;
    }
  }

  _mountFallback() {
    this.container.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'fb-editor';
    const gutter = document.createElement('pre');
    gutter.className = 'fb-gutter';
    gutter.textContent = '1';
    const ta = document.createElement('textarea');
    ta.className = 'fb-textarea';
    ta.setAttribute('aria-label', t('codeEditor'));
    ta.spellcheck = false;
    ta.autocapitalize = 'off';
    ta.autocomplete = 'off';
    ta.addEventListener('input', () => {
      if (this.suppressChange) return;
      this._updateFallbackGutter();
      if (this.currentFile) {
        this.fallbackStore.set(this.currentFile, ta.value);
        this.onChange(this.currentFile, ta.value);
      }
    });
    ta.addEventListener('scroll', () => {
      gutter.scrollTop = ta.scrollTop;
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        this._handleFallbackTab(ta, e.shiftKey);
      }
    });
    ta.addEventListener('keyup', () => this._emitFallbackCursor());
    ta.addEventListener('click', () => this._emitFallbackCursor());
    wrap.appendChild(gutter);
    wrap.appendChild(ta);
    this.container.appendChild(wrap);
    this.fallbackWrap = wrap;
    this.fallbackGutter = gutter;
    this.fallbackArea = ta;
  }

  _handleFallbackTab(ta, isShift) {
    if (ta.readOnly) return;
    const val = ta.value;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;

    if (!isShift && (start === end || !val.slice(start, end).includes('\n'))) {
      ta.value = val.slice(0, start) + '    ' + val.slice(end);
      ta.selectionStart = ta.selectionEnd = start + 4;
      ta.dispatchEvent(new Event('input'));
      this._emitFallbackCursor();
      return;
    }

    const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    const effectiveEnd = end > lineStart && val[end - 1] === '\n' ? end - 1 : end;
    const nextNl = val.indexOf('\n', effectiveEnd);
    const lineEnd = nextNl < 0 ? val.length : nextNl;
    const block = val.slice(lineStart, lineEnd);
    const lines = block.split('\n');

    let firstDelta = 0;
    let totalDelta = 0;
    const updated = lines.map((line, idx) => {
      if (!isShift) {
        if (idx === 0) firstDelta = 4;
        totalDelta += 4;
        return '    ' + line;
      }
      let remove = 0;
      if (line.startsWith('\t')) {
        remove = 1;
      } else {
        while (remove < 4 && line[remove] === ' ') remove++;
      }
      if (idx === 0) firstDelta = -remove;
      totalDelta -= remove;
      return line.slice(remove);
    });

    ta.value = val.slice(0, lineStart) + updated.join('\n') + val.slice(lineEnd);
    const newStart = Math.max(lineStart, start + firstDelta);
    const newEnd = start === end ? newStart : Math.max(newStart, end + totalDelta);
    ta.selectionStart = newStart;
    ta.selectionEnd = newEnd;
    ta.dispatchEvent(new Event('input'));
    this._emitFallbackCursor();
  }

  _updateFallbackGutter() {
    if (!this.fallbackArea || !this.fallbackGutter) return;
    const lines = this.fallbackArea.value.split('\n').length;
    let out = '';
    for (let i = 1; i <= lines; i++) out += `${i}\n`;
    this.fallbackGutter.textContent = out;
  }

  _emitFallbackCursor() {
    if (!this.fallbackArea) return;
    const before = this.fallbackArea.value.slice(0, this.fallbackArea.selectionStart);
    const parts = before.split('\n');
    this.onCursor(parts.length, parts[parts.length - 1].length + 1);
  }

  setLanguage() {
    this.fallbackArea?.setAttribute('aria-label', t('codeEditor'));
    this.editor?.updateOptions({ ariaLabel: t('codeEditor') });
    this.baseApi = this.completionApis?.[language] || null;
    this.editor?.trigger('language', 'hideSuggestWidget');
    this.editor?.trigger('language', 'editor.action.hideHover');
  }

  _buildCompletionApi() {
    if (!this.baseApi) return null;
    const extra = this.getExtraChainoClasses ? this.getExtraChainoClasses(this.baseApi) : null;
    if (!extra || Object.keys(extra).length === 0) return this.baseApi;
    const chainoMod = this.baseApi.modules?.chaino;
    if (!chainoMod) return this.baseApi;
    return {
      ...this.baseApi,
      modules: {
        ...this.baseApi.modules,
        chaino: {
          ...chainoMod,
          classes: {
            ...chainoMod.classes,
            ...extra,
          },
        },
      },
    };
  }

  async _loadMonaco(stdlibApi, langConfig) {
    // Load Sofia helper scripts (local lightweight files)
    if (!window.SofiaLanguage) {
      await loadScript('./assets/vendor/sofia-language.js');
    }
    if (!window.SofiaComplete) {
      await loadScript('./assets/vendor/sofia-complete.js');
    }
    if (!window.ChainoApi) {
      await loadScript('./assets/vendor/chaino-api.js');
    }

    // Load Monaco AMD loader from jsDelivr CDN
    if (!window.require || !window.require.config) {
      await loadScript(`${MONACO_CDN_VS}/loader.js`);
    }

    const monaco = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Monaco CDN timeout')), 10000);
      window.require.config({ paths: { vs: MONACO_CDN_VS } });
      window.MonacoEnvironment = {
        getWorkerUrl() {
          const code = `self.MonacoEnvironment = { baseUrl: '${MONACO_CDN_VS}/..' }; importScripts('${MONACO_CDN_VS}/base/worker/workerMain.js');`;
          return `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
        },
      };
      window.require(
        ['vs/editor/editor.main'],
        (m) => {
          clearTimeout(timer);
          resolve(m || window.monaco);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });

    this.monaco = monaco;
    if (window.SofiaLanguage && langConfig) {
      await window.SofiaLanguage.register(monaco, {
        configJson: langConfig,
        grammar: 'monarch',
      });
    } else {
      monaco.languages.register({ id: 'sofia', extensions: ['.sf'] });
    }
    // Register standalone SFON language so config.sfon gets clean syntax highlighting
    // without triggering SofiaScript code completions.
    monaco.languages.register({ id: 'sfon', extensions: ['.sfon'] });
    monaco.languages.setLanguageConfiguration('sfon', {
      comments: { lineComment: '--', blockComment: ['--[[', ']]'] },
      brackets: [['{', '}']],
      autoClosingPairs: [
        { open: '{', close: '}' },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
      ],
    });
    monaco.languages.setMonarchTokensProvider('sfon', {
      tokenizer: {
        root: [
          [/--\[\[/, 'comment', '@blockComment'],
          [/--.*$/, 'comment'],
          [/\b(?:true|false)\b/, 'keyword'],
          [/([a-zA-Z_][a-zA-Z_0-9]*)(\s*)(=)/, ['attribute.name', '', 'delimiter']],
          [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, 'number'],
          [/"([^"\\]|\\.)*"/, 'string'],
          [/'([^'\\]|\\.)*'/, 'string'],
          [/[{}]/, '@brackets'],
          [/[=,]/, 'delimiter'],
        ],
        blockComment: [
          [/[^\]]+/, 'comment'],
          [/\]\]/, 'comment', '@pop'],
          [/\]/, 'comment'],
        ],
      },
    });
    if (window.SofiaComplete && window.ChainoApi && stdlibApi) {
      try {
        const ko = window.ChainoApi.mergeWithStdlib(stdlibApi);
        const en = JSON.parse(JSON.stringify(ko, (key, value) =>
          key === 'doc' && Object.hasOwn(englishHelp, value) ? englishHelp[value] : value));
        this.completionApis = { en, ko };
        this.setLanguage();
        window.SofiaComplete.register(monaco, () => this._buildCompletionApi());
      } catch (e) {
        console.warn('[editor] SofiaComplete register failed:', e);
      }
    }

    // Capture current fallback content before replacing
    const curFile = this.currentFile;
    const curVal = this.fallbackArea ? this.fallbackArea.value : '';
    if (curFile) this.fallbackStore.set(curFile, curVal);

    this.container.innerHTML = '';
    this.fallbackArea = null;
    this.fallbackGutter = null;
    this.usingFallback = false;

    this.editor = monaco.editor.create(this.container, {
      theme: window.SofiaLanguage ? 'sofia-dark' : 'vs-dark',
      language: 'sofia',
      ariaLabel: t('codeEditor'),
      fontSize: 13.5,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      tabSize: 4,
      insertSpaces: true,
      renderWhitespace: 'selection',
      smoothScrolling: true,
    });

    this.editor.onDidChangeModelContent(() => {
      if (this.suppressChange || !this.currentFile) return;
      this.onChange(this.currentFile, this.editor.getValue());
    });
    this.editor.onDidChangeCursorPosition((e) => {
      this.onCursor(e.position.lineNumber, e.position.column);
    });

    if (curFile) {
      this.openFile(curFile, curVal);
    }
    if (this.pendingDiagnostics.length) {
      this.setDiagnostics(this.pendingDiagnostics);
    }
  }

  _langFor(file) {
    if (!file) return 'plaintext';
    if (file.endsWith('.sf')) return 'sofia';
    if (file.endsWith('.sfon')) return 'sfon';
    if (file.endsWith('.md')) return 'markdown';
    if (file.endsWith('.json') || file.endsWith('.api')) return 'json';
    return 'plaintext';
  }

  openFile(rel, content) {
    this.currentFile = rel;
    if (this.editor && this.monaco) {
      let model = this.models.get(rel);
      const uri = this.monaco.Uri.parse(`inmemory://chaino/${encodeURIComponent(rel)}`);
      if (!model || model.isDisposed()) {
        model = this.monaco.editor.createModel(content, this._langFor(rel), uri);
        this.models.set(rel, model);
        if (this.pendingDiagnostics.length) this.setDiagnostics(this.pendingDiagnostics);
      } else if (model.getValue() !== content) {
        this.suppressChange = true;
        model.setValue(content);
        this.suppressChange = false;
      }
      this.suppressChange = true;
      this.editor.setModel(model);
      this.suppressChange = false;
      this.editor.focus();
      const pos = this.editor.getPosition();
      if (pos) this.onCursor(pos.lineNumber, pos.column);
    } else if (this.fallbackArea) {
      this.suppressChange = true;
      this.fallbackArea.readOnly = false;
      this.fallbackArea.value = content;
      this.fallbackStore.set(rel, content);
      this._updateFallbackGutter();
      this.suppressChange = false;
      this.onCursor(1, 1);
    }
  }

  closeActiveFile() {
    this.currentFile = null;
    if (this.editor) {
      this.suppressChange = true;
      this.editor.setModel(null);
      this.suppressChange = false;
    }
    if (this.fallbackArea) {
      this.suppressChange = true;
      this.fallbackArea.readOnly = true;
      this.fallbackArea.value = '';
      this._updateFallbackGutter();
      this.suppressChange = false;
    }
  }

  disposeModel(rel) {
    const model = this.models.get(rel);
    if (model && !model.isDisposed()) model.dispose();
    this.models.delete(rel);
    this.fallbackStore.delete(rel);
    if (this.currentFile === rel) {
      this.closeActiveFile();
    }
  }

  getValue() {
    if (this.editor) return this.editor.getValue();
    if (this.fallbackArea) return this.fallbackArea.value;
    return '';
  }

  hasModuleImport(moduleName) {
    const cur = this.getValue();
    const re = new RegExp(`^\\s*import\\s+${escapeRegExp(moduleName)}(?:\\s|\\(|$)`);
    for (const rawLine of cur.split(/\r?\n/)) {
      const code = rawLine.replace(/--.*$/, '');
      if (re.test(code)) return true;
    }
    return false;
  }

  insertAtTop(lineText) {
    const cur = this.getValue();
    if (cur.includes(lineText)) return false;
    const next = `${lineText}\n${cur}`;
    if (this.editor) {
      const model = this.editor.getModel();
      if (model) {
        model.pushEditOperations(
          [],
          [{ range: new this.monaco.Range(1, 1, 1, 1), text: `${lineText}\n` }],
          () => null,
        );
        return true;
      }
    } else if (this.fallbackArea) {
      this.fallbackArea.value = next;
      this._updateFallbackGutter();
      if (this.currentFile) this.onChange(this.currentFile, next);
      return true;
    }
    return false;
  }

  revealLine(line) {
    const targetLine = Math.max(1, Number(line) || 1);
    if (this.editor) {
      this.editor.revealLineInCenter(targetLine);
      this.editor.setPosition({ lineNumber: targetLine, column: 1 });
      this.editor.focus();
    } else if (this.fallbackArea) {
      const ta = this.fallbackArea;
      const lines = ta.value.split('\n');
      const clamped = Math.min(targetLine, lines.length);
      let pos = 0;
      for (let i = 0; i < clamped - 1; i++) pos += lines[i].length + 1;
      ta.focus();
      ta.setSelectionRange(pos, pos);
      const lineH = parseFloat(window.getComputedStyle(ta).lineHeight) || 20.25;
      ta.scrollTop = Math.max(0, (clamped - 1) * lineH - Math.max(0, (ta.clientHeight - lineH) / 2));
      if (this.fallbackGutter) this.fallbackGutter.scrollTop = ta.scrollTop;
      this._emitFallbackCursor();
    }
  }

  setDiagnostics(diagnostics) {
    this.pendingDiagnostics = diagnostics || [];
    if (!this.monaco) return;
    const byFile = new Map();
    for (const d of this.pendingDiagnostics) {
      const f = (d.file || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!byFile.has(f)) byFile.set(f, []);
      byFile.get(f).push({
        startLineNumber: Math.max(1, d.line || 1),
        endLineNumber: Math.max(1, d.line || 1),
        startColumn: 1,
        endColumn: 200,
        message: d.message || '',
        severity:
          d.severity === 'warning'
            ? this.monaco.MarkerSeverity.Warning
            : this.monaco.MarkerSeverity.Error,
      });
    }
    for (const [rel, model] of this.models.entries()) {
      if (model.isDisposed()) continue;
      this.monaco.editor.setModelMarkers(model, 'chaino', byFile.get(rel) || []);
    }
  }

  clearModels() {
    this.currentFile = null;
    this.pendingDiagnostics = [];
    this.editor?.setModel(null);
    if (this.fallbackArea) {
      this.fallbackArea.readOnly = true;
      this.fallbackArea.value = '';
      this._updateFallbackGutter();
    }
    for (const m of this.models.values()) {
      if (!m.isDisposed()) m.dispose();
    }
    this.models.clear();
    this.fallbackStore.clear();
  }

  isMonacoReady() {
    return !!this.editor;
  }

  layout() {
    if (this.editor) {
      this.editor.layout();
    }
  }
}
