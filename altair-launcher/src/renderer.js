// Merender UI Altair Launcher dan meneruskan aksi pengguna melalui preload.
// Status, log, dan konfigurasi diterima dari proses utama Electron.
const state = {
  locale: 'id',
  locales: {},
  bot: { running: false, mode: null, uptimeMs: 0 },
  apiKey: '',
  apiKeys: [],
  configuredProvider: 'gemini',
  detectedProvider: '',
  effectiveProvider: 'gemini',
  models: { models: [], active: '' },
  logs: [],
  paused: false,
  activePage: 'dashboard',
  keyVisible: false,
  revealTimer: null,
  discordToken: '',
  discordTokenVisible: false,
  discordTokenRevealTimer: null,
  generatingAnnouncement: false,
  sendingAnnouncement: false,
  announcementTargets: [],
  announcementTargetChannelId: '',
  reminder: null,
  d2dMemberId: '',
  botActionBusy: false,
};

const MAX_RENDERED_LOG_LINES = 600;
let pendingLogEntries = [];
let logFlushFrame = 0;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const t = (key) => state.locales[state.locale]?.[key] || state.locales.en?.[key] || key;
const escapeText = (value) => String(value ?? '');
const text = (element, value) => { if (element) element.textContent = escapeText(value); };
let d2dMembers = [];
let d2dReportState = null;
let d2dDate = 'today';
let d2dLoading = false;
let d2dBusy = false;
let d2dMonitorDate = '';
let d2dMonitorState = null;
let d2dMonitorLoading = false;
let d2dRecapBusy = false;
let d2dRecapNowBusy = false;
let d2dNotifications = [];
let d2dUnreadNotifications = 0;

function localize() {
  document.documentElement.lang = state.locale;
  $$('[data-i18n]').forEach((element) => text(element, t(element.dataset.i18n)));
  $$('[data-i18n-placeholder]').forEach((element) => { element.placeholder = t(element.dataset.i18nPlaceholder); });
  $$('[data-i18n-aria]').forEach((element) => { element.setAttribute('aria-label', t(element.dataset.i18nAria)); });
  $$('[data-i18n-title]').forEach((element) => { element.title = t(element.dataset.i18nTitle); });
  $$('[data-tip]').forEach((element) => {
    element.classList.add('tip');
    element.dataset.tooltip = t(element.dataset.tip);
  });
  $$('[data-lang]').forEach((button) => button.classList.toggle('selected', button.dataset.lang === state.locale));
  const pageTitles = {
    dashboard: 'dashboard',
    terminal: 'terminal',
    apiModel: 'apiModel',
    rateLimit: 'rateLimit',
    d2d: 'd2d',
    reminders: 'reminders',
    announcements: 'announcements',
    logs: 'logs',
    settings: 'settings',
  };
  text($('#page-title'), t(pageTitles[state.activePage]));
  renderState();
  renderLogs();
  window.AltairTerminalPage?.render();
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return days ? `${days}${t('day')} ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` :
    `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function renderUptimeOnly() {
  const uptime = formatDuration(state.bot.uptimeMs || 0);
  text($('#uptime'), uptime);
  text($('#summary-uptime'), uptime);
}

function renderState() {
  const isRunning = Boolean(state.bot.running);
  const statusKey = state.bot.crashed ? 'crashed' : state.bot.starting ? 'starting' : isRunning ? 'running' : 'stopped';
  const modeName = state.bot.mode === 'dev' ? t('devMode') : state.bot.mode === 'start' ? t('start') : '—';
  const effectiveProvider = (state.models.effectiveProvider || state.effectiveProvider || state.models.provider || 'gemini').toLowerCase();
  const configuredProvider = (state.configuredProvider || state.models.provider || 'gemini').toLowerCase();
  const detectedProvider = (state.detectedProvider || state.models.detectedProvider || '').toLowerCase();
  ['#top-status', '#sidebar-status', '#dashboard-status', '#summary-status'].forEach((selector) => text($(selector), t(statusKey)));
  renderUptimeOnly();
  text($('#mode-label'), modeName);
  text($('#summary-mode'), modeName);
  text($('#summary-model'), state.models.active || '—');
  text($('#summary-provider'), `${effectiveProvider.toUpperCase()} · ${t('modelTable')}`);
  text($('#top-provider-badge'), effectiveProvider.toUpperCase());
  text($('#top-model-badge'), state.models.active || '—');
  text($('#summary-key'), state.apiKey || t('unknownKey'));
  renderApiKeyOptions();
  renderAnnouncementTargets();
  if (!state.keyVisible) text($('#api-key-value'), state.apiKey || t('unknownKey'));
  text($('#api-key-meta'), state.apiKeySource ? `${state.apiKeySource} · ${state.apiKeyCount} · ${effectiveProvider.toUpperCase()}` : t('notConfigured'));
  if (!state.discordTokenVisible) text($('#discord-token-value'), state.discordToken || t('unknownKey'));
  text($('#env-provider'), detectedProvider && detectedProvider !== configuredProvider
    ? `${configuredProvider} → ${detectedProvider}`
    : effectiveProvider);
  text($('#env-model'), state.models.active || t('providerDefault'));
  text($('#env-qc-model'), state.models.qc || t('notConfigured'));
  text($('#env-model-choices'), state.models.choices?.join(', ') || t('notConfigured'));
  const providerSelect = $('#active-provider');
  if (providerSelect && [...providerSelect.options].some((opt) => opt.value === effectiveProvider)) {
    providerSelect.value = effectiveProvider;
  }
  const mismatchBanner = $('#provider-mismatch-banner');
  if (mismatchBanner) {
    mismatchBanner.hidden = !(detectedProvider && configuredProvider && detectedProvider !== configuredProvider);
  }
  text($('#bot-folder'), state.botPath || t('folderMissing'));
  text($('#footer-path'), state.botPath || '—');
  $('#auto-restart').checked = Boolean(state.autoRestart);
  $('#status-chip').classList.toggle('live', isRunning);
  $('#status-chip').classList.toggle('crashed', Boolean(state.bot.crashed));
  $('#status-chip .status-dot').style.background = state.bot.crashed ? 'var(--red)' : isRunning ? 'var(--green)' : '';
  $$('.online-pip').forEach((pip) => {
    pip.classList.toggle('live', isRunning);
    pip.classList.toggle('crashed', Boolean(state.bot.crashed));
  });
  $$('[data-action]').forEach((btn) => {
    if (btn.dataset.action !== 'close') {
      btn.disabled = state.botActionBusy;
    }
  });
  $('#dashboard-status').classList.toggle('live', isRunning);
  $('#dashboard-status').classList.toggle('crashed', Boolean(state.bot.crashed));
  $('#mode-label').classList.toggle('dev', state.bot.mode === 'dev');
  renderModels();
  renderAnnouncementControls();
  renderReminderSettings(state.reminder);
  renderD2DMonitor();
}

function renderReminderSettings(reminder) {
  if (!reminder) return;
  const fields = {
    enabled: $('#reminder-enabled'),
    time: $('#reminder-time'),
    channelId: $('#reminder-channel'),
    purpose: $('#reminder-purpose'),
    message: $('#reminder-message'),
  };
  for (const [key, element] of Object.entries(fields)) {
    if (!element || element.dataset.dirty === 'true' || document.activeElement === element) continue;
    if (key === 'enabled') element.checked = Boolean(reminder.enabled);
    else element.value = reminder[key] ?? '';
  }
}

function renderAnnouncementControls() {
  const isRunning = Boolean(state.bot.running);
  const canSend = isRunning && state.bot.launcherManaged === true;
  const targetSelected = state.announcementTargets.some((target) => target.channelId === state.announcementTargetChannelId);
  const generateButton = $('#generate-announcement');
  const sendButton = $('#send-announcement');
  const restartButton = $('#announcement-restart-bot');
  if (restartButton) restartButton.hidden = !isRunning || canSend;
  if (generateButton) {
    generateButton.disabled = !canSend || !targetSelected || state.generatingAnnouncement;
    text(generateButton, t(state.generatingAnnouncement ? 'generatingAnnouncement' : 'generateAnnouncement'));
  }
  if (sendButton) {
    sendButton.disabled = !canSend || !targetSelected || state.sendingAnnouncement;
    text(sendButton, t(state.sendingAnnouncement ? 'sendingAnnouncement' : 'sendAnnouncement'));
  }
  $('#announcement-input').disabled = state.generatingAnnouncement;
  $('#announcement-draft').disabled = state.sendingAnnouncement;
  $('#announcement-target').disabled = !canSend || state.announcementTargets.length === 0;
  const statusKey = !isRunning
    ? 'announcementBotRequired'
    : !canSend
      ? 'announcementLauncherRequired'
      : state.announcementTargets.length === 0
        ? 'announcementTargetsRequired'
        : 'announcementBotReady';
  text($('#announcement-status'), t(statusKey));
}

function renderApiKeyOptions() {
  const select = $('#api-key-select');
  if (!select) return;
  select.replaceChildren();
  state.apiKeys.forEach((maskedKey, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `${t('apiKeyOption')} ${index + 1} · ${maskedKey}`;
    select.append(option);
  });
  if (!state.apiKeys.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t('notConfigured');
    select.append(option);
  }
  select.value = state.apiKeys.length ? '0' : '';
}

function renderAnnouncementTargets() {
  const select = $('#announcement-target');
  if (!select) return;
  const selected = state.announcementTargetChannelId;
  select.replaceChildren();
  for (const target of state.announcementTargets) {
    const option = document.createElement('option');
    option.value = target.channelId;
    option.textContent = `${target.guildName} · #${target.channelName || target.channelId}`;
    select.append(option);
  }
  if (!state.announcementTargets.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t(state.bot.running ? 'announcementTargetsLoading' : 'announcementTargetsRequired');
    select.append(option);
  }
  state.announcementTargetChannelId = state.announcementTargets.some((target) => target.channelId === selected)
    ? selected
    : state.announcementTargets[0]?.channelId || '';
  select.value = state.announcementTargetChannelId;
}

