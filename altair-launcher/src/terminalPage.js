// Mengelola halaman Terminal dan integrasi Google Antigravity CLI (agy) di Altair Launcher.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  let translate = (key) => key;
  let toastFn = () => {};
  let terminalSettings = { defaultShell: 'powershell', fontSize: 13, scrollback: 5000, defaultCwd: '', agyAutoAllow: true, agyModel: '' };
  let terminalStatus = null;
  let statusPromise = null;
  let agyModels = [];
  let agyModelsLoading = false;
  let agyModelsLoaded = false;
  let agyModelsPromise = null;
  let viewPromise = null;
  let currentCwd = '';
  let activeTabId = '';
  let maximized = false;
  let creating = false;
  const sessions = new Map();

  const t = (key) => translate(key);

  function make(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = String(value);
    return element;
  }

  function showError(message) {
    const banner = $('#terminal-error');
    if (!banner) return;
    banner.textContent = message || '';
    banner.hidden = !message;
  }

  function shortFolderName(folderPath) {
    if (!folderPath) return '—';
    const parts = String(folderPath).split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : folderPath;
  }

  function fitActiveSoon() {
    requestAnimationFrame(() => {
      const session = sessions.get(activeTabId);
      if (session && $('#page-terminal')?.classList.contains('active')) {
        session.instance.fitNow();
      }
    });
  }

  function loadTerminalBundle() {
    if (window.AltairTerminal) return Promise.resolve();
    if (viewPromise) return viewPromise;
    viewPromise = new Promise((resolve, reject) => {
      const stylesheet = document.createElement('link');
      stylesheet.rel = 'stylesheet';
      stylesheet.href = './terminal.bundle.css';
      stylesheet.dataset.altairTerminal = 'true';
      document.head.append(stylesheet);

      const script = document.createElement('script');
      script.src = './terminal.bundle.js';
      script.onload = () => resolve();
      script.onerror = () => {
        viewPromise = null;
        reject(new Error(t('terminalBundleFailed')));
      };
      document.body.append(script);
    });
    return viewPromise;
  }

  async function refreshAntigravityModels(force = false) {
    if (agyModelsPromise && !force) return agyModelsPromise;
    if (typeof window.altair?.getAntigravityModels !== 'function') return [];
    agyModelsLoading = true;
    renderAgyModelSelector();
    agyModelsPromise = (async () => {
      try {
        const result = await window.altair.getAntigravityModels(force);
        if (result?.ok && Array.isArray(result.models)) {
          agyModels = result.models;
        } else if (!result?.available) {
          agyModels = [];
        }
        agyModelsLoaded = true;
        return agyModels;
      } catch {
        return agyModels;
      } finally {
        agyModelsLoading = false;
        agyModelsPromise = null;
        renderAgyModelSelector();
      }
    })();
    return agyModelsPromise;
  }

  async function refreshStatus(force = false) {
    if (statusPromise && !force) return statusPromise;
    const refreshButton = $('#terminal-refresh-status');
    if (refreshButton) refreshButton.disabled = true;
    statusPromise = (async () => {
      const result = await window.altair.getTerminalStatus();
      if (!result.ok) throw new Error(result.error || t('terminalStatusFailed'));
      terminalStatus = result;
      terminalSettings = result.settings || terminalSettings;
      currentCwd = result.defaultCwd || currentCwd;
      render();
      if (result.antigravity?.available) {
        void refreshAntigravityModels(force);
      } else {
        agyModels = [];
        agyModelsLoaded = true;
        renderAgyModelSelector();
      }
      return result;
    })();
    try {
      return await statusPromise;
    } catch (error) {
      showError(error.message || t('terminalStatusFailed'));
      return null;
    } finally {
      statusPromise = null;
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  async function ensureReady() {
    await Promise.all([loadTerminalBundle(), terminalStatus ? Promise.resolve(terminalStatus) : refreshStatus()]);
  }

  function renderStatusHeader() {
    const chip = $('#terminal-agy-chip');
    const chipText = $('#terminal-agy-status-text');
    const banner = $('#terminal-agy-banner');
    const installCode = $('#terminal-agy-install-cmd');
    const copyCmdBtn = $('#terminal-agy-copy-cmd');
    const agyButtons = [$('#terminal-launch-agy'), $('#terminal-empty-launch-agy')].filter(Boolean);
    const agy = terminalStatus?.antigravity;
    const supported = terminalStatus ? terminalStatus.supported !== false : true;

    if (chip && chipText) {
      chip.classList.toggle('ready', Boolean(agy?.available));
      chip.classList.toggle('missing', Boolean(terminalStatus && !agy?.available));
      if (!terminalStatus) {
        chipText.textContent = t('terminalCheckingAgy');
        chip.title = '';
      } else if (agy?.available) {
        const versionSuffix = agy.version ? ` · ${agy.version}` : '';
        chipText.textContent = `${t('terminalAgyReady')}${versionSuffix}`;
        chip.title = agy.path || 'agy';
      } else {
        chipText.textContent = t('terminalAgyMissing');
        chip.title = t('terminalAgyMissingHint');
      }
    }

    if (banner) {
      const showMissingBanner = Boolean(terminalStatus && supported && !agy?.available);
      banner.hidden = !showMissingBanner;
      if (installCode) {
        installCode.textContent = agy?.installCommand || 'winget install Google.AntigravityCLI';
        installCode.hidden = !agy?.installCommand;
      }
      if (copyCmdBtn) copyCmdBtn.hidden = !agy?.installCommand;
    }

    if (terminalStatus && !supported) {
      showError(terminalStatus.supportError || t('terminalUnsupported'));
    }

    for (const button of agyButtons) {
      button.disabled = creating || !supported;
    }
    const autoAllowInput = $('#terminal-agy-auto-allow');
    if (autoAllowInput) {
      autoAllowInput.checked = terminalSettings.agyAutoAllow !== false;
      autoAllowInput.disabled = !supported;
    }
  }

  function renderAgyModelSelector() {
    const select = $('#terminal-agy-model-select');
    if (!select) return;
    const agyAvailable = terminalStatus ? Boolean(terminalStatus.antigravity?.available) : true;
    const supported = terminalStatus ? terminalStatus.supported !== false : true;
    const selectedModel = typeof terminalSettings.agyModel === 'string' ? terminalSettings.agyModel : '';

    select.replaceChildren();
    const defaultOption = make('option', '', t('terminalAgyModelDefault'));
    defaultOption.value = '';
    select.append(defaultOption);

    if (agyModelsLoading && agyModels.length === 0) {
      const loadingOption = make('option', '', t('terminalAgyModelLoading'));
      loadingOption.value = '__loading__';
      loadingOption.disabled = true;
      select.append(loadingOption);
    }

    for (const model of agyModels) {
      const option = make('option', '', model.label || model.id);
      option.value = model.id;
      option.title = model.id;
      select.append(option);
    }

    if (selectedModel && !agyModels.some((item) => item.id === selectedModel)) {
      const customOption = make('option', '', selectedModel);
      customOption.value = selectedModel;
      select.append(customOption);
    }

    select.value = selectedModel;
    select.disabled = creating || !supported || !agyAvailable;
  }

  function renderProfileSelector() {
    const select = $('#terminal-profile-select');
    if (!select) return;
    const previous = select.value;
    const shells = (terminalStatus?.profiles || []).filter((item) => item.kind === 'shell');
    select.replaceChildren();
    if (!shells.length) {
      const option = make('option', '', 'PowerShell');
      option.value = terminalSettings.defaultShell || 'powershell';
      select.append(option);
      return;
    }
    for (const profile of shells) {
      const label = profile.available ? profile.label : `${profile.label} (${t('terminalUnavailable')})`;
      const option = make('option', '', label);
      option.value = profile.id;
      option.disabled = !profile.available;
      select.append(option);
    }
    const preferred = shells.some((item) => item.id === previous && item.available)
      ? previous
      : shells.some((item) => item.id === terminalSettings.defaultShell && item.available)
        ? terminalSettings.defaultShell
        : shells.find((item) => item.available)?.id || shells[0].id;
    select.value = preferred;

    const supported = terminalStatus ? terminalStatus.supported !== false : true;
    const hasShell = shells.some((item) => item.available);
    const newShellBtn = $('#terminal-new-shell');
    const emptyShellBtn = $('#terminal-empty-launch-shell');
    if (newShellBtn) newShellBtn.disabled = creating || !supported || !hasShell;
    if (emptyShellBtn) emptyShellBtn.disabled = creating || !supported || !hasShell;
  }

  function renderCwdDisplay() {
    const label = $('#terminal-cwd-label');
    const btn = $('#terminal-cwd-btn');
    const resetBtn = $('#terminal-cwd-reset');
    const emptyCwd = $('#terminal-empty-cwd');
    const displayPath = currentCwd || '—';
    if (label) label.textContent = shortFolderName(displayPath);
    if (btn) btn.title = `${t('terminalWorkingDir')}: ${displayPath}`;
    if (emptyCwd) emptyCwd.textContent = displayPath;
    if (resetBtn) resetBtn.hidden = !terminalSettings.defaultCwd;
  }

  function renderTabs() {
    const bar = $('#terminal-tabs-bar');
    const list = $('#terminal-tabs-list');
    const panes = $('#terminal-panes');
    const empty = $('#terminal-empty');
    const closeAllBtn = $('#terminal-close-all');
    const clearBtn = $('#terminal-clear');
    const fontLabel = $('#terminal-font-label');

    if (fontLabel) fontLabel.textContent = `${terminalSettings.fontSize}px`;
    if (clearBtn) clearBtn.disabled = !sessions.has(activeTabId);

    if (!list || !panes || !empty || !bar) return;
    list.replaceChildren();
    const hasSessions = sessions.size > 0;
    bar.hidden = !hasSessions;
    empty.hidden = hasSessions;
    panes.hidden = !hasSessions;
    if (closeAllBtn) closeAllBtn.hidden = sessions.size < 2;

    for (const [id, session] of sessions) {
      const isSelected = id === activeTabId;
      const tab = make('div', `terminal-tab${isSelected ? ' selected' : ''}${session.exited ? ' exited' : ''}`);
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(isSelected));
      const modeSuffix = session.isAntigravity && session.skipPermissions ? ' · --dangerously-skip-permissions' : '';
      const modelSuffix = session.isAntigravity && session.model ? ` · --model ${session.model}` : '';
      tab.title = `${session.title}${modelSuffix}${modeSuffix} · ${session.cwd}`;

      const selectBtn = make('button', 'terminal-tab-select');
      selectBtn.type = 'button';
      selectBtn.append(
        make('span', `terminal-tab-dot${session.exited ? ' exited' : session.isAntigravity ? ' agy' : ' live'}`),
        make('span', 'terminal-tab-label', session.title),
      );
      selectBtn.addEventListener('click', () => selectTab(id));
      selectBtn.addEventListener('dblclick', () => {
        const nextTitle = window.prompt(t('terminalRenamePrompt'), session.title);
        if (nextTitle && nextTitle.trim()) {
          session.title = nextTitle.trim().slice(0, 60);
          renderTabs();
        }
      });
      tab.append(selectBtn);

      if (session.exited) {
        const restartBtn = make('button', 'terminal-tab-action', '↻');
        restartBtn.type = 'button';
        restartBtn.title = t('terminalRestartSession');
        restartBtn.setAttribute('aria-label', t('terminalRestartSession'));
        restartBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          void restartTab(id);
        });
        tab.append(restartBtn);
      }

      const closeBtn = make('button', 'terminal-tab-action terminal-tab-close', '×');
      closeBtn.type = 'button';
      closeBtn.title = t('close');
      closeBtn.setAttribute('aria-label', `${t('close')}: ${session.title}`);
      closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void closeTab(id);
      });
      tab.append(closeBtn);

      list.append(tab);
      session.pane.hidden = !isSelected;
    }
  }

  function render() {
    const page = $('#page-terminal');
    if (page) page.classList.toggle('terminal-maximized', maximized);
    $('#terminal-maximize')?.classList.toggle('active-toggle', maximized);
    renderStatusHeader();
    renderAgyModelSelector();
    renderProfileSelector();
    renderCwdDisplay();
    renderTabs();
  }

  function selectTab(terminalId) {
    if (!sessions.has(terminalId)) return;
    activeTabId = terminalId;
    renderTabs();
    fitActiveSoon();
    sessions.get(terminalId).instance.terminal.focus();
  }

  function toggleSearchBar(forceOpen = null) {
    const bar = $('#terminal-search-bar');
    const input = $('#terminal-search-input');
    if (!bar || !input) return;
    const shouldOpen = forceOpen === null ? bar.hidden : Boolean(forceOpen);
    bar.hidden = !shouldOpen;
    $('#terminal-search-toggle')?.classList.toggle('active-toggle', shouldOpen);
    if (shouldOpen) {
      input.focus();
      input.select();
    } else {
      sessions.get(activeTabId)?.instance.terminal.focus();
    }
  }

  async function launchSession(profile, customCwd = '', customModel = undefined) {
    if (creating) return;
    creating = true;
    showError('');
    render();
    try {
      await ensureReady();
      if (terminalStatus && terminalStatus.supported === false) {
        throw new Error(terminalStatus.supportError || t('terminalUnsupported'));
      }
      const targetCwd = customCwd || currentCwd;
      const requestedModel = profile === 'antigravity'
        ? (customModel !== undefined ? customModel : (terminalSettings.agyModel || ''))
        : '';
      const result = await window.altair.createTerminal({
        profile,
        cwd: targetCwd,
        cols: 100,
        rows: 30,
        skipPermissions: terminalSettings.agyAutoAllow !== false,
        model: requestedModel,
      });
      if (!result.ok) {
        if (result.code === 'antigravity-not-installed') {
          await refreshStatus(true);
        }
        throw new Error(result.error || t('terminalOpenFailed'));
      }

      const meta = result.session;
      const matchedModel = meta.model ? agyModels.find((item) => item.id === meta.model) : null;
      const displayTitle = meta.isAntigravity && meta.model
        ? `agy · ${matchedModel?.label || meta.model}`
        : meta.title;
      const panesContainer = $('#terminal-panes');
      const pane = make('div', 'terminal-pane');
      pane.dataset.terminalId = meta.terminalId;
      panesContainer.append(pane);
      panesContainer.hidden = false;
      $('#terminal-empty').hidden = true;

      let instance;
      try {
        instance = window.AltairTerminal.create(pane, {
          id: meta.terminalId,
          title: displayTitle,
          settings: result.settings || terminalSettings,
          onData(data) {
            window.altair.writeTerminal({ terminalId: meta.terminalId, data })
              .then((response) => {
                if (!response.ok && sessions.has(meta.terminalId) && !sessions.get(meta.terminalId).exited) {
                  showError(response.error || t('terminalWriteFailed'));
                }
              })
              .catch((error) => showError(error.message || t('terminalWriteFailed')));
          },
          onResize(_id, columns, rows) {
            window.altair.resizeTerminal({ terminalId: meta.terminalId, columns, rows })
              .catch(() => {});
          },
          openLink(url) {
            window.altair.openTerminalExternal(url)
              .then((response) => {
                if (!response.ok) showError(response.error || t('terminalLinkFailed'));
              })
              .catch((error) => showError(error.message || t('terminalLinkFailed')));
          },
          onSearchShortcut() {
            toggleSearchBar(true);
          },
        });
      } catch (error) {
        pane.remove();
        await window.altair.closeTerminal(meta.terminalId);
        throw error;
      }

      sessions.set(meta.terminalId, {
        ...meta,
        title: displayTitle,
        pane,
        instance,
        exited: false,
      });
      activeTabId = meta.terminalId;
      renderTabs();
      fitActiveSoon();
      instance.terminal.focus();
    } catch (error) {
      showError(error.message || t('terminalOpenFailed'));
    } finally {
      creating = false;
      render();
    }
  }

  async function restartTab(terminalId) {
    const existing = sessions.get(terminalId);
    if (!existing) return;
    const { profile, cwd, model } = existing;
    await closeTab(terminalId);
    await launchSession(profile, cwd, model);
  }

  async function closeTab(terminalId) {
    const session = sessions.get(terminalId);
    if (!session) return;
    const result = await window.altair.closeTerminal(terminalId);
    if (!result.ok) showError(result.error || t('terminalCloseFailed'));
    session.instance.dispose();
    session.pane.remove();
    sessions.delete(terminalId);
    if (activeTabId === terminalId) {
      activeTabId = [...sessions.keys()].pop() || '';
    }
    renderTabs();
    if (activeTabId) selectTab(activeTabId);
  }

  async function closeAllTabs() {
    const result = await window.altair.closeAllTerminals();
    if (!result.ok) showError(result.error || t('terminalCloseFailed'));
    for (const session of sessions.values()) {
      session.instance.dispose();
      session.pane.remove();
    }
    sessions.clear();
    activeTabId = '';
    renderTabs();
  }

  async function adjustFontSize(delta) {
    const nextSize = Math.min(24, Math.max(10, (terminalSettings.fontSize || 13) + delta));
    if (nextSize === terminalSettings.fontSize) return;
    const result = await window.altair.saveTerminalSettings({ fontSize: nextSize });
    if (!result.ok) {
      showError(result.error || t('terminalSettingsFailed'));
      return;
    }
    terminalSettings = result.settings;
    for (const session of sessions.values()) {
      session.instance.setFontSize(nextSize);
    }
    renderTabs();
  }

  async function chooseWorkingDirectory() {
    showError('');
    const result = await window.altair.chooseTerminalCwd();
    if (!result.ok) {
      showError(result.error || t('terminalCwdFailed'));
      return;
    }
    if (result.canceled) return;
    currentCwd = result.cwd;
    terminalSettings = result.settings || terminalSettings;
    renderCwdDisplay();
    toastFn(t('terminalCwdUpdated'), 'success');
  }

  async function resetWorkingDirectory() {
    showError('');
    const result = await window.altair.saveTerminalSettings({ defaultCwd: '' });
    if (!result.ok) {
      showError(result.error || t('terminalSettingsFailed'));
      return;
    }
    terminalSettings = result.settings || terminalSettings;
    currentCwd = result.defaultCwd || currentCwd;
    renderCwdDisplay();
    toastFn(t('terminalCwdResetToast'), 'info');
  }

  function onTerminalEvent(event) {
    const session = sessions.get(event.terminalId);
    if (!session) return;
    if (event.type === 'terminal-data') {
      session.instance.write(event.data);
    } else if (event.type === 'terminal-exit') {
      session.exited = true;
      const codeText = event.exitCode ?? '—';
      session.instance.write(`\r\n\x1b[90m[${t('terminalProcessExited')} (${codeText})]\x1b[0m\r\n`);
      renderTabs();
    }
  }

  function findInActiveTerminal(reverse = false) {
    const query = $('#terminal-search-input')?.value || '';
    const session = sessions.get(activeTabId);
    if (!query || !session) return;
    if (reverse) session.instance.findPrevious(query);
    else session.instance.findNext(query);
  }

  function bindEvents() {
    $('#terminal-launch-agy')?.addEventListener('click', () => {
      void launchSession('antigravity');
    });
    $('#terminal-agy-model-select')?.addEventListener('change', (event) => {
      const agyModel = event.target.value || '';
      terminalSettings = { ...terminalSettings, agyModel };
      void window.altair.saveTerminalSettings({ agyModel }).then((result) => {
        if (result.ok && result.settings) terminalSettings = result.settings;
      });
    });
    $('#terminal-agy-auto-allow')?.addEventListener('change', (event) => {
      const agyAutoAllow = Boolean(event.target.checked);
      terminalSettings = { ...terminalSettings, agyAutoAllow };
      void window.altair.saveTerminalSettings({ agyAutoAllow }).then((result) => {
        if (result.ok && result.settings) terminalSettings = result.settings;
      });
    });
    $('#terminal-empty-launch-agy')?.addEventListener('click', () => {
      void launchSession('antigravity');
    });
    $('#terminal-new-shell')?.addEventListener('click', () => {
      const profile = $('#terminal-profile-select')?.value || terminalSettings.defaultShell;
      void launchSession(profile);
    });
    $('#terminal-empty-launch-shell')?.addEventListener('click', () => {
      const profile = $('#terminal-profile-select')?.value || terminalSettings.defaultShell;
      void launchSession(profile);
    });
    $('#terminal-profile-select')?.addEventListener('change', (event) => {
      const nextShell = event.target.value;
      if (!nextShell) return;
      void window.altair.saveTerminalSettings({ defaultShell: nextShell }).then((result) => {
        if (result.ok && result.settings) terminalSettings = result.settings;
      });
    });
    $('#terminal-cwd-btn')?.addEventListener('click', () => {
      void chooseWorkingDirectory();
    });
    $('#terminal-cwd-reset')?.addEventListener('click', () => {
      void resetWorkingDirectory();
    });
    $('#terminal-refresh-status')?.addEventListener('click', () => {
      showError('');
      void refreshStatus(true);
    });
    $('#terminal-agy-copy-cmd')?.addEventListener('click', async () => {
      const cmd = $('#terminal-agy-install-cmd')?.textContent?.trim();
      if (!cmd) return;
      await window.altair.writeTerminalClipboard(cmd);
      toastFn(t('copied'), 'success');
    });
    $('#terminal-agy-docs')?.addEventListener('click', async () => {
      const url = terminalStatus?.antigravity?.docsUrl || 'https://antigravity.google/docs/cli/reference';
      const result = await window.altair.openTerminalExternal(url);
      if (!result.ok) showError(result.error || t('terminalLinkFailed'));
    });
    $('#terminal-font-dec')?.addEventListener('click', () => {
      void adjustFontSize(-1);
    });
    $('#terminal-font-inc')?.addEventListener('click', () => {
      void adjustFontSize(1);
    });
    $('#terminal-clear')?.addEventListener('click', () => {
      const session = sessions.get(activeTabId);
      if (session) {
        session.instance.terminal.clear();
        session.instance.terminal.focus();
      }
    });
    $('#terminal-search-toggle')?.addEventListener('click', () => toggleSearchBar());
    $('#terminal-find-next')?.addEventListener('click', () => findInActiveTerminal(false));
    $('#terminal-find-prev')?.addEventListener('click', () => findInActiveTerminal(true));
    $('#terminal-search-close')?.addEventListener('click', () => toggleSearchBar(false));
    $('#terminal-search-input')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        findInActiveTerminal(event.shiftKey);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        toggleSearchBar(false);
      }
    });
    $('#terminal-maximize')?.addEventListener('click', () => {
      maximized = !maximized;
      render();
      fitActiveSoon();
    });
    $('#terminal-close-all')?.addEventListener('click', () => {
      void closeAllTabs();
    });
    window.addEventListener('resize', () => {
      if ($('#page-terminal')?.classList.contains('active')) fitActiveSoon();
    });
  }

  bindEvents();
  window.AltairTerminalPage = {
    initialize(translator, savedSettings, notify) {
      translate = translator || translate;
      toastFn = notify || toastFn;
      if (savedSettings) terminalSettings = { ...terminalSettings, ...savedSettings };
      render();
    },
    onEnter() {
      void ensureReady().then(() => {
        render();
        fitActiveSoon();
        if (activeTabId) sessions.get(activeTabId)?.instance.terminal.focus();
      }).catch((error) => {
        showError(error.message || t('terminalStatusFailed'));
      });
    },
    onTerminalEvent,
    render,
  };
})();
