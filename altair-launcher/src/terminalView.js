import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';

(() => {
  const terminals = new Map();

  const ALTAIR_TERMINAL_THEME = {
    background: '#0a0e14',
    foreground: '#edf2f7',
    cursor: '#58a6ff',
    cursorAccent: '#0a0e14',
    selectionBackground: 'rgba(88, 166, 255, 0.30)',
    selectionForeground: '#ffffff',
    black: '#151b23',
    red: '#f85149',
    green: '#3fb950',
    yellow: '#e3b341',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#c4d4e3',
    brightBlack: '#6d8196',
    brightRed: '#ff7b72',
    brightGreen: '#56d364',
    brightYellow: '#f2cc60',
    brightBlue: '#79b8ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#edf2f7',
  };

  function create(container, { id, title, settings, onData, onResize, openLink, onSearchShortcut }) {
    const terminal = new Terminal({
      allowProposedApi: false,
      cursorBlink: true,
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace',
      fontSize: settings.fontSize || 13,
      lineHeight: 1.25,
      scrollback: settings.scrollback || 5000,
      convertEol: false,
      theme: ALTAIR_TERMINAL_THEME,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(search);
    terminal.loadAddon(new WebLinksAddon((_event, uri) => openLink(uri)));
    terminal.open(container);

    let outputBuffer = '';
    let renderQueued = false;
    let resizeFrame = 0;
    let lastCols = 0;
    let lastRows = 0;

    const renderPendingOutput = () => {
      renderQueued = false;
      if (!outputBuffer) return;
      const next = outputBuffer;
      outputBuffer = '';
      terminal.write(next);
    };

    const fitNow = () => {
      if (!container.isConnected || container.clientWidth < 16 || container.clientHeight < 16) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      if (terminal.cols >= 2 && terminal.rows >= 1 && (terminal.cols !== lastCols || terminal.rows !== lastRows)) {
        lastCols = terminal.cols;
        lastRows = terminal.rows;
        onResize(id, terminal.cols, terminal.rows);
      }
    };

    const scheduleFit = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        fitNow();
      });
    };

    const observer = new ResizeObserver(scheduleFit);
    observer.observe(container);

    terminal.onData(onData);
    terminal.onResize(({ cols, rows }) => {
      if (cols >= 2 && rows >= 1 && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols;
        lastRows = rows;
        onResize(id, cols, rows);
      }
    });

    const pasteFromClipboard = () => {
      void window.altair.readTerminalClipboard().then((text) => {
        if (text) terminal.paste(text);
      });
    };

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      const mod = event.ctrlKey || event.metaKey;

      if (mod && event.shiftKey && key === 'c') {
        const selected = terminal.getSelection();
        if (selected) void window.altair.writeTerminalClipboard(selected);
        return false;
      }
      if (mod && event.shiftKey && key === 'v') {
        pasteFromClipboard();
        return false;
      }
      if (mod && !event.shiftKey && !event.altKey && key === 'v') {
        pasteFromClipboard();
        return false;
      }
      if (mod && !event.shiftKey && !event.altKey && key === 'c' && terminal.hasSelection()) {
        void window.altair.writeTerminalClipboard(terminal.getSelection());
        terminal.clearSelection();
        return false;
      }
      if (mod && event.shiftKey && key === 'f') {
        if (typeof onSearchShortcut === 'function') onSearchShortcut();
        return false;
      }
      return true;
    });

    const handleContextMenu = (event) => {
      event.preventDefault();
      if (terminal.hasSelection()) {
        void window.altair.writeTerminalClipboard(terminal.getSelection());
        terminal.clearSelection();
      } else {
        pasteFromClipboard();
      }
    };
    container.addEventListener('contextmenu', handleContextMenu);

    fitNow();
    terminal.focus();

    const instance = {
      id,
      title,
      terminal,
      fit,
      search,
      observer,
      fitNow,
      setFontSize(size) {
        terminal.options.fontSize = size;
        fitNow();
      },
      write(data) {
        outputBuffer += data;
        if (outputBuffer.length > 1_000_000) outputBuffer = outputBuffer.slice(-1_000_000);
        if (!renderQueued) {
          renderQueued = true;
          requestAnimationFrame(renderPendingOutput);
        }
      },
      dispose() {
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        container.removeEventListener('contextmenu', handleContextMenu);
        observer.disconnect();
        terminal.dispose();
        terminals.delete(id);
      },
      findNext(query) {
        return search.findNext(query, { incremental: true, regex: false, wholeWord: false, caseSensitive: false });
      },
      findPrevious(query) {
        return search.findPrevious(query, { incremental: true, regex: false, wholeWord: false, caseSensitive: false });
      },
    };
    terminals.set(id, instance);
    return instance;
  }

  window.AltairTerminal = { create, terminals };
})();