function modelStatus(model) {
  if (model.blockedUntil > Date.now()) return { key: 'limited', className: 'limited' };
  const ratios = [
    model.rpm ? (model.requestsMinute || 0) / model.rpm : 0,
    model.tpm ? (model.tokensMinute || 0) / model.tpm : 0,
    model.rpd ? (model.requestsDay || 0) / model.rpd : 0,
  ];
  const ratio = Math.max(...ratios);
  if (ratio >= 0.8) return { key: 'nearLimit', className: 'near' };
  if (model.success === false) return { key: 'error', className: 'limited' };
  return { key: model.rpm || model.tpm || model.rpd ? 'normal' : 'unknownLimit', className: model.rpm || model.tpm || model.rpd ? 'normal' : '' };
}

function usageDisplay(model) {
  const chunks = [];
  if (model.rpm) chunks.push(`${model.requestsMinute || 0}/${model.rpm} RPM`);
  else chunks.push(`${model.requestsMinute || 0} RPM`);
  if (model.rpd) chunks.push(`${model.requestsDay || 0}/${model.rpd} RPD`);
  if (model.tpm) chunks.push(`${model.tokensMinute || 0}/${model.tpm} TPM`);
  return chunks.join(' · ');
}

function resetDisplay(model) {
  if (model.blockedUntil > Date.now()) return formatDuration(model.blockedUntil - Date.now());
  return model.rpd && model.dailyResetAt > Date.now()
    ? `${t('dailyResetPacific')} · ${formatDuration(model.dailyResetAt - Date.now())}`
    : '—';
}

function renderModels() {
  const models = state.models.models || [];
  const table = $('#model-table');
  const rateTable = $('#rate-table');
  const cards = $('#rate-cards');
  if (!table || !rateTable || !cards) return;
  const activeSelect = $('#active-model');
  const desired = state.models.active || activeSelect.value || '';
  activeSelect.replaceChildren();
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model.name;
    option.textContent = model.name;
    activeSelect.append(option);
  }
  activeSelect.value = models.some((item) => item.name === desired) ? desired : (models[0]?.name || '');

  table.replaceChildren();
  rateTable.replaceChildren();
  cards.replaceChildren();
  for (const model of models) {
    const status = modelStatus(model);
    const row = document.createElement('tr');
    row.innerHTML = `<td></td><td><span class="role-pill"></span></td><td></td><td></td><td></td><td></td><td><span class="quota-pill"></span></td><td></td>`;
    const cells = $$('td', row);
    text(cells[0], model.name);
    text($('.role-pill', row), t(model.role));
    text(cells[2], model.rpm ?? '—');
    text(cells[3], model.tpm ?? '—');
    text(cells[4], model.rpd ?? '—');
    text(cells[5], usageDisplay(model));
    const pill = $('.quota-pill', row);
    if (status.className) pill.classList.add(status.className);
    text(pill, t(status.key));
    text(cells[7], resetDisplay(model));
    table.append(row);

    const rateRow = document.createElement('tr');
    rateRow.innerHTML = '<td></td><td></td><td><span class="quota-pill"></span></td><td></td>';
    text($$('td', rateRow)[0], model.name);
    text($$('td', rateRow)[1], usageDisplay(model));
    const ratePill = $('.quota-pill', rateRow);
    if (status.className) ratePill.classList.add(status.className);
    text(ratePill, t(status.key));
    text($$('td', rateRow)[3], resetDisplay(model));
    rateTable.append(rateRow);

    const card = document.createElement('article');
    card.className = 'panel rate-card';
    const title = document.createElement('div');
    title.className = 'rate-card-head';
    const titleCopy = document.createElement('div');
    const heading = document.createElement('h3');
    text(heading, model.name);
    const role = document.createElement('small');
    text(role, t(model.role));
    titleCopy.append(heading, role);
    const cardPill = document.createElement('span');
    cardPill.className = `quota-pill ${status.className}`;
    text(cardPill, t(status.key));
    title.append(titleCopy, cardPill);
    card.append(title);
    addMetric(card, 'rpm', model.requestsMinute || 0, model.rpm);
    addMetric(card, 'tpm', model.tokensMinute || 0, model.tpm);
    addMetric(card, 'rpd', model.requestsDay || 0, model.rpd);
    if (!model.rpm && !model.tpm && !model.rpd) {
      const noData = document.createElement('small');
      noData.className = 'muted';
      text(noData, t('noLimitData'));
      card.append(noData);
    }
    cards.append(card);
  }
}

function addMetric(card, label, value, limit) {
  const metric = document.createElement('div');
  metric.className = 'metric';
  const head = document.createElement('div');
  head.className = 'metric-head';
  const name = document.createElement('span');
  text(name, t(label));
  const val = document.createElement('span');
  text(val, limit ? `${value}/${limit}` : `${value} / —`);
  head.append(name, val);
  const progress = document.createElement('div');
  progress.className = 'progress';
  const fill = document.createElement('span');
  const ratio = limit ? Math.min(1, value / limit) : 0;
  fill.style.width = `${ratio * 100}%`;
  fill.classList.toggle('near', ratio >= 0.8 && ratio < 1);
  fill.classList.toggle('limited', ratio >= 1);
  progress.append(fill);
  metric.append(head, progress);
  card.append(metric);
}

function renderLogs() {
  const search = ($('#log-search')?.value || '').toLowerCase();
  const filter = $('#log-filter')?.value || 'all';
  const filtered = state.logs.filter((entry) => {
    const level = entry.level === 'warning' ? 'warn' : entry.level;
    return (filter === 'all' || filter === level) && (!search || entry.text.toLowerCase().includes(search));
  });
  const lists = [$('#full-logs'), $('#dashboard-logs')];
  for (let index = 0; index < lists.length; index += 1) {
    const container = lists[index];
    if (!container) continue;
    const rows = index === 1 ? state.logs.slice(-8) : filtered.slice(-MAX_RENDERED_LOG_LINES);
    const shouldScroll = !state.paused && index === 0;
    const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 28;
    container.replaceChildren();
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      text(empty, t('emptyLogs'));
      container.append(empty);
    }
    const fragment = document.createDocumentFragment();
    for (const entry of rows) fragment.append(makeLogRow(entry));
    container.append(fragment);
    if (shouldScroll && wasAtBottom) container.scrollTop = container.scrollHeight;
  }
}

function makeLogRow(entry) {
  const line = document.createElement('div');
  const level = entry.level === 'warning' ? 'warn' : entry.level;
  line.className = `log-line ${level}`;
  const time = document.createElement('span');
  time.className = 'log-time';
  text(time, new Date(entry.time).toLocaleTimeString());
  const levelText = document.createElement('span');
  levelText.className = 'log-level';
  text(levelText, t(level === 'warn' ? 'warning' : level));
  const content = document.createElement('span');
  content.className = 'log-text';
  text(content, entry.text);
  line.append(time, levelText, content);
  return line;
}

function flushPendingLogs() {
  logFlushFrame = 0;
  if (!pendingLogEntries.length) return;
  const batch = pendingLogEntries;
  pendingLogEntries = [];

  const search = ($('#log-search')?.value || '').toLowerCase();
  const filter = $('#log-filter')?.value || 'all';
  const full = $('#full-logs');
  if (state.activePage === 'logs' && full) {
    const matching = batch.filter((entry) => {
      const level = entry.level === 'warning' ? 'warn' : entry.level;
      return (filter === 'all' || filter === level) && (!search || entry.text.toLowerCase().includes(search));
    });
    if (matching.length) {
      const shouldScroll = !state.paused && full.scrollHeight - full.scrollTop - full.clientHeight < 32;
      if ($('.muted', full)) full.replaceChildren();
      const fragment = document.createDocumentFragment();
      for (const entry of matching.slice(-MAX_RENDERED_LOG_LINES)) fragment.append(makeLogRow(entry));
      full.append(fragment);
      while (full.childElementCount > MAX_RENDERED_LOG_LINES) full.firstElementChild.remove();
      if (shouldScroll) full.scrollTop = full.scrollHeight;
    }
  }
  const compact = $('#dashboard-logs');
  if (state.activePage === 'dashboard' && compact) {
    if ($('.muted', compact)) compact.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const entry of batch.slice(-8)) fragment.append(makeLogRow(entry));
    compact.append(fragment);
    while (compact.childElementCount > 8) compact.firstElementChild.remove();
  }
}

function appendLog(entry) {
  pendingLogEntries.push(entry);
  if (!logFlushFrame) {
    logFlushFrame = requestAnimationFrame(flushPendingLogs);
  }
}

function navigate(page) {
  if (!$('#page-' + page)) return;
  state.activePage = page;
  $$('.page').forEach((section) => section.classList.toggle('active', section.id === `page-${page}`));
  $$('[data-page]').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
  $$('.side-link[data-page]').forEach((button) => button.classList.toggle('selected', button.dataset.page === page));
  localize();
  if (page === 'terminal') window.AltairTerminalPage?.onEnter();
  if (page === 'd2d') {
    d2dUnreadNotifications = 0;
    renderD2DNavBadge();
    renderD2DNotifications();
    loadD2DMonitor().catch((error) => setD2DMonitorStatus(error.message || t('d2dLoadFailed'), true));
    loadD2D().catch((error) => setD2DStatus(error.message || t('d2dLoadFailed'), true));
  }
}

function formatNotifTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleTimeString(state.locale === 'en' ? 'en-GB' : 'id-ID', { hour: '2-digit', minute: '2-digit' });
}

