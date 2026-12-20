'use strict';

const elements = Object.fromEntries([
  'status-text', 'status-note', 'status-dot', 'updated-at', 'run-button',
  'resume-button', 'stop-button', 'enabled-toggle', 'notice', 'empty-games', 'game-list',
  'keep-schedule-toggle', 'next-run', 'schedule-help',
  'schedule-time-list', 'time-input', 'add-time-button', 'preset-times-button',
].map(id => [id, document.getElementById(id)]));

const DEFAULT_SCHEDULE_TIMES = ['00:20', '12:00', '20:00'];
const MAX_SCHEDULE_TIMES = 8;

const states = {
  idle: ['准备就绪，尚未开始领取', 'neutral'],
  running: ['正在检查并领取本周游戏…', 'active'],
  claimed: ['本周游戏已领取', 'success'],
  already_owned: ['本周游戏已在你的游戏库中', 'success'],
  no_free_games: ['本周暂无符合条件的免费游戏', 'neutral'],
  needs_login: ['请先登录 Epic，本次领取尚未完成', 'attention'],
  needs_attention: ['本次领取需要你处理，尚未确认成功', 'attention'],
  interrupted: ['本次任务已中断，未确认全部领取', 'attention'],
  stopped: ['本次任务已停止，未确认全部领取', 'neutral'],
  failed: ['本次任务未完成，请查看提示后重试', 'attention'],
  completed: ['本次检查已结束，请查看下方领取结果', 'neutral'],
};
const gameStates = {
  claimed: ['已领取', 'success'],
  already_owned: ['已拥有·已跳过', 'success'],
  owned: ['已拥有', 'success'],
  pending: ['待处理', 'neutral'],
  running: ['处理中', 'neutral'],
  failed: ['未完成', 'attention'],
  needs_login: ['待登录', 'attention'],
  needs_attention: ['待确认', 'attention'],
  interrupted: ['已中断', 'attention'],
  stopped: ['已停止', 'neutral'],
  skipped: ['已跳过', 'neutral'],
};

let snapshot = { settings: { enabled: false }, status: { state: 'loading', games: [] }, job: null };
let busy = false;
let loaded = false;
let initialChanges = {};
let timeFormatter;
let renderedGamesKey;
let renderedTimesKey;

function normalizeScheduleTimes(settings) {
  if (Array.isArray(settings?.scheduleTimes)) {
    const valid = [...new Set(settings.scheduleTimes
      .filter(value => typeof value === 'string')
      .map(value => value.trim())
      .filter(value => /^([01]\d|2[0-3]):([0-5]\d)$/.test(value)))].sort().slice(0, MAX_SCHEDULE_TIMES);
    if (valid.length) return valid;
  }
  if (Number.isInteger(settings?.hour) || Number.isInteger(settings?.minute)) {
    const hour = Number.isInteger(settings.hour) && settings.hour >= 0 && settings.hour <= 23 ? settings.hour : 23;
    const minute = Number.isInteger(settings.minute) && settings.minute >= 0 && settings.minute <= 59 ? settings.minute : 35;
    return [`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`];
  }
  return [...DEFAULT_SCHEDULE_TIMES];
}

function plainText(value, maximum = 600) {
  return typeof value === 'string' ? value.slice(0, maximum) : '';
}

function showNotice(message = '') {
  elements.notice.textContent = plainText(message);
  elements.notice.hidden = !elements.notice.textContent;
}

function storeLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.hostname === 'store.epicgames.com'
        && !url.username && !url.password && !url.port) return url.href;
  } catch { /* Render an ordinary title when the link is not a trusted store URL. */ }
  return null;
}

function displayTime(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '尚未运行';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '尚未运行';
  timeFormatter ||= new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return timeFormatter.format(date);
}

