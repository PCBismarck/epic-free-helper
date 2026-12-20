import { PROMOTIONS_URL, selectWeeklyPcGames, canonicalProductUrl, summarizeClaim } from './rules.js';
import { claimGame } from './engine.js';

const DAILY_ALARM = 'epic-daily';
const DEADLINE_PREFIX = 'epic-deadline-';
const RUN_LIMIT_MS = 5 * 60 * 1000;
const MAX_GAMES = 10;
const MAX_SCHEDULE_TIMES = 8;
const DEFAULT_SCHEDULE_TIMES = ['00:20', '12:00', '20:00'];
const DEFAULT_SETTINGS = { enabled: false, keepScheduleOnFailure: true, scheduleTimes: DEFAULT_SCHEDULE_TIMES, hour: 0, minute: 20 };
const EMPTY_STATUS = { state: 'idle', note: '可手动领取，也可开启每日定时检查。', games: [], running: false, updatedAt: null, nextRunAt: null, tabId: null };
let sessionId;
let activeRun = null;
let mutationTail = Promise.resolve();
let lastToolbarKey;
let timeFormatter;

// Short state transitions are serialized. The page engine runs outside this
// queue so Stop can cancel it while it is waiting for a page or network request.
function exclusive(action) {
  const result = mutationTail.then(action);
  mutationTail = result.catch(() => {});
  return result;
}