function renderD2DNavBadge() {
  const badge = $('#d2d-nav-badge');
  if (!badge) return;
  if (d2dUnreadNotifications > 0) {
    badge.hidden = false;
    text(badge, String(d2dUnreadNotifications > 9 ? '9+' : d2dUnreadNotifications));
  } else {
    badge.hidden = true;
  }
}

function renderD2DNotifications() {
  const summaryEl = $('#d2d-notif-summary');
  const listEl = $('#d2d-notif-list');
  if (!summaryEl || !listEl) return;

  const targetDate = d2dMonitorDate || d2dMonitorState?.dateKey || '';
  const launcherReportsFromMonitor = (d2dMonitorState?.teamReports || [])
    .filter((report) => report.submitted && report.source === 'd2d-launcher')
    .map((report) => {
      const liveMatch = d2dNotifications.find(
        (item) => item.member === report.name && (!targetDate || item.dateKey === targetDate)
      );
      return {
        member: report.name,
        dateKey: targetDate || report.date || '',
        isUpdate: Boolean(liveMatch?.isUpdate),
        updatedAt: liveMatch?.updatedAt || report.updatedAt || null,
      };
    });

  const liveFiltered = d2dNotifications.filter((item) => !targetDate || item.dateKey === targetDate);
  const byMember = new Map();
  for (const item of [...liveFiltered, ...launcherReportsFromMonitor]) {
    if (!item?.member) continue;
    if (!byMember.has(item.member)) {
      byMember.set(item.member, item);
    }
  }
  const items = [...byMember.values()].sort(
    (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
  );

  if (!items.length) {
    text(summaryEl, '');
    listEl.replaceChildren(makeD2DElement('p', 'd2d-notif-empty', t('d2dNotifEmpty')));
    return;
  }

  const totalMembers = d2dMonitorState?.totalMembers || 5;
  text(summaryEl, `${t('d2dNotifSubmittedPrefix')} ${items.map((item) => item.member).join(', ')} (${items.length}/${totalMembers})`);
  listEl.replaceChildren(...items.map((item) => {
    const chip = makeD2DElement('span', 'd2d-notif-chip');
    chip.append(makeD2DElement('b', '', item.member));
    chip.append(makeD2DElement('span', 'd2d-notif-tag', t(item.isUpdate ? 'd2dNotifRevised' : 'd2dNotifNew')));
    const timeLabel = formatNotifTime(item.updatedAt);
    if (timeLabel) chip.append(makeD2DElement('small', '', timeLabel));
    return chip;
  }));
}

function setD2DMonitorStatus(message, isError = false) {
  const status = $('#d2d-monitor-status');
  if (!status) return;
  text(status, message);
  status.classList.toggle('error-text', isError);
}

const D2D_CATEGORY_COLORS = {
  offset: '#3B82F6',
  'single print': '#06B6D4',
  singpost: '#8B5CF6',
  cover: '#F97316',
  'd2d / umum': '#64748B',
  extra: '#EC4899',
};

const D2D_DEFAULT_CATEGORIES = [
  { name: 'Offset', color: '#3B82F6' },
  { name: 'Single Print', color: '#06B6D4' },
  { name: 'Singpost', color: '#8B5CF6' },
  { name: 'Cover', color: '#F97316' },
  { name: 'D2D / Umum', color: '#64748B' },
  { name: 'Extra', color: '#EC4899' },
];

const D2D_STATUS_COLORS = {
  'On Progress': '#F59E0B',
  Blocker: '#EF4444',
  Done: '#22C55E',
};

const D2D_SHORT_MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function getD2DCategoryColor(name) {
  const key = String(name ?? '').trim().toLowerCase();
  return D2D_CATEGORY_COLORS[key] || '#64748B';
}

function getD2DReportTasks(report) {
  if (Array.isArray(report?.tasks) && report.tasks.length > 0) {
    return report.tasks;
  }
  const derived = [];
  for (const group of Array.isArray(report?.done) ? report.done : []) {
    for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
      if (task?.text) {
        derived.push({
          task_id: '',
          title: task.text,
          category: group.name || 'D2D / Umum',
          status: 'Done',
          deadline: null,
          notes: '',
          is_backlog: false,
        });
      }
    }
  }
  for (const group of Array.isArray(report?.today) ? report.today : []) {
    for (const task of Array.isArray(group?.tasks) ? group.tasks : []) {
      if (task?.text) {
        derived.push({
          task_id: '',
          title: task.text,
          category: group.name || 'D2D / Umum',
          status: task.status === 'done' ? 'Done' : 'On Progress',
          deadline: null,
          notes: '',
          is_backlog: false,
        });
      }
    }
  }
  return derived;
}