function renderGames(status) {
  const games = Array.isArray(status.games) ? status.games.slice(0, 10)
    .filter(game => game && typeof game === 'object').map(game => ({
      title: plainText(game.title, 200) || '未命名游戏',
      url: storeLink(game.url), reason: plainText(game.reason, 300),
      status: plainText(game.status, 40),
    })) : [];
  elements['empty-games'].hidden = games.length > 0;
  elements['empty-games'].textContent = status.state === 'no_free_games'
    ? '本周暂无可领取游戏' : status.running || status.state === 'running'
      ? '正在检查本周游戏…' : '尚无领取记录';
  // Progress notes and button states change more often than the game list.
  // Keep existing links and layout when their displayed data has not changed.
  const key = JSON.stringify(games);
  if (key === renderedGamesKey) return;
  renderedGamesKey = key;
  const items = document.createDocumentFragment();
  for (const game of games) {
    const item = document.createElement('li');
    const details = document.createElement('div');
    details.className = 'game-details';
    const url = game.url;
    const title = document.createElement(url ? 'a' : 'span');
    title.className = 'game-title';
    title.textContent = game.title;
    if (url) {
      title.href = url;
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    details.append(title);
    const reason = game.reason;
    if (reason) {
      const explanation = document.createElement('small');
      explanation.className = 'game-reason';
      explanation.textContent = reason;
      details.append(explanation);
    }
    const badge = document.createElement('span');
    const [label, tone] = Object.hasOwn(gameStates, game.status) ? gameStates[game.status] : ['未确认', 'neutral'];
    badge.className = 'game-state';
    badge.textContent = label;
    badge.dataset.tone = tone;
    item.append(details, badge);
    items.append(item);
  }
  elements['game-list'].replaceChildren(items);
}

function renderScheduleTimes(times) {
  const disabled = busy || !loaded;
  const isPreset = times.length === DEFAULT_SCHEDULE_TIMES.length &&
    times.every((time, index) => time === DEFAULT_SCHEDULE_TIMES[index]);
  elements['time-input'].disabled = disabled || times.length >= MAX_SCHEDULE_TIMES;
  elements['add-time-button'].disabled = disabled || times.length >= MAX_SCHEDULE_TIMES;
  elements['preset-times-button'].disabled = disabled || isPreset;
  const key = JSON.stringify([times, disabled]);
  if (key === renderedTimesKey) return;
  renderedTimesKey = key;
  const fragment = document.createDocumentFragment();
  for (const slot of times) {
    const item = document.createElement('li');
    item.className = 'time-chip';
    const label = document.createElement('span');
    label.textContent = slot;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'time-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `删除 ${slot}`);
    remove.dataset.time = slot;
    remove.disabled = disabled || times.length <= 1;
    remove.addEventListener('click', () => {
      const current = normalizeScheduleTimes(snapshot.settings);
      if (current.length <= 1) return;
      void request('setScheduleTimes', { scheduleTimes: current.filter(value => value !== slot) });
    });
    item.append(label, remove);
    fragment.append(item);
  }
  elements['schedule-time-list'].replaceChildren(fragment);
}

function render() {
  const status = snapshot.status || {};
  const running = Boolean(status.running) || status.state === 'running';
  const pendingGame = Array.isArray(snapshot.job?.games)
    ? snapshot.job.games.find(game => game && !['claimed', 'already_owned'].includes(game.status)) : null;
  const resumable = snapshot.job?.phase === 'manual' &&
    ['product', 'checkout', 'submitted'].includes(pendingGame?.resumeStage);
  const [label, tone] = Object.hasOwn(states, status.state)
    ? states[status.state] : [loaded ? '尚未确认当前领取状态' : '正在读取最近状态…', 'neutral'];
  elements['status-text'].textContent = label;
  elements['status-dot'].dataset.tone = tone;
  elements['status-note'].textContent = plainText(status.note);
  elements['status-note'].hidden = !elements['status-note'].textContent;
  elements['updated-at'].textContent = displayTime(status.updatedAt);
  elements['enabled-toggle'].checked = snapshot.settings?.enabled === true;
  elements['enabled-toggle'].disabled = busy || !loaded;
  elements['keep-schedule-toggle'].checked = snapshot.settings?.keepScheduleOnFailure !== false;
  elements['keep-schedule-toggle'].disabled = busy || !loaded;
  elements['next-run'].textContent = snapshot.settings?.enabled === true
    ? Number.isFinite(status.nextRunAt) && status.nextRunAt > 0
      ? `下次检查：${displayTime(status.nextRunAt)}（北京时间）` : '每日定时已开启，等待安排下次检查'
    : '每日定时已关闭；开启上方开关后才会自动检查';
  elements['schedule-help'].textContent = snapshot.settings?.keepScheduleOnFailure !== false
    ? '本轮暂停后，下次检查时间自动按原进度继续。验证码仍需手动完成。'
    : '遇到登录、验证超时或领取失败时，会自动关闭每日定时。';
  renderScheduleTimes(normalizeScheduleTimes(snapshot.settings));
  elements['run-button'].hidden = resumable;
  elements['run-button'].disabled = busy || !loaded || running || Boolean(snapshot.job);
  elements['resume-button'].hidden = !resumable;
  elements['resume-button'].disabled = busy || !loaded || running || !resumable;
  elements['stop-button'].disabled = busy || !loaded
    || (!snapshot.job && !running && !Number.isInteger(status.tabId));
  renderGames(status);
}

function acceptSnapshot(response) {
  if (response?.settings && typeof response.settings === 'object') snapshot.settings = response.settings;
  if (response?.status && typeof response.status === 'object') snapshot.status = response.status;
  if (response && Object.hasOwn(response, 'job')) snapshot.job = response.job;
}

async function loadSnapshot() {
  try {
    // Viewing saved results must not wake the claim worker, run recovery,
    // rewrite storage or redraw Chrome's toolbar. Commands still go through
    // the worker's initialization and validation when explicitly requested.
    const stored = await chrome.storage.local.get(['settings', 'status', 'job']);
    acceptSnapshot({ status: { state: 'idle', games: [] }, job: null, ...stored, ...initialChanges });
    loaded = true;
  } catch {
    showNotice('暂时无法读取状态，请重新打开助手后重试。');
  } finally {
    initialChanges = null;
    render();
  }
}

async function request(type, extra = {}) {
  busy = true;
  showNotice();
  render();
  try {
    const response = await chrome.runtime.sendMessage({ type, ...extra });
    acceptSnapshot(response);
    if (!response || response.ok === false) {
      showNotice(plainText(response?.error) || '暂时无法完成操作，请稍后重试。');
    } else {
      loaded = true;
    }
  } catch {
    showNotice('暂时无法读取或更新状态，请重新打开助手后重试。');
  } finally {
    busy = false;
    render();
  }
}

elements['run-button'].addEventListener('click', () => request('runNow'));
elements['resume-button'].addEventListener('click', () => request('resume'));
elements['stop-button'].addEventListener('click', () => request('stop'));
elements['enabled-toggle'].addEventListener('change', event => request('setEnabled', { enabled: event.target.checked }));
elements['keep-schedule-toggle'].addEventListener('change', event => request('setKeepScheduleOnFailure', { enabled: event.target.checked }));
elements['add-time-button'].addEventListener('click', () => {
  const value = plainText(elements['time-input'].value, 10).trim();
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(value)) {
    showNotice('请选择有效的北京时间（HH:MM）。');
    return;
  }
  const current = normalizeScheduleTimes(snapshot.settings);
  if (current.includes(value)) {
    showNotice(`检查时间 ${value} 已存在。`);
    return;
  }
  if (current.length >= MAX_SCHEDULE_TIMES) {
    showNotice(`最多可设置 ${MAX_SCHEDULE_TIMES} 个检查时间。`);
    return;
  }
  void request('setScheduleTimes', { scheduleTimes: [...current, value] });
});
elements['preset-times-button'].addEventListener('click', () => {
  void request('setScheduleTimes', { scheduleTimes: [...DEFAULT_SCHEDULE_TIMES] });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const update = {};
  if (changes.settings) update.settings = changes.settings.newValue || { enabled: false };
  if (changes.status) update.status = changes.status.newValue || { state: 'idle', games: [] };
  if (changes.job) update.job = changes.job.newValue || null;
  if (Object.keys(update).length) {
    // An update received during the first read is newer than that read's
    // snapshot; do not replace it with an older completed/paused task.
    if (initialChanges) Object.assign(initialChanges, update);
    acceptSnapshot(update);
    render();
  }
});

void loadSnapshot();