function formatTimeSlot(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parseTimeSlot(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? { hour: Number(match[1]), minute: Number(match[2]), text: `${match[1]}:${match[2]}` } : null;
}

function normalizeScheduleTimes(rawTimes, fallback = DEFAULT_SCHEDULE_TIMES) {
  if (!Array.isArray(rawTimes)) return [...fallback];
  const seen = new Set();
  for (const entry of rawTimes) {
    const parsed = parseTimeSlot(entry);
    if (parsed) seen.add(parsed.text);
  }
  const sorted = [...seen].sort();
  return sorted.length ? sorted.slice(0, MAX_SCHEDULE_TIMES) : [...fallback];
}

function validateScheduleTimesInput(rawTimes) {
  if (!Array.isArray(rawTimes) || rawTimes.length === 0 || rawTimes.length > MAX_SCHEDULE_TIMES) return null;
  const seen = new Set();
  for (const entry of rawTimes) {
    const parsed = parseTimeSlot(entry);
    if (!parsed) return null;
    seen.add(parsed.text);
  }
  return [...seen].sort();
}

function normalizeSettings(settings = {}) {
  let scheduleTimes;
  if (Array.isArray(settings.scheduleTimes)) {
    scheduleTimes = normalizeScheduleTimes(settings.scheduleTimes, DEFAULT_SCHEDULE_TIMES);
  } else if (Number.isInteger(settings.hour) || Number.isInteger(settings.minute)) {
    const hour = Number.isInteger(settings.hour) && settings.hour >= 0 && settings.hour <= 23 ? settings.hour : 23;
    const minute = Number.isInteger(settings.minute) && settings.minute >= 0 && settings.minute <= 59 ? settings.minute : 35;
    scheduleTimes = [formatTimeSlot(hour, minute)];
  } else {
    scheduleTimes = [...DEFAULT_SCHEDULE_TIMES];
  }
  const first = parseTimeSlot(scheduleTimes[0]);
  return {
    enabled: settings.enabled === true,
    keepScheduleOnFailure: settings.keepScheduleOnFailure !== false,
    scheduleTimes,
    hour: first.hour,
    minute: first.minute,
  };
}

function applyFailurePolicy(settings) {
  if (!settings.keepScheduleOnFailure) settings.enabled = false;
}

function scheduleNote(settings) {
  return settings.enabled ? '每日定时仍开启，下次检查时间见下方。' : '每日定时已关闭。';
}

function hasUnconfirmedSubmission(games) {
  return Array.isArray(games) && games.some(game => game?.resumeStage === 'submitted' &&
    !['claimed', 'already_owned'].includes(game.status));
}

function isConfirmedGame(game) {
  return ['claimed', 'already_owned'].includes(game?.status);
}

function allGamesExpired(games, now = Date.now()) {
  return Array.isArray(games) && games.length > 0 && games.every(game =>
    Number.isFinite(Date.parse(game?.end)) && Date.parse(game.end) <= now);
}

function allConfirmedStillActive(status, now = Date.now()) {
  const games = Array.isArray(status?.games) ? status.games : [];
  return ['claimed', 'already_owned'].includes(status?.state) &&
    games.length > 0 &&
    games.every(game => isConfirmedGame(game) && Number.isFinite(Date.parse(game?.end)) && Date.parse(game.end) > now);
}

function promotionsAlreadyConfirmed(status, currentGames) {
  if (!['claimed', 'already_owned'].includes(status?.state)) return false;
  const saved = Array.isArray(status?.games) ? status.games : [];
  if (!currentGames.length || !saved.length || !saved.every(isConfirmedGame)) return false;
  return currentGames.every(current => saved.some(prev =>
    isConfirmedGame(prev) &&
    prev.id === current.id &&
    prev.namespace === current.namespace &&
    prev.url === current.url &&
    prev.end === current.end));
}

function normalizeState(data) {
  return { settings: normalizeSettings(data.settings), status: { ...EMPTY_STATUS, ...data.status }, job: data.job || null };
}

async function readState() {
  return normalizeState(await chrome.storage.local.get(['settings', 'status', 'job']));
}

async function updateToolbar({ status, settings }) {
  const games = Array.isArray(status.games) ? status.games : [];
  const successful = game => ['claimed', 'already_owned'].includes(game?.status);
  const attention = value => ['failed', 'needs_login', 'needs_attention', 'interrupted'].includes(value);
  const completed = games.filter(successful).length;
  const problem = games.find(game => attention(game?.status));
  let text = '', color = '#64748b', label = '尚未运行';
  if (status.running || status.state === 'running') {
    text = '…'; color = '#2563eb'; label = `正在检查（已确认 ${completed}/${games.length} 款）`;
  } else if (attention(status.state) || problem) {
    text = '!'; color = '#dc2626'; label = '领取未完成，需要处理';
  } else if (['claimed', 'already_owned'].includes(status.state)) {
    // A single successful game must never hide an unconfirmed game.
    if (games.length && completed === games.length) {
      text = '✓'; color = '#15803d'; label = `最近一轮全部确认在库（${completed} 款）`;
    } else {
      text = '!'; color = '#dc2626'; label = '领取结果不完整，需要检查';
    }
  } else if (status.state === 'stopped' || status.state === 'no_free_games') {
    text = '–'; color = '#a16207';
    label = status.state === 'stopped' ? '任务已停止，未确认全部领取' : '本轮没有符合条件的周免游戏';
  }
  const detail = problem
    ? [problem.title, problem.reason].filter(value => typeof value === 'string').join('：')
    : status.note;
  const when = status.updatedAt ? new Date(status.updatedAt) : null;
  let updated = '';
  if (when && Number.isFinite(when.getTime())) {
    timeFormatter ||= new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    updated = `最近更新：${timeFormatter.format(when)}`;
  }
  const timesText = Array.isArray(settings.scheduleTimes) && settings.scheduleTimes.length
    ? `（${settings.scheduleTimes.join('、')}）` : '';
  const title = ['Epic 周免领取助手', label, typeof detail === 'string' ? detail.slice(0, 300) : '', updated,
    settings.enabled ? `每日定时已开启${timesText}` : '每日定时已关闭', '点击查看每款游戏的结果'].filter(Boolean).join('\n');
  const key = JSON.stringify([text, color, title]);
  // Chrome retains action state while this worker sleeps. The session cache
  // disappears on browser/extension restart, when the badge must be restored.
  if (key === lastToolbarKey) return;
  // A toolbar API failure must not interrupt saving or completing a claim.
  try {
    const results = await Promise.allSettled([
      chrome.action.setBadgeBackgroundColor({ color }),
      chrome.action.setBadgeTextColor({ color: '#ffffff' }),
      chrome.action.setTitle({ title }),
    ]);
    await chrome.action.setBadgeText({ text });
    if (results.some(result => result.status === 'rejected')) return;
    lastToolbarKey = key;
    await chrome.storage.session.set({ epicToolbarKey: key });
  } catch { /* Claim state remains available in the popup. */ }
}

async function saveState(changes) {
  await chrome.storage.local.set(changes);
  if (changes.status || changes.settings) await updateToolbar(await readState());
}

async function response(ok = true, error) {
  const { settings, status, job } = await readState();
  return { ok, settings, status, job, ...(error ? { error } : {}) };
}

function nextBeijingRun(settings, now = Date.now()) {
  const times = normalizeSettings(settings).scheduleTimes;
  const shifted = new Date(now + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  let earliest = Infinity;
  for (const slot of times) {
    const { hour, minute } = parseTimeSlot(slot);
    let when = Date.UTC(year, month, day, hour, minute) - 8 * 60 * 60 * 1000;
    if (when <= now) when += 24 * 60 * 60 * 1000;
    if (when < earliest) earliest = when;
  }
  return earliest;
}

async function syncSchedule(settings, status, reset = false) {
  if (!settings.enabled) {
    await chrome.alarms.clear(DAILY_ALARM);
    return { ...status, nextRunAt: null };
  }
  const existing = reset ? null : await chrome.alarms.get(DAILY_ALARM);
  // Preserve a due alarm when the worker wakes to handle it. An absent alarm
  // is recreated for the next configured Beijing slot; there is no catch-up loop.
  const when = existing?.scheduledTime ?? nextBeijingRun(settings);
  if (!existing) await chrome.alarms.create(DAILY_ALARM, { when });
  return { ...status, nextRunAt: when };
}

async function recordedTabExists(job) {
  if (!job || job.sessionId !== sessionId || !Number.isInteger(job.tabId)) return false;
  try { await chrome.tabs.get(job.tabId); return true; } catch { return false; }
}

async function closeRecordedTab(job) {
  if (!job || job.sessionId !== sessionId || !Number.isInteger(job.tabId)) return;
  // No tabs.query: only a tab ID returned by our own tabs.create is eligible.
  try { await chrome.tabs.remove(job.tabId); } catch { /* Already closed. */ }
}

async function initialize() {
  const session = await chrome.storage.session.get(['epicSessionId', 'epicToolbarKey']);
  sessionId = session.epicSessionId || crypto.randomUUID();
  lastToolbarKey = session.epicToolbarKey;
  if (!session.epicSessionId) await chrome.storage.session.set({ epicSessionId: sessionId });
  const stored = await chrome.storage.local.get(['settings', 'status', 'job']);
  let { settings, status, job } = normalizeState(stored);
  if (job) {
    applyFailurePolicy(settings);
    await chrome.alarms.clear(`${DEADLINE_PREFIX}${job.runId}`);
    if (job.sessionId !== sessionId || job.phase === 'detached') {
      // Tab IDs must not be trusted across browser sessions. Keep an explicit
      // block until Stop instead of possibly closing somebody else's tab.
      job = { ...job, phase: 'detached', tabId: null };
      status = { ...status, state: 'interrupted', note: '浏览器或扩展已重启，本轮不会继续。请关闭之前的领取页，再点“停止”清除任务记录。', running: false, tabId: null };
    } else if ((job.phase === 'manual' || settings.keepScheduleOnFailure) && await recordedTabExists(job)) {
      if (job.phase !== 'manual') status = { ...status, state: 'interrupted', note: '后台任务中断，已保留领取页和进度，可继续任务。' };
      job = { ...job, phase: 'manual' };
      status = { ...status, running: false, tabId: job.tabId };
    } else if (settings.keepScheduleOnFailure) {
      job = { ...job, phase: 'detached', tabId: null };
      status = { ...status, state: 'interrupted', note: '上次领取页已不可用，请检查上次结果后停止旧任务。', running: false, tabId: null };
    } else {
      await closeRecordedTab(job);
      job = null;
      status = { ...status, state: 'interrupted', note: '后台任务中断，已停止并关闭本轮领取页。请先检查上次结果。', running: false, tabId: null };
    }
    status.updatedAt = new Date().toISOString();
  } else if (status.running) {
    applyFailurePolicy(settings);
    status = { ...status, state: 'interrupted', note: '上次任务状态不完整，已停止本轮。', running: false, tabId: null, updatedAt: new Date().toISOString() };
  }
  status = await syncSchedule(settings, status);
  const changes = Object.fromEntries(Object.entries({ settings, status, job })
    .filter(([key, value]) => JSON.stringify(stored[key]) !== JSON.stringify(value)));
  if (Object.keys(changes).length) await saveState(changes);
  // Also restore a missing badge after browser startup when stored data is
  // already normalized; an ordinary worker wake uses the session cache.
  await updateToolbar({ settings, status });
}

const ready = exclusive(initialize);

function cancelled(run) {
  return run.cancelled || activeRun !== run || Date.now() >= run.deadline;
}

async function saveProgress(run, note, game, stage) {
  return exclusive(async () => {
    if (cancelled(run)) return false;
    const data = await readState();
    if (data.job?.runId !== run.runId) return false;
    if (game && ['product', 'checkout', 'submitted'].includes(stage)) game.resumeStage = stage;
    await saveState({
      job: { ...data.job, tabId: run.tabId, games: run.games },
      status: { ...data.status, note, games: run.games, updatedAt: new Date().toISOString() },
    });
    return true;
  });
}

async function finishRun(run, state, note, keepTab = false) {
  return exclusive(async () => {
    if (activeRun !== run || run.cancelled) return;
    run.cancelled = true;
    clearTimeout(run.timer);
    run.abort?.abort();
    const data = await readState();
    if (data.job?.runId !== run.runId) { activeRun = null; return; }
    await chrome.alarms.clear(`${DEADLINE_PREFIX}${run.runId}`);
    const safeSuccess = ['claimed', 'already_owned', 'no_free_games'].includes(state);
    if (!safeSuccess) applyFailurePolicy(data.settings);
    const pendingSubmission = hasUnconfirmedSubmission(run.games);
    const preserve = (keepTab || pendingSubmission) && await recordedTabExists(data.job);
    if (!preserve) await closeRecordedTab(data.job);
    const status = await syncSchedule(data.settings, {
      ...data.status, state, note: safeSuccess ? note : `${note} ${scheduleNote(data.settings)}`, games: run.games,
      running: false, updatedAt: new Date().toISOString(),
      tabId: preserve ? data.job.tabId : null,
    });
    await saveState({
      settings: data.settings, status,
      job: preserve ? { ...data.job, phase: 'manual', games: run.games }
        : pendingSubmission ? { ...data.job, phase: 'detached', tabId: null, games: run.games } : null,
    });
    activeRun = null;
  });
}

async function fetchGames(run) {
  run.abort = new AbortController();
  const timeout = setTimeout(() => run.abort.abort(), 15000);
  try {
    const result = await fetch(PROMOTIONS_URL, { signal: run.abort.signal, credentials: 'omit' });
    if (!result.ok) throw new Error('promotions_unavailable');
    const games = selectWeeklyPcGames(await result.json());
    if (games.length > MAX_GAMES) throw new Error('too_many_games');
    if (games.some(game => canonicalProductUrl(game.url) !== game.url)) throw new Error('invalid_product_url');
    return games.map(game => ({ ...game, status: 'pending' }));
  } finally { clearTimeout(timeout); run.abort = null; }
}

async function executeRun(run) {
  try {
    if (run.resuming && run.resumeGame && run.resumeGame.originalPrice === 0 &&
        (!Array.isArray(run.resumeGame.offerIds) || run.resumeGame.offerIds.length === 0)) {
      // Jobs created before Holiday Sale identity support do not contain the
      // underlying checkout Offer ID. Refresh only the matching official item
      // before continuing its retained page; never guess from the title or URL.
      const currentGames = await fetchGames(run);
      const current = currentGames.find(game => game.url === run.resumeGame.url &&
        game.id === run.resumeGame.id && game.namespace === run.resumeGame.namespace);
      if (!current) {
        await finishRun(run, 'needs_attention', '保留任务对应的官方周免身份已变化，已停止并保留页面；请停止旧任务后重新检查', true);
        return;
      }
      if (Array.isArray(current.offerIds) && current.offerIds.length) {
        run.resumeGame.offerIds = current.offerIds;
        if (!await saveProgress(run, '已刷新保留任务的官方商品身份，继续检查结账页', run.resumeGame, run.resumeGame.resumeStage)) return;
      }
    }
    if (!run.resuming) {
      run.games = await fetchGames(run);
      if (cancelled(run)) return;
      if (!run.games.length) {
        await finishRun(run, 'no_free_games', '没有找到符合规则的 PC 周免游戏，本次没有领取。');
        return;
      }
      if (run.source === 'scheduled' && promotionsAlreadyConfirmed(run.previousStatus, run.games)) {
        run.games = run.previousStatus.games;
        await finishRun(run, run.previousStatus.state, '当前免费游戏已全部确认在库，本次定时已跳过。');
        return;
      }
      if (!await saveProgress(run, `找到 ${run.games.length} 款 PC 周免，准备逐一检查。`)) return;
      const created = await exclusive(async () => {
        if (cancelled(run)) return false;
        const data = await readState();
        if (data.job?.runId !== run.runId) return false;
        const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
        run.tabId = tab.id;
        try {
          // Persist the returned ID immediately, before navigating or claiming.
          await saveState({ job: { ...data.job, tabId: tab.id, games: run.games } });
        } catch (error) {
          await closeRecordedTab({ sessionId, tabId: tab.id });
          throw error;
        }
        return true;
      });
      if (!created) return;
    }
    for (const game of run.games) {
      if (['claimed', 'already_owned'].includes(game.status)) continue;
      const resumeStage = run.resumeGame === game ? game.resumeStage : null;
      game.status = 'pending';
      delete game.reason;
      if (!await saveProgress(run, `正在检查：${game.title}`, game, resumeStage || 'product')) return;
      const result = await claimGame(run.tabId, game, () => cancelled(run),
        (note, stage) => saveProgress(run, `${game.title}：${note}`, game, stage), resumeStage);
      if (cancelled(run)) return;
      if (!['claimed', 'already_owned', 'needs_login', 'needs_attention', 'failed'].includes(result?.status)) throw new Error('invalid_engine_result');
      game.status = result.status;
      if (result.reason) game.reason = String(result.reason).slice(0, 300);
      else if (game.status === 'already_owned') game.reason = '已在当前账号的游戏库中，本轮已跳过领取。';
      if (!['claimed', 'already_owned'].includes(game.status)) {
        const manual = ['needs_login', 'needs_attention'].includes(game.status);
        const note = game.status === 'needs_login'
          ? '需要登录，已保留领取页。完成登录后点击“继续任务”。'
          : manual
            ? `${game.reason || '页面状态需要人工确认'}；已保留领取页。处理后点击“继续任务”。`
            : '本轮领取失败，请查看下方结果。';
        await finishRun(run, game.status, note, manual);
        return;
      }
      delete game.resumeStage;
      if (!await saveProgress(run, game.status === 'already_owned'
        ? `已拥有，已跳过：${game.title}` : `已确认入库：${game.title}`)) return;
    }
    const summary = summarizeClaim(run.games);
    await finishRun(run, summary.state, summary.state === 'claimed' ? '本轮游戏已确认领取或已在库中。' : '本轮游戏已全部在库中。');
  } catch (error) {
    if (activeRun !== run || run.cancelled) return;
    if (run.source === 'scheduled' && !run.resuming && run.tabId === null &&
        error?.message !== 'too_many_games' && allConfirmedStillActive(run.previousStatus)) {
      run.games = run.previousStatus.games;
      await finishRun(run, run.previousStatus.state, '当前免费游戏此前已确认在库；本次定时检查网络异常，已保留原结果。');
      return;
    }
    const note = error?.message === 'too_many_games'
      ? '周免列表超过本轮 10 款上限，已停止。请人工检查。'
      : '网络、页面或任务执行出错，已停止本轮。请查看结果。';
    await finishRun(run, 'failed', note);
  }
}

async function startRun(source, resuming = false) {
  let data = await readState();
  if (activeRun || data.status.running) return response(false, '本轮仍在运行，请等待或先点“停止”。');
  // A retained checkpoint must never be allowed to block a new week or be
  // resumed manually after its promotion has ended. Retire only the task
  // record belonging to this browser session; an old-session tab is left
  // untouched for safety.
  if (data.job && allGamesExpired(data.job.games)) {
    await chrome.alarms.clear(`${DEADLINE_PREFIX}${data.job.runId}`);
    await closeRecordedTab(data.job);
    await saveState({ job: null, status: { ...data.status, state: 'stopped', note: '保留任务对应的周免已过期，已清除旧任务。请重新检查本周游戏。', running: false, tabId: null, updatedAt: new Date().toISOString() } });
    if (resuming) return response(false, '保留任务对应的周免已过期，请点击“领取本周游戏”重新检查。');
    data = await readState();
  }
  let resumeGame = null;
  if (resuming) {
    const games = data.job?.games;
    if (data.job?.phase !== 'manual' || !await recordedTabExists(data.job)) return response(false, '没有可继续的领取页，请停止旧任务后重新运行。');
    if (!Array.isArray(games) || !games.length || games.length > MAX_GAMES ||
        games.some(game => !game || typeof game.url !== 'string' || canonicalProductUrl(game.url) !== game.url)) return response(false, '任务记录不完整，请停止后重新运行。');
    resumeGame = games.find(game => !['claimed', 'already_owned'].includes(game.status));
    if (!resumeGame || !['product', 'checkout', 'submitted'].includes(resumeGame.resumeStage)) return response(false, '此任务没有可继续的阶段记录，请停止后重新运行。');
  } else if (data.job) {
    if (data.job.phase === 'manual' && !await recordedTabExists(data.job)) {
      await saveState({ job: null, status: { ...data.status, tabId: null } });
    } else return response(false, '仍有待处理的领取页或中断记录。请点“继续任务”，或点“停止”后重新运行。');
  }
  if (source === 'scheduled' && !data.settings.enabled) return response();
  const now = Date.now();
  const run = { runId: crypto.randomUUID(), source, startedAt: now, deadline: now + RUN_LIMIT_MS,
    tabId: resuming ? data.job.tabId : null, games: resuming ? data.job.games : [],
    previousStatus: data.status, resuming, resumeGame, cancelled: false, timer: null, abort: null };
  activeRun = run;
  try {
    await saveState({
      job: { runId: run.runId, sessionId, phase: 'running', source, startedAt: now, deadline: run.deadline, tabId: run.tabId, games: run.games },
      status: { ...data.status, state: 'running', note: resuming ? '正在继续保留的领取任务。' : '正在读取 Epic 官方周免列表。', games: run.games, running: true, updatedAt: new Date().toISOString(), tabId: run.tabId },
    });
    await chrome.alarms.create(`${DEADLINE_PREFIX}${run.runId}`, { when: run.deadline });
    run.timer = setTimeout(() => {
      void finishRun(run, 'needs_attention', '本轮已达到 5 分钟上限，已停止；已保留领取页供检查。', true).catch(() => {});
    }, RUN_LIMIT_MS);
    // The popup receives the start acknowledgement immediately. Progress and
    // results arrive through chrome.storage.onChanged, including after it closes.
    void executeRun(run).catch(() => {});
    return response();
  } catch (error) {
    run.cancelled = true;
    clearTimeout(run.timer);
    await chrome.alarms.clear(`${DEADLINE_PREFIX}${run.runId}`);
    applyFailurePolicy(data.settings);
    if (resuming) {
      const status = await syncSchedule(data.settings, { ...data.status, state: 'needs_attention', note: '任务未能继续，已保留领取页和进度，请再次点击“继续任务”。', running: false, updatedAt: new Date().toISOString() });
      await saveState({ settings: data.settings, status, job: { ...data.job, phase: 'manual' } });
      activeRun = null;
      throw error;
    }
    const status = await syncSchedule(data.settings, { ...data.status, state: 'failed', note: `任务未能启动，已停止本轮。${scheduleNote(data.settings)}`, running: false, tabId: null, updatedAt: new Date().toISOString() });
    await saveState({ settings: data.settings, status, job: null });
    activeRun = null;
    throw error;
  }
}

async function stopRun() {
  const data = await readState();
  if (activeRun) {
    activeRun.cancelled = true;
    clearTimeout(activeRun.timer);
    activeRun.abort?.abort();
  }
  if (data.job) await chrome.alarms.clear(`${DEADLINE_PREFIX}${data.job.runId}`);
  await closeRecordedTab(data.job);
  const status = await syncSchedule(data.settings, {
    ...data.status, state: 'stopped', note: `已停止本次任务。${scheduleNote(data.settings)}`, running: false,
    tabId: null, updatedAt: new Date().toISOString(),
  });
  await saveState({ settings: data.settings, status, job: null });
  activeRun = null;
  return response();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only our popup/extension pages can start orders, not injected page scripts.
  if (sender.id !== chrome.runtime.id ||
      (sender.tab && !sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`))) return false;
  if (!['getStatus', 'runNow', 'resume', 'setEnabled', 'setKeepScheduleOnFailure', 'setScheduleTimes', 'stop'].includes(message?.type)) return false;
  void ready.then(() => exclusive(async () => {
    if (message.type === 'getStatus') return response();
    if (message.type === 'runNow') return startRun('manual');
    if (message.type === 'resume') return startRun('resume', true);
    if (message.type === 'stop') return stopRun();
    if (message.type === 'setScheduleTimes') {
      const normalized = validateScheduleTimesInput(message.scheduleTimes);
      if (!normalized) return response(false, `请设置 1 到 ${MAX_SCHEDULE_TIMES} 个有效的北京时间（格式 HH:MM）。`);
      const data = await readState();
      const first = parseTimeSlot(normalized[0]);
      data.settings.scheduleTimes = normalized;
      data.settings.hour = first.hour;
      data.settings.minute = first.minute;
      const status = await syncSchedule(data.settings, data.status, true);
      await saveState({ settings: data.settings, status });
      return response();
    }
    if (typeof message.enabled !== 'boolean') return response(false, '启用状态无效。');
    const data = await readState();
    if (message.type === 'setKeepScheduleOnFailure') data.settings.keepScheduleOnFailure = message.enabled;
    else data.settings.enabled = message.enabled;
    const status = await syncSchedule(data.settings, data.status, true);
    await saveState({ settings: data.settings, status });
    return response();
  })).then(sendResponse).catch(() => sendResponse({ ok: false, error: '扩展状态保存失败，请重新打开扩展并检查浏览器。' }));
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  void ready.then(async () => {
    if (alarm.name === DAILY_ALARM) {
      await exclusive(async () => {
        const data = await readState();
        if (!data.settings.enabled) return;
        // Always schedule the next configured Beijing slot, never repeat missed slots.
        const status = await syncSchedule(data.settings, data.status, true);
        await saveState({ status });
        if (activeRun || data.status.running) return;
        if (data.job) {
          // Retain an unresolved checkout and its submission checkpoint. Only
          // a wholly expired promotion may be retired for a new cycle's run.
          // Never touch old-session tab IDs, even when retiring their record.
          const games = data.job.games;
          const expired = allGamesExpired(games);
          if (expired) {
            await chrome.alarms.clear(`${DEADLINE_PREFIX}${data.job.runId}`);
            await saveState({ job: null, status: { ...status, tabId: null } });
          } else {
            const result = await startRun('scheduled', true);
            if (!result.ok) await saveState({ status: { ...status, running: false,
              note: '每日检查已触发，但旧任务无法安全继续。请检查保留页面后继续或停止旧任务；定时仍开启。',
              updatedAt: new Date().toISOString() } });
            return;
          }
        }
        await startRun('scheduled');
      });
    } else if (alarm.name.startsWith(DEADLINE_PREFIX)) {
      const run = activeRun;
      if (run && alarm.name === `${DEADLINE_PREFIX}${run.runId}`) {
        await finishRun(run, 'needs_attention', '本轮已达到 5 分钟上限，已停止；已保留领取页供检查。', true);
      }
    }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  void ready.then(() => exclusive(async () => {
    const data = await readState();
    if (data.job?.sessionId !== sessionId || data.job.tabId !== tabId) return;
    if (activeRun?.runId === data.job.runId) {
      activeRun.cancelled = true;
      clearTimeout(activeRun.timer);
      activeRun.abort?.abort();
      activeRun = null;
      await chrome.alarms.clear(`${DEADLINE_PREFIX}${data.job.runId}`);
      applyFailurePolicy(data.settings);
      data.status = { ...data.status, state: 'interrupted', note: `领取页已关闭，本轮停止。${scheduleNote(data.settings)}`, running: false };
    }
    const status = await syncSchedule(data.settings, { ...data.status, tabId: null, updatedAt: new Date().toISOString() });
    // Losing a submitted checkout must not silently turn tomorrow's check
    // into a fresh order. Keep the checkpoint until resolved or expired.
    const unresolvedSubmission = hasUnconfirmedSubmission(data.job.games);
    await saveState({ settings: data.settings, status,
      job: unresolvedSubmission ? { ...data.job, phase: 'detached', tabId: null } : null });
  })).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => { void ready.catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { void ready.catch(() => {}); });