function getD2DDeadlineInfo(deadline, status, referenceDate) {
  if (!deadline || !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return null;
  const [, month, day] = deadline.split('-').map(Number);
  const shortLabel = `${day} ${D2D_SHORT_MONTHS_ID[month - 1] || month}`;
  if (status === 'Done') {
    return { state: 'done', label: shortLabel, badge: '' };
  }
  if (!referenceDate || !/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) {
    return { state: 'upcoming', label: shortLabel, badge: '' };
  }
  const [ay, am, ad] = referenceDate.split('-').map(Number);
  const [by, bm, bd] = deadline.split('-').map(Number);
  const diff = Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
  if (diff < 0) return { state: 'overdue', label: shortLabel, badge: `Overdue ${Math.abs(diff)}h` };
  if (diff === 0) return { state: 'today', label: shortLabel, badge: 'Hari H' };
  if (diff === 1) return { state: 'soon', label: shortLabel, badge: 'H-1' };
  return { state: 'upcoming', label: shortLabel, badge: '' };
}

function makeD2DTaskChipRow(task, referenceDate) {
  const row = makeD2DElement('div', `d2d-v2-task-item status-${String(task.status || 'On Progress').toLowerCase().replace(/\s+/g, '-')}`);
  const mainLine = makeD2DElement('div', 'd2d-v2-task-main');

  const catColor = getD2DCategoryColor(task.category);
  const catBadge = makeD2DElement('span', 'd2d-cat-badge', task.category || 'D2D / Umum');
  catBadge.style.borderColor = `${catColor}88`;
  catBadge.style.backgroundColor = `${catColor}24`;
  catBadge.style.color = catColor;

  const statusKey = task.status === 'Done' ? 'Done' : task.status === 'Blocker' ? 'Blocker' : 'On Progress';
  const statusColor = D2D_STATUS_COLORS[statusKey];
  const statusBadge = makeD2DElement('span', 'd2d-status-badge', statusKey);
  statusBadge.style.borderColor = `${statusColor}88`;
  statusBadge.style.backgroundColor = `${statusColor}24`;
  statusBadge.style.color = statusColor;

  const titleEl = makeD2DElement('span', 'd2d-v2-task-title', task.title);
  mainLine.append(catBadge, statusBadge, titleEl);

  if (task.is_backlog) {
    mainLine.append(makeD2DElement('span', 'd2d-backlog-badge', t('d2dBacklog')));
  }

  const dl = getD2DDeadlineInfo(task.deadline, statusKey, referenceDate);
  if (dl) {
    const dlText = dl.badge ? `${dl.label} · ${dl.badge}` : dl.label;
    mainLine.append(makeD2DElement('span', `d2d-dl-badge state-${dl.state}`, dlText));
  }

  row.append(mainLine);
  if (task.notes) {
    row.append(makeD2DElement('div', `d2d-v2-task-notes${statusKey === 'Blocker' ? ' is-blocker' : ''}`, `↳ ${task.notes}`));
  }
  return row;
}

function renderD2DMonitor() {
  const data = d2dMonitorState;
  const dateInput = $('#d2d-monitor-date');
  const recapNowBtn = $('#d2d-recap-now');
  const recapBtn = $('#d2d-recap-txt');
  const notepadBtn = $('#d2d-open-notepad');
  if (dateInput && d2dMonitorDate && dateInput.value !== d2dMonitorDate) {
    dateInput.value = d2dMonitorDate;
  }
  if (recapNowBtn) {
    recapNowBtn.disabled = d2dRecapNowBusy || d2dRecapBusy || d2dMonitorLoading || !state.bot.running || !state.bot.launcherManaged;
    text(recapNowBtn, t(d2dRecapNowBusy ? 'd2dRecappingNow' : 'd2dRecapNow'));
  }
  if (recapBtn) {
    recapBtn.disabled = d2dRecapBusy || d2dRecapNowBusy || d2dMonitorLoading;
    text(recapBtn, t(d2dRecapBusy ? 'd2dRecappingTxt' : 'd2dRecapTxt'));
  }
  if (notepadBtn) {
    notepadBtn.disabled = d2dRecapBusy || d2dRecapNowBusy || !data?.recapFileExists;
  }
  renderD2DNotifications();
  if (!data) return;

  const teamReports = data.teamReports || [];
  const referenceDate = data.dateKey || data.today || '';
  text($('#d2d-monitor-count'), `${data.submittedCount ?? 0}/${data.totalMembers ?? teamReports.length}`);

  const list = $('#d2d-monitor-list');
  if (!list) return;
  list.replaceChildren(...teamReports.map((report) => {
    const tasks = getD2DReportTasks(report);
    const doneCount = tasks.filter((item) => item.status === 'Done').length;
    const progressCount = tasks.filter((item) => item.status === 'On Progress').length;
    const planCount = tasks.filter((item) => item.status === 'Plan').length;
    const blockerCount = tasks.filter((item) => item.status === 'Blocker').length;
    const attendance = report.attendance || 'Masuk';
    const isAbsent = attendance !== 'Masuk';
    const urgentCount = tasks.filter((item) => {
      const dl = getD2DDeadlineInfo(item.deadline, item.status, referenceDate);
      return dl && ['overdue', 'today', 'soon'].includes(dl.state);
    }).length;

    const card = makeD2DElement('div', `d2d-monitor-row${report.submitted ? ' submitted' : (isAbsent ? ' submitted' : ' missing')}${blockerCount > 0 || urgentCount > 0 ? ' has-alert' : ''}`);
    const head = makeD2DElement('div', 'd2d-monitor-row-head');
    const left = makeD2DElement('div', 'd2d-monitor-member');
    left.append(makeD2DElement('strong', '', report.name));

    const metaParts = [];
    if (isAbsent && !report.submitted && tasks.length === 0) {
      metaParts.push(`Status kehadiran: ${attendance}`);
    } else if (report.submitted || tasks.length > 0) {
      metaParts.push(`${doneCount} Done · ${progressCount} On Progress`);
      if (planCount > 0) metaParts.push(`${planCount} Plan`);
      if (blockerCount > 0) metaParts.push(`${blockerCount} Blocker`);
      if (urgentCount > 0) metaParts.push(`${urgentCount} ${t('d2dUrgentDeadline')}`);
    } else {
      metaParts.push(t('d2dNotSubmitted'));
    }
    left.append(makeD2DElement('small', 'muted', metaParts.join(' · ')));

    const right = makeD2DElement('div', 'd2d-monitor-badges');
    if (urgentCount > 0) {
      right.append(makeD2DElement('span', 'd2d-dl-badge state-overdue', `${urgentCount} DL`));
    }
    if (report.submitted && report.source) {
      const sourceLabel = report.source === 'd2d-launcher' ? t('d2dSourceLauncher') : t('d2dSourceDiscord');
      right.append(makeD2DElement('span', 'd2d-source-pill', sourceLabel));
    }

    // Kontrol admin cepat untuk status kehadiran member (Masuk/Izin/Cuti/Sakit/Libur)
    if (window.altair?.setD2DAttendance && report.userId) {
      const attSelect = document.createElement('select');
      attSelect.className = 'd2d-source-pill';
      attSelect.title = 'Ubah status kehadiran member';
      for (const st of ['Masuk', 'Izin', 'Cuti', 'Sakit', 'Libur']) {
        const opt = document.createElement('option');
        opt.value = st;
        opt.textContent = st;
        attSelect.append(opt);
      }
      attSelect.value = attendance;
      attSelect.addEventListener('change', async () => {
        const res = await window.altair.setD2DAttendance({
          memberId: report.userId,
          memberName: report.name,
          status: attSelect.value,
          dateKey: referenceDate,
        });
        if (res?.ok) {
          void loadD2DMonitor(referenceDate);
        }
      });
      right.append(attSelect);
    }

    right.append(makeD2DElement(
      'span',
      `d2d-monitor-pill${report.submitted || isAbsent ? ' submitted' : ' missing'}`,
      isAbsent && !report.submitted ? attendance : t(report.submitted ? 'd2dSubmitted' : 'd2dNotSubmitted')
    ));

    head.append(left, right);
    card.append(head);

    if (tasks.length > 0) {
      const taskListEl = makeD2DElement('div', 'd2d-monitor-task-list');
      const ordered = [
        ...tasks.filter((item) => item.status === 'Blocker'),
        ...tasks.filter((item) => item.status === 'On Progress'),
        ...tasks.filter((item) => item.status === 'Plan'),
        ...tasks.filter((item) => item.status === 'Done'),
      ];
      for (const task of ordered) {
        taskListEl.append(makeD2DTaskChipRow(task, referenceDate));
      }
      card.append(taskListEl);
    }

    return card;
  }));
}

async function loadD2DMonitor(requestedDate = d2dMonitorDate) {
  if (d2dMonitorLoading) return;
  d2dMonitorLoading = true;
  renderD2DMonitor();
  setD2DMonitorStatus(t('d2dMonitorLoading'));
  try {
    const result = await window.altair.getD2DMonitor(requestedDate || '');
    if (!result.ok) throw new Error(result.error || t('d2dLoadFailed'));
    d2dMonitorDate = result.dateKey;
    d2dMonitorState = result;
    renderD2DMonitor();
    setD2DMonitorStatus(result.recapFileExists
      ? `${t('d2dMonitorFileReady')} (${result.recapFilePath})`
      : t('d2dMonitorNoFile'));
  } catch (error) {
    setD2DMonitorStatus(error.message || t('d2dLoadFailed'), true);
  } finally {
    d2dMonitorLoading = false;
    renderD2DMonitor();
  }
}

async function generateD2DRecapToNotepad() {
  if (d2dRecapBusy) return;
  d2dRecapBusy = true;
  renderD2DMonitor();
  setD2DMonitorStatus(t('d2dRecappingTxt'));
  try {
    const targetDate = $('#d2d-monitor-date')?.value || d2dMonitorDate || '';
    const result = await window.altair.generateD2DRecapTxt(targetDate);
    if (!result.ok) throw new Error(result.error || t('d2dRecapFailed'));
    d2dMonitorDate = result.dateKey;
    if (d2dMonitorState) {
      d2dMonitorState = {
        ...d2dMonitorState,
        dateKey: result.dateKey,
        recapFilePath: result.filePath,
        recapFileExists: true,
        submittedCount: result.submittedCount,
        totalMembers: result.totalMembers,
        teamReports: result.reports || d2dMonitorState.teamReports,
      };
    }
    const previewWrap = $('#d2d-recap-preview-wrap');
    const preview = $('#d2d-recap-preview');
    if (previewWrap && preview && result.content) {
      preview.textContent = result.content;
      previewWrap.hidden = false;
      previewWrap.open = true;
    }
    setD2DMonitorStatus(`${t('d2dRecapGenerated')} (${result.filePath})`);
    toast(t('d2dRecapGenerated'), 'success');
  } catch (error) {
    setD2DMonitorStatus(error.message || t('d2dRecapFailed'), true);
    toast(error.message || t('d2dRecapFailed'), 'error');
  } finally {
    d2dRecapBusy = false;
    renderD2DMonitor();
  }
}

async function sendD2DRecapNow() {
  if (d2dRecapNowBusy) return;
  d2dRecapNowBusy = true;
  renderD2DMonitor();
  setD2DMonitorStatus(t('d2dRecappingNow'));
  try {
    const targetDate = $('#d2d-monitor-date')?.value || d2dMonitorDate || '';
    const result = await window.altair.sendD2DRecapNow(targetDate);
    if (!result.ok) throw new Error(result.error || t('d2dRecapNowFailed'));
    d2dMonitorDate = result.dateKey;
    if (d2dMonitorState) {
      d2dMonitorState = {
        ...d2dMonitorState,
        dateKey: result.dateKey,
        recapFilePath: result.recapFilePath || result.filePath || d2dMonitorState.recapFilePath,
        recapFileExists: Boolean(result.recapFileExists || d2dMonitorState.recapFileExists),
        submittedCount: result.submittedCount ?? d2dMonitorState.submittedCount,
        totalMembers: result.totalMembers ?? d2dMonitorState.totalMembers,
        teamReports: result.reports || d2dMonitorState.teamReports,
      };
    }
    const previewWrap = $('#d2d-recap-preview-wrap');
    const preview = $('#d2d-recap-preview');
    if (previewWrap && preview && result.content) {
      preview.textContent = result.content;
      previewWrap.hidden = false;
      previewWrap.open = true;
    }
    const detail = `${t('d2dRecapNowSent')} (${result.deliveredCount ?? 0} DM · ${result.dateKey})`;
    setD2DMonitorStatus(detail);
    toast(detail, 'success');
  } catch (error) {
    setD2DMonitorStatus(error.message || t('d2dRecapNowFailed'), true);
    toast(error.message || t('d2dRecapNowFailed'), 'error');
  } finally {
    d2dRecapNowBusy = false;
    renderD2DMonitor();
  }
}

async function openD2DRecapInNotepad() {
  const targetDate = $('#d2d-monitor-date')?.value || d2dMonitorDate || '';
  const result = await window.altair.openD2DRecapInNotepad(targetDate);
  if (!result.ok) {
    toast(result.error || t('d2dOpenNotepadFailed'), 'error');
    setD2DMonitorStatus(result.error || t('d2dOpenNotepadFailed'), true);
  }
}

function setD2DStatus(message, isError = false) {
  const status = $('#d2d-status');
  text(status, message);
  status.classList.toggle('error-text', isError);
}

function makeD2DElement(tag, className = '', value = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  text(element, value);
  return element;
}

async function loadD2D() {
  if (d2dLoading) return;
  d2dLoading = true;
  setD2DStatus(t('d2dLoading'));
  try {
    if (!d2dMembers.length) {
      const membersResult = await window.altair.getD2DMembers();
      if (!membersResult.ok) throw new Error(membersResult.error || t('d2dStartBot'));
      d2dMembers = membersResult.members || [];
    }

    const memberSelect = $('#d2d-member');
    const savedMemberId = state.d2dMemberId;
    if (memberSelect.options.length !== d2dMembers.length) {
      memberSelect.replaceChildren(...d2dMembers.map((member) => {
        const option = document.createElement('option');
        option.value = member.userId;
        option.textContent = member.name;
        return option;
      }));
    }
    if (!d2dMembers.some((member) => member.userId === savedMemberId)) {
      state.d2dMemberId = d2dMembers[0]?.userId || '';
      if (!state.d2dMemberId) throw new Error(t('d2dNoMembers'));
      const selected = await window.altair.selectD2DMember(state.d2dMemberId);
      if (!selected.ok) throw new Error(selected.error || t('d2dLoadFailed'));
    }
    memberSelect.value = state.d2dMemberId;
    $('#d2d-date').value = d2dDate;
    const result = await window.altair.getD2DReport(d2dDate);
    if (!result.ok) throw new Error(result.error || t('d2dLoadFailed'));
    d2dReportState = result;
    renderD2D();
    setD2DStatus(t('d2dUpdated'));
  } catch (error) {
    d2dReportState = null;
    $('#d2d-content').hidden = true;
    setD2DStatus(error.message || t('d2dLoadFailed'), true);
  } finally {
    d2dLoading = false;
  }
}

function renderD2D() {
  const data = d2dReportState;
  if (!data) return;
  $('#d2d-content').hidden = false;
  $('#d2d-report-meta').textContent = `${data.dateKey} · ${data.timeZone}`;
  const submitStatus = $('#d2d-submit-status');
  submitStatus.textContent = t(data.report.submitted ? 'd2dSubmitted' : 'd2dNotSubmitted');
  submitStatus.classList.toggle('submitted', Boolean(data.report.submitted));
  const submitButton = $('#d2d-submit');
  submitButton.disabled = d2dBusy || !data.canSubmit;
  submitButton.title = data.canSubmit ? '' : t(data.report.submitted ? 'd2dAlreadySubmitted' : 'd2dSubmitHours');

  const categoriesEl = $('#d2d-categories');
  const availableCategories = Array.isArray(data.categories) && data.categories.length
    ? data.categories
    : D2D_DEFAULT_CATEGORIES;
  const tasks = getD2DReportTasks(data.report);

  const listWrap = makeD2DElement('div', 'd2d-personal-list-wrap');

  if (data.canEdit && !d2dBusy) {
    const form = makeD2DElement('form', 'd2d-inline-add-form');
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.required = true;
    titleInput.maxLength = 180;
    titleInput.placeholder = t('d2dQuickAddPlaceholder');

    const catSelect = document.createElement('select');
    for (const cat of availableCategories) {
      const opt = document.createElement('option');
      opt.value = cat.name;
      opt.textContent = cat.name;
      catSelect.append(opt);
    }

    const dlInput = document.createElement('input');
    dlInput.type = 'date';
    dlInput.title = t('d2dDeadline');

    const statusSelect = document.createElement('select');
    for (const st of ['On Progress', 'Blocker', 'Done']) {
      const opt = document.createElement('option');
      opt.value = st;
      opt.textContent = st;
      statusSelect.append(opt);
    }

    const notesInput = document.createElement('input');
    notesInput.type = 'text';
    notesInput.maxLength = 300;
    notesInput.placeholder = t('d2dNotesPlaceholder');

    const addBtn = makeD2DElement('button', 'button primary small', t('d2dAddTask'));
    addBtn.type = 'submit';

    form.append(titleInput, catSelect, dlInput, statusSelect, notesInput, addBtn);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const title = titleInput.value.trim();
      if (!title) return;
      runD2DAction({
        action: 'add-task',
        task: {
          title,
          category: catSelect.value,
          status: statusSelect.value,
          deadline: dlInput.value || null,
          notes: notesInput.value.trim(),
        },
      }, 'd2dTaskUpdated');
    });
    listWrap.append(form);
  }

  if (!tasks.length) {
    listWrap.append(makeD2DElement('p', 'd2d-empty', t('d2dNoTasks')));
  } else {
    const rowsEl = makeD2DElement('div', 'd2d-personal-rows');
    for (const task of tasks) {
      const row = makeD2DElement('div', 'd2d-personal-row');
      row.append(makeD2DTaskChipRow(task, data.dateKey));

      if (data.canEdit && !d2dBusy && task.task_id) {
        const controls = makeD2DElement('div', 'd2d-personal-row-actions');
        const statusSel = document.createElement('select');
        statusSel.className = 'd2d-mini-status-select';
        for (const st of ['On Progress', 'Blocker', 'Done']) {
          const opt = document.createElement('option');
          opt.value = st;
          opt.textContent = st;
          statusSel.append(opt);
        }
        statusSel.value = task.status || 'On Progress';
        statusSel.addEventListener('change', () => runD2DAction({
          action: 'update-task',
          taskId: task.task_id,
          patch: { status: statusSel.value },
        }, 'd2dTaskUpdated'));

        const removeBtn = makeD2DElement('button', 'd2d-icon-action remove', '×');
        removeBtn.type = 'button';
        removeBtn.title = t('d2dRemoveTask');
        removeBtn.setAttribute('aria-label', t('d2dRemoveTask'));
        removeBtn.addEventListener('click', () => runD2DAction({
          action: 'remove-task',
          taskId: task.task_id,
        }, 'd2dTaskUpdated'));

        controls.append(statusSel, removeBtn);
        row.append(controls);
      }
      rowsEl.append(row);
    }
    listWrap.append(rowsEl);
  }
  categoriesEl.replaceChildren(listWrap);

  const teamGrid = $('#d2d-team-grid');
  const teamReports = data.teamReports || [];
  $('#d2d-team-count').textContent = `${teamReports.filter((item) => item.submitted).length}/${teamReports.length}`;
  teamGrid.replaceChildren(...teamReports.map((report) => {
    const card = makeD2DElement('details', 'd2d-team-card');
    const summary = makeD2DElement('summary', 'd2d-team-summary');
    const memberTasks = getD2DReportTasks(report);
    const done = memberTasks.filter((task) => task.status === 'Done').length;
    const total = memberTasks.length;
    summary.append(makeD2DElement('strong', '', report.name));
    summary.append(makeD2DElement('span', 'd2d-team-progress', `${done}/${total}`));
    summary.append(makeD2DElement('span', `d2d-team-badge${report.submitted ? ' submitted' : ''}`,
      t(report.submitted ? 'd2dSubmitted' : 'd2dNotSubmitted')));
    card.append(summary);
    if (!total) {
      card.append(makeD2DElement('p', 'd2d-empty', t('d2dNoTasks')));
    } else {
      const taskContainer = makeD2DElement('div', 'd2d-monitor-task-list');
      for (const task of memberTasks) {
        taskContainer.append(makeD2DTaskChipRow(task, data.dateKey));
      }
      card.append(taskContainer);
    }
    return card;
  }));
}

function showD2DAddForm(card, category) {
  if (card.querySelector('.d2d-add-form')) return;
  const form = makeD2DElement('form', 'd2d-add-form');
  const mainTaskLabel = makeD2DElement('label', '', t('d2dMainTask'));
  const mainTask = document.createElement('input');
  mainTask.required = true;
  mainTask.maxLength = 100;
  mainTaskLabel.append(mainTask);
  const tasksLabel = makeD2DElement('label', '', t('d2dTasks'));
  const tasks = document.createElement('textarea');
  tasks.required = true;
  tasks.maxLength = 4000;
  tasks.rows = 3;
  tasks.placeholder = t('d2dTasksPlaceholder');
  tasksLabel.append(tasks);
  const actions = makeD2DElement('div', 'd2d-form-actions');
  const add = makeD2DElement('button', 'button primary small', t('d2dAddTask'));
  add.type = 'submit';
  const cancel = makeD2DElement('button', 'button secondary small', t('cancel'));
  cancel.type = 'button';
  cancel.addEventListener('click', () => form.remove());
  actions.append(add, cancel);
  form.append(mainTaskLabel, tasksLabel, actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runD2DAction({
      action: 'add', category, mainTask: mainTask.value.trim(), tasks: tasks.value,
    }, 'd2dTaskUpdated');
  });
  card.append(form);
  mainTask.focus();
}

async function runD2DAction(request, successKey) {
  if (!d2dReportState || d2dBusy) return;
  d2dBusy = true;
  renderD2D();
  try {
    const result = await window.altair.runD2DAction({ ...request, date: d2dDate });
    if (!result.ok) throw new Error(result.error || t('d2dActionFailed'));
    d2dReportState = result;
    renderD2D();
    setD2DStatus(t(successKey));
  } catch (error) {
    setD2DStatus(error.message || t('d2dActionFailed'), true);
  } finally {
    d2dBusy = false;
    renderD2D();
  }
}

function toast(message, type = 'info', action) {
  const region = $('#toasts');
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  const content = document.createElement('span');
  text(content, message);
  item.append(content);
  if (action) {
    const button = document.createElement('button');
    button.className = 'text-button';
    text(button, action.label);
    button.addEventListener('click', () => { action.run(); item.remove(); });
    item.append(button);
  }
  region.append(item);
  setTimeout(() => item.remove(), 5000);
}

function closeModal() {
  $('#modal').hidden = true;
  $('#modal-fields').replaceChildren();
  $('#modal-actions').replaceChildren();
}

function showModal({ title, message = '', fields = [], actions = [] }) {
  text($('#modal-title'), title);
  text($('#modal-text'), message);
  const fieldArea = $('#modal-fields');
  const actionArea = $('#modal-actions');
  fieldArea.replaceChildren();
  actionArea.replaceChildren();
  for (const field of fields) {
    const input = document.createElement('input');
    input.className = `modal-input ${field.className || ''}`;
    input.type = field.type || 'text';
    input.placeholder = field.placeholder || '';
    input.value = field.value ?? '';
    input.autocomplete = 'off';
    input.dataset.field = field.name;
    fieldArea.append(input);
  }
  for (const action of actions) {
    const button = document.createElement('button');
    button.className = `button ${action.primary ? 'primary' : 'secondary'}`;
    text(button, action.label);
    button.addEventListener('click', async () => {
      const values = Object.fromEntries($$('[data-field]', fieldArea).map((field) => [field.dataset.field, field.value]));
      try {
        if (action.run && await action.run(values) === false) return;
      } catch (error) {
        toast(error.message || t('error'), 'error');
        return;
      }
      if (action.close !== false) closeModal();
    });
    actionArea.append(button);
  }
  $('#modal').hidden = false;
  $('input', fieldArea)?.focus();
}

function showCloseDialog() {
  const choose = async (choice) => {
    const result = await window.altair.closeChoice(choice);
    if (!result.ok && !result.closed) toast(t('stopFailed'), 'error');
  };
  showModal({
    title: t('closeDialogTitle'),
    message: t('closeDialogText'),
    actions: [
      { label: t('cancel'), run: () => choose('cancel') },
      { label: t('stopAndClose'), primary: true, run: () => choose('stop') },
    ],
  });
}

function actionTooltipError(error, fallback) {
  if (error === 'The bot is already running in this mode.') return t('alreadyRunning');
  return fallback;
}

async function runAction(action) {
  if (action === 'close') {
    if (state.bot.running || state.bot.starting) showCloseDialog();
    else await window.altair.closeChoice('stop');
    return;
  }
  if (state.botActionBusy) return;
  if (action === 'restart') {
    state.botActionBusy = true;
    renderState();
    toast(t('restarting'), 'info');
    try {
      const targetMode = state.bot.mode === 'dev' ? 'dev' : 'start';
      const result = await window.altair.restartBot(targetMode);
      if (!result.ok) toast(actionTooltipError(result.error, t('restartFailed')), 'error');
    } finally {
      state.botActionBusy = false;
      renderState();
    }
    return;
  }
  if (action === 'stop') {
    if (!state.bot.running && !state.bot.starting) return toast(t('notRunning'), 'info');
    state.botActionBusy = true;
    renderState();
    try {
      const result = await window.altair.stopBot();
      if (!result.ok) toast(t('stopFailed'), 'error');
    } finally {
      state.botActionBusy = false;
      renderState();
    }
    return;
  }
  if (action !== 'start' && action !== 'dev') return;
  const requestedMode = action;
  if (state.bot.starting) return toast(t('starting'), 'info');
  if (state.bot.running) {
    if (state.bot.mode === requestedMode) return toast(t('alreadyRunning'));
    showModal({
      title: t('botControl'),
      message: t('switchModePrompt'),
      actions: [
        { label: t('cancel') },
        { label: t('restart'), primary: true, run: async () => {
          state.botActionBusy = true;
          renderState();
          try {
            const result = await window.altair.restartBot(requestedMode);
            if (!result.ok) toast(actionTooltipError(result.error, t('restartFailed')), 'error');
          } finally {
            state.botActionBusy = false;
            renderState();
          }
        } },
      ],
    });
    return;
  }
  state.botActionBusy = true;
  renderState();
  try {
    const result = await window.altair.startBot(requestedMode);
    if (!result.ok) {
      toast(actionTooltipError(result.error, t('startFailed')), 'error');
      if (result.error?.includes('prerequisites')) toast(t('prerequisiteError'), 'error');
    }
  } finally {
    state.botActionBusy = false;
    renderState();
  }
}

function openLimitEditor() {
  const selectedModel = $('#active-model')?.value;
  const model = state.models.models?.find((item) => item.name === selectedModel) || state.models.models?.[0];
  const selected = model?.name || '';
  showModal({
    title: t('limitsEdit'),
    message: t('limitsNote'),
    fields: [
      { name: 'model', placeholder: t('allModels'), value: selected },
      { name: 'rpm', placeholder: t('rpmPlaceholder'), type: 'number', value: model?.rpm ?? '' },
      { name: 'tpm', placeholder: t('tpmPlaceholder'), type: 'number', value: model?.tpm ?? '' },
      { name: 'rpd', placeholder: t('rpdPlaceholder'), type: 'number', value: model?.rpd ?? '' },
    ],
    actions: [
      { label: t('cancel') },
      { label: t('saveLimits'), primary: true, run: async ({ model: name, rpm, tpm, rpd }) => {
        if (!/^[A-Za-z0-9][\w./:-]{0,119}$/.test(name.trim())) {
          toast(t('invalidModel'), 'error');
          return false;
        }
        const parsed = [rpm, tpm, rpd].map(parseLimit);
        if (parsed.some((limit) => !limit.ok)) {
          toast(t('invalidLimitValue'), 'error');
          return false;
        }
        const config = await window.altair.getInitialState();
        const next = JSON.parse(JSON.stringify(config.state.models.config || { note: '', models: {} }));
        next.models ||= {};
        next.models[name.trim()] = { rpm: parsed[0].value, tpm: parsed[1].value, rpd: parsed[2].value };
        const result = await window.altair.saveRateLimits(next);
        if (!result.ok) {
          toast(result.error || t('invalidLimitValue'), 'error');
          return false;
        }
        state.models = (await window.altair.getInitialState()).state.models;
        renderModels();
        toast(t('limitsSaved'), 'success');
      } },
    ],
  });
}

function parseLimit(value) {
  if (value === '' || value == null) return { ok: true, value: null };
  const number = Number(value);
  return { ok: Number.isSafeInteger(number) && number > 0, value: number };
}

async function refreshLanguage(language) {
  if (!['id', 'en'].includes(language)) return;
  await window.altair.setLanguage(language);
  state.locale = language;
  localize();
}

function bindEvents() {
  $$('[data-page]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.page)));
  $$('[data-action]').forEach((button) => button.addEventListener('click', () => runAction(button.dataset.action)));
  $$('[data-navigate]').forEach((button) => button.addEventListener('click', () => navigate(button.dataset.navigate)));
  $$('[data-lang]').forEach((button) => button.addEventListener('click', () => refreshLanguage(button.dataset.lang)));
  $('#open-settings').addEventListener('click', () => navigate('settings'));
  $('#folder-shortcut').addEventListener('click', () => window.altair.openBotFolder());
  $('#open-folder').addEventListener('click', () => window.altair.openBotFolder());
  $('#choose-folder').addEventListener('click', async () => {
    await chooseBotFolder();
  });
  $('#auto-restart').addEventListener('change', (event) => window.altair.setAutoRestart(event.target.checked));
  $('#test-key').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    text(button, t('testing'));
    try {
      const result = await window.altair.testApiKey();
      const providerBadge = result.provider ? ` (${String(result.provider).toUpperCase()})` : '';
      if (result.ok && result.activeModelAvailable === false) {
        toast(`${t('testSuccessProvider')}${providerBadge} — model "${result.activeModel}" tidak tersedia di akun ini.`, 'error');
      } else {
        toast(result.ok ? `${t('testSuccessProvider')}${providerBadge}` : `${result.error || t('testFailed')}${providerBadge}`, result.ok ? 'success' : 'error');
      }
    } catch (error) {
      toast(error.message || t('testFailed'), 'error');
    } finally {
      text(button, t('testKey'));
      button.disabled = false;
    }
  });
  $('#open-google-ai-studio').addEventListener('click', async () => {
    try {
      await window.altair.openGoogleAiStudio();
    } catch (error) {
      toast(error.message || t('testFailed'), 'error');
    }
  });
  $('#reveal-key').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (state.keyVisible) {
      clearTimeout(state.revealTimer);
      state.keyVisible = false;
      text($('#api-key-value'), state.apiKey || t('unknownKey'));
      button.dataset.tip = 'showKey';
      button.dataset.tooltip = t('showKey');
      return;
    }
    const value = await window.altair.getApiKey();
    if (!value) return toast(t('noApiKey'), 'error');
    clearTimeout(state.revealTimer);
    state.keyVisible = true;
    text($('#api-key-value'), value);
    button.dataset.tip = 'hideKey';
    button.dataset.tooltip = t('hideKey');
    state.revealTimer = setTimeout(() => {
      text($('#api-key-value'), state.apiKey || t('unknownKey'));
      state.keyVisible = false;
      button.dataset.tip = 'showKey';
      button.dataset.tooltip = t('showKey');
    }, 15000);
  });
  $('#reveal-discord-token').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (state.discordTokenVisible) {
      clearTimeout(state.discordTokenRevealTimer);
      state.discordTokenVisible = false;
      text($('#discord-token-value'), state.discordToken || t('unknownKey'));
      button.dataset.tip = 'showToken';
      button.dataset.tooltip = t('showToken');
      return;
    }
    const token = await window.altair.getDiscordToken();
    if (!token) return toast(t('noDiscordToken'), 'error');
    clearTimeout(state.discordTokenRevealTimer);
    state.discordTokenVisible = true;
    text($('#discord-token-value'), token);
    button.dataset.tip = 'hideToken';
    button.dataset.tooltip = t('hideToken');
    state.discordTokenRevealTimer = setTimeout(() => {
      text($('#discord-token-value'), state.discordToken || t('unknownKey'));
      state.discordTokenVisible = false;
      button.dataset.tip = 'showToken';
      button.dataset.tooltip = t('showToken');
    }, 15000);
  });
  $('#copy-discord-token').addEventListener('click', async () => {
    const result = await window.altair.copyDiscordToken();
    toast(result.ok ? t('copied') : t('noDiscordToken'), result.ok ? 'success' : 'error');
  });
  $('#copy-key').addEventListener('click', async () => {
    const result = await window.altair.copyApiKey();
    toast(result.ok ? t('copied') : t('noApiKey'), result.ok ? 'success' : 'error');
  });
  $('#change-key').addEventListener('click', () => showModal({
    title: t('newApiKey'),
    fields: [{ name: 'key', type: 'password', placeholder: t('enterApiKey') }],
    actions: [
      { label: t('cancel') },
      { label: t('save'), primary: true, run: async ({ key }) => {
        const result = await window.altair.saveApiKey(key);
        if (result.ok) {
          clearTimeout(state.revealTimer);
          state.keyVisible = false;
          applyState((await window.altair.getInitialState()).state);
          renderState();
          toast(t('saved'), 'success');
        } else toast(t('noApiKey'), 'error');
      } },
    ],
  }));
  $('#api-key-select').addEventListener('change', async (event) => {
    const result = await window.altair.selectApiKey(Number(event.target.value));
    if (!result.ok) {
      toast(result.error || t('apiKeySelectFailed'), 'error');
      return;
    }
    clearTimeout(state.revealTimer);
    state.keyVisible = false;
    applyState((await window.altair.getInitialState()).state);
    renderState();
    toast(t('apiKeyRestart'), 'info', state.bot.running ? {
      label: t('restartNow'),
      run: () => runAction('restart'),
    } : null);
  });
  $('#active-provider').addEventListener('change', async (event) => {
    const result = await window.altair.setProvider(event.target.value);
    if (!result.ok) {
      toast(result.error || t('providerSetFailed'), 'error');
      renderState();
      return;
    }
    applyState((await window.altair.getInitialState()).state);
    toast(t('providerSynced'), 'success', state.bot.running ? {
      label: t('restartNow'),
      run: () => runAction('restart'),
    } : null);
  });
  $('#sync-provider-btn').addEventListener('click', async () => {
    const targetProvider = state.detectedProvider || state.models.detectedProvider;
    if (!targetProvider) return;
    const result = await window.altair.setProvider(targetProvider);
    if (!result.ok) {
      toast(result.error || t('providerSetFailed'), 'error');
      return;
    }
    applyState((await window.altair.getInitialState()).state);
    toast(t('providerSynced'), 'success', state.bot.running ? {
      label: t('restartNow'),
      run: () => runAction('restart'),
    } : null);
  });
  $('#active-model').addEventListener('change', async (event) => {
    const result = await window.altair.setModel(event.target.value);
    if (result.ok) {
      state.models.active = event.target.value;
      renderState();
      toast(t('modelRestart'), 'info', state.bot.running ? {
        label: t('restartNow'),
        run: () => runAction('restart'),
      } : null);
    } else toast(result.error || t('invalidModel'), 'error');
  });
  $('#restart-model').addEventListener('click', () => runAction('restart'));
  $('#edit-limits').addEventListener('click', openLimitEditor);
  $('#open-google-rate-limits').addEventListener('click', async () => {
    try {
      await window.altair.openGoogleRateLimits();
    } catch (error) {
      toast(error.message || t('openRateLimitsFailed'), 'error');
    }
  });
  ['#reminder-enabled', '#reminder-time', '#reminder-channel', '#reminder-purpose', '#reminder-message'].forEach((selector) => {
    $(selector).addEventListener('input', (event) => { event.currentTarget.dataset.dirty = 'true'; });
    $(selector).addEventListener('change', (event) => { event.currentTarget.dataset.dirty = 'true'; });
  });
  $('#save-reminder').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await window.altair.saveReminder({
        enabled: $('#reminder-enabled').checked,
        time: $('#reminder-time').value,
        channelId: $('#reminder-channel').value,
        purpose: $('#reminder-purpose').value,
        message: $('#reminder-message').value,
      });
      if (!result.ok) throw new Error(result.error || t('reminderSaveFailed'));
      state.reminder = result.reminder;
      ['#reminder-enabled', '#reminder-time', '#reminder-channel', '#reminder-purpose', '#reminder-message'].forEach((selector) => {
        delete $(selector).dataset.dirty;
      });
      renderReminderSettings(state.reminder);
      const statusKey = result.applied
        ? 'reminderApplied'
        : result.restartRequired ? 'reminderSavedRestart' : 'reminderSaved';
      text($('#reminder-status'), t(statusKey));
      toast(t(statusKey), result.restartRequired ? 'info' : 'success');
    } catch (error) {
      text($('#reminder-status'), error.message || t('reminderSaveFailed'));
      toast(error.message || t('reminderSaveFailed'), 'error');
    } finally {
      button.disabled = false;
    }
  });
  $('#d2d-member').addEventListener('change', async (event) => {
    const memberId = event.currentTarget.value;
    const result = await window.altair.selectD2DMember(memberId);
    if (!result.ok) {
      setD2DStatus(result.error || t('d2dLoadFailed'), true);
      return;
    }
    state.d2dMemberId = memberId;
    d2dReportState = null;
    await loadD2D();
  });
  $('#d2d-date').addEventListener('change', (event) => {
    d2dDate = event.currentTarget.value === 'yesterday' ? 'yesterday' : 'today';
    loadD2D().catch((error) => setD2DStatus(error.message || t('d2dLoadFailed'), true));
  });
  $('#d2d-refresh').addEventListener('click', () => {
    loadD2D().catch((error) => setD2DStatus(error.message || t('d2dLoadFailed'), true));
  });
  $('#d2d-monitor-date').addEventListener('change', (event) => {
    d2dMonitorDate = event.currentTarget.value || '';
    const previewWrap = $('#d2d-recap-preview-wrap');
    if (previewWrap) previewWrap.hidden = true;
    loadD2DMonitor(d2dMonitorDate).catch((error) => setD2DMonitorStatus(error.message || t('d2dLoadFailed'), true));
  });
  $('#d2d-monitor-refresh').addEventListener('click', () => {
    loadD2DMonitor($('#d2d-monitor-date')?.value || d2dMonitorDate).catch((error) => setD2DMonitorStatus(error.message || t('d2dLoadFailed'), true));
  });
  $('#d2d-recap-now').addEventListener('click', () => {
    const targetDate = $('#d2d-monitor-date')?.value || d2dMonitorDate || '';
    const countInfo = d2dMonitorState
      ? ` (${d2dMonitorState.submittedCount ?? 0}/${d2dMonitorState.totalMembers ?? 5})`
      : '';
    showModal({
      title: t('d2dRecapNowConfirmTitle'),
      message: `${t('d2dRecapNowConfirmText')}${targetDate ? ` [${targetDate}${countInfo}]` : ''}`,
      actions: [
        { label: t('cancel') },
        { label: t('d2dRecapNow'), primary: true, run: async () => {
          closeModal();
          await sendD2DRecapNow();
        } },
      ],
    });
  });
  $('#d2d-recap-txt').addEventListener('click', () => {
    generateD2DRecapToNotepad().catch((error) => setD2DMonitorStatus(error.message || t('d2dRecapFailed'), true));
  });
  $('#d2d-open-notepad').addEventListener('click', () => {
    openD2DRecapInNotepad().catch((error) => setD2DMonitorStatus(error.message || t('d2dOpenNotepadFailed'), true));
  });
  $('#d2d-submit').addEventListener('click', () => showModal({
    title: t('d2dSubmitConfirmTitle'),
    message: t('d2dSubmitConfirmText'),
    actions: [
      { label: t('cancel') },
      { label: t('d2dSubmit'), primary: true, run: async () => {
        closeModal();
        await runD2DAction({ action: 'submit' }, 'd2dSubmittedToast');
      } },
    ],
  }));
  $('#log-search').addEventListener('input', renderLogs);
  $('#log-filter').addEventListener('change', renderLogs);
  $('#pause-logs').addEventListener('click', (event) => {
    state.paused = !state.paused;
    text(event.currentTarget, t(state.paused ? 'resume' : 'pause'));
  });
  $('#copy-logs').addEventListener('click', async () => {
    await window.altair.copyLogs(state.logs.map((entry) => `${entry.time} ${entry.level.toUpperCase()} ${entry.text}`).join('\n'));
    toast(t('copied'), 'success');
  });
  $('#save-logs').addEventListener('click', async () => {
    const result = await window.altair.saveLogs(state.logs.map((entry) => `${entry.time} ${entry.level.toUpperCase()} ${entry.text}`).join('\n'));
    if (result.ok) toast(t('saved'), 'success');
  });
  $('#clear-logs').addEventListener('click', () => window.altair.clearLogs());
  $('#generate-announcement').addEventListener('click', generateAnnouncement);
  $('#announcement-input').addEventListener('input', () => {
    $('#announcement-preview').hidden = true;
    $('#announcement-draft').value = '';
  });
  $('#send-announcement').addEventListener('click', () => showModal({
    title: t('confirmAnnouncementTitle'),
    message: t('confirmAnnouncementText'),
    actions: [
      { label: t('cancel') },
      { label: t('sendAnnouncement'), primary: true, run: sendAnnouncement },
    ],
  }));
  $('#announcement-restart-bot').addEventListener('click', () => showModal({
    title: t('announcementRestartTitle'),
    message: t('announcementRestartConfirm'),
    actions: [
      { label: t('cancel') },
      { label: t('announcementRestartBot'), primary: true, run: restartBotForAnnouncements },
    ],
  }));
  $('#announcement-target').addEventListener('change', (event) => {
    state.announcementTargetChannelId = event.target.value;
    $('#announcement-preview').hidden = true;
    $('#announcement-draft').value = '';
    renderAnnouncementControls();
  });
  $('#modal-close').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (event) => { if (event.target === event.currentTarget) closeModal(); });
  $('#menu-search').addEventListener('input', (event) => {
    const query = event.target.value.toLowerCase();
    $$('.side-link').forEach((link) => { link.hidden = !link.textContent.toLowerCase().includes(query); });
  });
  $('#add-model').addEventListener('click', () => showModal({
    title: t('addModel'),
    fields: [{ name: 'model', placeholder: t('modelName') }],
    actions: [
      { label: t('cancel') },
      { label: t('save'), primary: true, run: async ({ model }) => {
        const name = model.trim();
        if (!/^[A-Za-z0-9][\w./:-]{0,119}$/.test(name)) return toast(t('invalidModel'), 'error');
        const initial = await window.altair.getInitialState();
        const config = initial.state.models.config || { note: '', models: {} };
        config.models[name] = { rpm: null, tpm: null, rpd: null };
        const saved = await window.altair.saveRateLimits(config);
        if (!saved.ok) {
          toast(saved.error || t('invalidLimitValue'), 'error');
          return false;
        }
        state.models = (await window.altair.getInitialState()).state.models;
        renderModels();
        toast(t('saved'), 'success');
      } },
    ],
  }));
  document.addEventListener('keydown', (event) => {
    const insideTerminal = Boolean(event.target?.closest?.('.terminal-pane'));
    if (event.key === 'Escape' && !insideTerminal) closeModal();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !insideTerminal) {
      event.preventDefault();
      $('#menu-search').focus();
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && /^[1-8]$/.test(event.key)) {
      event.preventDefault();
      navigate(['dashboard', 'terminal', 'apiModel', 'rateLimit', 'logs', 'settings', 'd2d', 'reminders'][Number(event.key) - 1]);
    }
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 's') runAction('start');
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'r') runAction('restart');
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'x') runAction('stop');
    if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'd') runAction('dev');
  });
}

async function generateAnnouncement() {
  if (state.generatingAnnouncement) return;
  const input = $('#announcement-input').value.trim();
  if (!input) return toast(t('announcementInputRequired'), 'error');
  const target = state.announcementTargets.find(({ channelId }) => channelId === state.announcementTargetChannelId);
  if (!target) {
    await loadAnnouncementTargets();
    return toast(t('announcementTargetsRequired'), 'error');
  }
  state.generatingAnnouncement = true;
  renderAnnouncementControls();
  try {
    const result = await window.altair.generateAnnouncement({ text: input, channelId: target.channelId });
    if (!result.ok) {
      toast(result.error || t('announcementGenerateFailed'), 'error');
      return;
    }
    $('#announcement-draft').value = result.draft;
    $('#announcement-preview').hidden = false;
    $('#announcement-preview').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    toast(error.message || t('announcementGenerateFailed'), 'error');
  } finally {
    state.generatingAnnouncement = false;
    renderAnnouncementControls();
  }
}

async function sendAnnouncement() {
  if (state.sendingAnnouncement) return;
  const content = $('#announcement-draft').value.trim();
  if (!content) return toast(t('announcementInputRequired'), 'error');
  const target = state.announcementTargets.find(({ channelId }) => channelId === state.announcementTargetChannelId);
  if (!target) return toast(t('announcementTargetsRequired'), 'error');
  state.sendingAnnouncement = true;
  renderAnnouncementControls();
  try {
    const result = await window.altair.sendAnnouncement({
      content,
      guildId: target.guildId,
      channelId: target.channelId,
    });
    if (!result.ok) {
      toast(result.error || t('announcementSendFailed'), 'error');
      return;
    }
    $('#announcement-input').value = '';
    $('#announcement-draft').value = '';
    $('#announcement-preview').hidden = true;
    toast(t('announcementSent'), 'success');
  } catch (error) {
    toast(error.message || t('announcementSendFailed'), 'error');
  } finally {
    state.sendingAnnouncement = false;
    renderAnnouncementControls();
  }
}

async function restartBotForAnnouncements() {
  const mode = state.bot.mode === 'dev' ? 'dev' : 'start';
  const restarted = await window.altair.restartBot(mode);
  if (!restarted.ok) return toast(restarted.error || t('announcementRestartFailed'), 'error');
  toast(t('announcementRestarting'), 'success');
}

function onEvent(event) {
  if (event.type === 'log') {
    state.logs.push(event);
    if (state.logs.length > 5000) state.logs.splice(0, state.logs.length - 5000);
    appendLog(event);
  } else if (event.type === 'logs-cleared') {
    state.logs = [];
    renderLogs();
  } else if (event.type === 'bot-state') {
    state.bot = { ...state.bot, ...event, running: Boolean(event.running), starting: Boolean(event.starting), uptimeMs: 0 };
    renderState();
    if (event.crashed) toast(t('botCrash'), 'error', { label: t('viewLogs'), run: () => navigate('logs') });
  } else if (event.type === 'state') {
    applyState(event);
  } else if (event.type === 'models') {
    state.models = event;
    renderState();
  } else if (event.type === 'env-settings') {
    state.apiKey = event.apiKey || '';
    state.apiKeySource = event.apiKeySource || '';
    state.apiKeyCount = event.apiKeyCount || 0;
    state.apiKeys = event.apiKeys || [];
    state.configuredProvider = event.configuredProvider || state.configuredProvider;
    state.detectedProvider = event.detectedProvider ?? state.detectedProvider;
    state.effectiveProvider = event.effectiveProvider || state.effectiveProvider;
    state.discordToken = event.discordToken || '';
    renderState();
  } else if (event.type === 'announcement-targets') {
    state.announcementTargets = event.targets || [];
    renderAnnouncementTargets();
    renderAnnouncementControls();
  } else if (event.type === 'usage') {
    if (event.success === false && event.retryAfterMs) toast(t('modelLimitedToast'), 'error');
    window.altair.getInitialState()
      .then(({ state: fresh }) => { state.models = fresh.models; renderModels(); })
      .catch((error) => toast(error.message || t('error'), 'error'));
  } else if (event.type === 'language') {
    if (event.language !== state.locale) { state.locale = event.language; localize(); }
  } else if (event.type === 'close-request') {
    showCloseDialog();
  } else if (event.type === 'prerequisite-error') {
    const messages = event.failures.map((failure) => {
      if (failure === 'runtime') return t('runtimeMissing');
      if (failure === 'npm') return t('npmMissing');
      if (failure === 'dependencies') return t('dependenciesMissing');
      if (failure === 'env') return t('envMissing');
      return t('folderMissing');
    });
    toast(messages.join(' '), 'error');
  } else if (event.type === 'api-key') {
    state.apiKey = event.masked;
    renderState();
  } else if (event.type === 'terminal-data' || event.type === 'terminal-exit') {
    window.AltairTerminalPage?.onTerminalEvent(event);
  } else if (event.type === 'reminders') {
    state.reminder = event.reminder;
    renderReminderSettings(state.reminder);
  } else if (event.type === 'navigate' && event.page) {
    navigate(event.page);
  } else if (event.type === 'd2d-submission') {
    if (Array.isArray(event.notifications)) {
      d2dNotifications = event.notifications;
    } else if (event.member) {
      d2dNotifications = [
        event,
        ...d2dNotifications.filter((item) => !(item.dateKey === event.dateKey && item.member === event.member)),
      ].slice(0, 25);
    }
    if (state.page !== 'd2d') {
      d2dUnreadNotifications += 1;
      renderD2DNavBadge();
    } else {
      renderD2DNotifications();
      loadD2DMonitor($('#d2d-monitor-date')?.value || d2dMonitorDate).catch(() => {});
      loadD2D().catch(() => {});
    }
    const actionLabel = t(event.isUpdate ? 'd2dNotifToastRevised' : 'd2dNotifToastNew');
    const launcherList = Array.isArray(event.launcherSubmittedMembers) && event.launcherSubmittedMembers.length > 0
      ? ` · ${t('d2dNotifSubmittedPrefix')} ${event.launcherSubmittedMembers.join(', ')}`
      : '';
    const countSuffix = Number.isFinite(event.submittedCount) && Number.isFinite(event.totalMembers)
      ? ` (${event.submittedCount}/${event.totalMembers})`
      : '';
    toast(
      `${event.member} ${actionLabel}${countSuffix}${launcherList}`,
      'success',
      { label: t('d2dNotifView'), run: () => navigate('d2d') }
    );
  }
}

function applyState(fresh) {
  state.locale = fresh.language || state.locale;
  state.bot = fresh.bot || state.bot;
  state.apiKey = fresh.apiKey || '';
  state.apiKeySource = fresh.apiKeySource || '';
  state.apiKeyCount = fresh.apiKeyCount || 0;
  state.apiKeys = fresh.apiKeys || [];
  state.configuredProvider = fresh.configuredProvider || state.configuredProvider;
  state.detectedProvider = fresh.detectedProvider ?? state.detectedProvider;
  state.effectiveProvider = fresh.effectiveProvider || state.effectiveProvider;
  state.discordToken = fresh.discordToken || '';
  state.models = fresh.models || state.models;
  state.logs = fresh.logs || state.logs;
  state.botPath = fresh.botPath || '';
  state.autoRestart = fresh.autoRestart;
  state.reminder = fresh.reminder || state.reminder;
  state.d2dMemberId = fresh.d2dMemberId || state.d2dMemberId;
  if (Array.isArray(fresh.d2dNotifications)) {
    d2dNotifications = fresh.d2dNotifications;
  }
  localize();
  renderD2DNavBadge();
  renderD2DNotifications();
}

async function initialize() {
  bindEvents();
  window.altair.onEvent(onEvent);
  const initial = await window.altair.getInitialState();
  state.locales = initial.locales;
  applyState(initial.state);
  window.AltairTerminalPage?.initialize(t, initial.terminal, toast);
  if (state.bot.running && state.bot.launcherManaged) await loadAnnouncementTargets();
  navigate('dashboard');
  if (!state.botPath) {
    showModal({
      title: t('botFolder'),
      message: t('folderMissing'),
      actions: [
        { label: t('cancel') },
        { label: t('chooseFolder'), primary: true, run: chooseBotFolder },
      ],
    });
  }

  setInterval(() => {
    if (state.bot.running && state.bot.startedAt) {
      state.bot.uptimeMs = Date.now() - Date.parse(state.bot.startedAt);
      renderUptimeOnly();
    }
  }, 5000);
}

async function loadAnnouncementTargets() {
  if (!state.bot.running || state.bot.launcherManaged !== true) return;
  const result = await window.altair.getAnnouncementTargets();
  if (!result.ok) {
    state.announcementTargets = [];
    renderAnnouncementTargets();
    renderAnnouncementControls();
    return;
  }
  state.announcementTargets = result.targets || [];
  renderAnnouncementTargets();
  renderAnnouncementControls();
}

async function chooseBotFolder() {
  const result = await window.altair.selectBotFolder();
  if (result.ok) {
    closeModal();
    toast(t('saved'), 'success');
  } else if (result.error === 'Stop the running bot before changing its project folder.') {
    toast(t('folderBotRunning'), 'error');
  } else if (!result.canceled) {
    toast(t('folderInvalid'), 'error');
  }
}

initialize().catch((error) => toast(error.message, 'error'));
