'use strict';

// Enchanter: state(data/ui)・保存(persistence)・Googleカレンダー連携・lookup helpers
// データは server.js 経由でローカルファイル(data/enchanter-data.json)に保存する

/* ---------- state ---------- */

// 永続化されるデータ(data/enchanter-data.json と同じ形)
let data = { clients: [], categories: [], projects: [], tasks: [], entries: [], filters: [], todoLayout: null };

/* ----- タイムライン・ガントの表示設定(ブラウザに記憶する) ----- */

const TIMELINE_PREFS_KEY = 'enchanter.timeline';
const TIMELINE_PREF_VALUES = {
  timelineView: ['list', 'calendar'],
  timelineSpan: ['week', 'day'],
  timelineZoom: [1, 0, 2],
  timelineMode: ['timer', 'manual'],
};

const GANTT_PREFS_KEY = 'enchanter.gantt';
const GANTT_PREF_VALUES = {
  ganttView: ['range', 'day'],
  ganttDays: [28, 7, 14, 56],
  ganttShowUnplanned: [false, true],
};

function readStoredPrefs(storageKey) {
  try {
    return JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
  } catch {
    // 読めなくても(プライベートモードなど)既定の表示で動く
    return {};
  }
}

// 記憶した表示設定を読む。未設定・不正な値は各項目の先頭(既定)にする
function loadViewPrefs(storageKey, allowed) {
  const saved = readStoredPrefs(storageKey);
  const prefs = {};
  for (const [key, values] of Object.entries(allowed)) {
    prefs[key] = values.includes(saved[key]) ? saved[key] : values[0];
  }
  return prefs;
}

function saveViewPrefs(storageKey, allowed, extra = {}) {
  const prefs = { ...extra };
  for (const key of Object.keys(allowed)) prefs[key] = ui[key];
  try {
    localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // 記憶できなくても表示の切り替え自体はそのまま動く
  }
}

function loadTimelinePrefs() {
  return loadViewPrefs(TIMELINE_PREFS_KEY, TIMELINE_PREF_VALUES);
}

function saveTimelinePrefs() {
  saveViewPrefs(TIMELINE_PREFS_KEY, TIMELINE_PREF_VALUES);
}

// ガントの表示設定。折りたたんだプロジェクトのまとまり(ganttCollapsed)も一緒に記憶する
function loadGanttPrefs() {
  const saved = readStoredPrefs(GANTT_PREFS_KEY);
  const collapsed = Array.isArray(saved.ganttCollapsed)
    ? saved.ganttCollapsed.filter((key) => typeof key === 'string').slice(0, 200)
    : [];
  return { ...loadViewPrefs(GANTT_PREFS_KEY, GANTT_PREF_VALUES), ganttCollapsed: collapsed };
}

function saveGanttPrefs() {
  saveViewPrefs(GANTT_PREFS_KEY, GANTT_PREF_VALUES, { ganttCollapsed: ui.ganttCollapsed });
}

// 表示状態。永続化しない。タブごとの日付・絞り込みはURLハッシュと相互に反映する
const ui = {
  tab: 'todo',
  timelineDate: todayStr(),
  // タイムラインの表示設定(list | calendar、day | week、拡大段階、timer | manual)。ブラウザに記憶する(loadTimelinePrefs)
  ...loadTimelinePrefs(),
  // カレンダーの空き時間をドラッグ・クリックして作った、保存前の作業記録 { start, end }
  timelineDraft: null,
  // リスト表示で開いている「同じタスクのまとまり」のキー("日付|タスクid")
  timelineExpanded: [],
  ganttStart: toDateStr(startOfWeek(new Date())),
  ganttDate: todayStr(),
  // ガントの表示設定(range | day、期間の日数、予定のないタスクを出すか、折りたたんだまとまり)。ブラウザに記憶する(loadGanttPrefs)
  ...loadGanttPrefs(),
  // ガント1日表示で、空き時間をドラッグ・クリックして作った保存前の予定 { start, end }
  ganttDraft: null,
  // ガント1日表示で、時刻を編集しているタスクのid
  ganttEditing: null,
  reportFrom: toDateStr(startOfWeek(new Date())),
  reportTo: todayStr(),
  todoSearch: '',
  todoFilterClient: '',
  todoFilterProject: '',
  todoFilterImportance: '',
  todoFilterWeight: '',
  todoFilterMonth: '',
  todoFilterTag: '',
  todoFilterCategory: '',
  activeFilterId: null,
  editingTask: null,
  editingEntry: null,
  editingClient: null,
  editingProject: null,
  editingCategory: null,
  googleStatus: { configured: false, connected: false, expired: false },
  inboxNotice: '',
  // PCのスリープなどで計測中に画面の更新が止まっていた期間 { from, to }(js/mutations.jsのnoteTickGap)
  sleepGap: null,
  // Googleカレンダーへの同期に失敗した作業記録 [{ entryId, error, at }](ページを開いている間のみ。成功・再試行で消える)
  googleSyncFailures: [],
  // 画像候補の比較ボード(js/image-compare.js)。開いているタスクのid・拡大表示中の候補のid
  compareTaskId: null,
  compareFocusId: null,
  compareFilter: 'all', // all | good | hide-out
  compareActualSize: false, // 拡大表示で画面に合わせず原寸で見る
  compareUploading: 0,
};

// 進行中のドラッグ操作(ポインターイベントの途中経過)
let kanbanDrag = null;
let ganttDrag = null;
let todoGroupDrag = null;
let timelineDrag = null;
// 直前のガントのドラッグ移動。Ctrl+Zで元に戻すために使う
let lastGanttDragUndo = null;
// 直前のタイムライン(カレンダー)のドラッグ。同じくCtrl+Zで元に戻す
let lastEntryDragUndo = null;
// 削除の取り消し履歴(ページを開いている間のみ、最大20件)
const deletionHistory = [];
// ゴミ箱を1回押して「もう一度押すと削除」の状態になっているタスクのid。一定時間で解除する
let armedDeleteTaskId = null;
let armedDeleteTimer = null;
const ARMED_DELETE_MS = 3000;
// 削除アニメーションの長さ(css/todo.cssの.task-removingと合わせる)
const TASK_REMOVE_ANIMATION_MS = 450;
// 保存失敗の通知を連発しないためのフラグと、保存を直列化する連鎖
let saveWarned = false;
let saveChain = Promise.resolve();
// サーバー上のデータのリビジョン。保存時にIf-Matchで送り、CLIなど他の場所での変更を上書きしない
let dataRevision = null;
// 外部の変更を読み直すたびに増やす。読み直す前に積まれた保存は古いデータなので送らない
let dataGeneration = 0;
// 送信待ちの保存の数。残っている間は外部変更の取り込みを見送り、保存側の409(通知あり)に任せる
let pendingSaves = 0;
// 画面を開いたまま他の場所(CLI)で変更されていないかを確かめる間隔
const EXTERNAL_CHANGE_CHECK_MS = 5000;
// 変更操作で再描画された後に、同じ入力欄へフォーカスを戻すための情報
let pendingFocusState = null;

// 編集中の対象は常に1つだけにする
function clearEditing() {
  ui.editingTask = null;
  ui.editingEntry = null;
  ui.timelineDraft = null;
  ui.ganttDraft = null;
  ui.ganttEditing = null;
  ui.editingClient = null;
  ui.editingProject = null;
  ui.editingCategory = null;
}

/* ---------- persistence ---------- */

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 項目が後から追加される前に保存されたデータにも対応するため、欠けている配列は空にする
function normalizeData(raw) {
  return {
    clients: raw.clients || [],
    categories: raw.categories || [],
    projects: raw.projects || [],
    tasks: raw.tasks || [],
    entries: raw.entries || [],
    filters: raw.filters || [],
    todoLayout: raw.todoLayout || null,
    trash: Array.isArray(raw.trash) ? raw.trash : [],
  };
}

function hasRecords(source) {
  return source.clients.length > 0 || source.projects.length > 0 || source.tasks.length > 0 || source.entries.length > 0;
}

// 作業記録がある未着手タスクは、過去に計測済みなので作業中として扱う。変更があればtrue
function promoteStartedTasks() {
  const startedTaskIds = new Set(data.entries.map((entry) => entry.taskId));
  let changed = false;
  data.tasks.forEach((task) => {
    if (task.status === 'todo' && startedTaskIds.has(task.id) && !isStatusLocked(task)) {
      task.status = 'in_progress';
      changed = true;
    }
  });
  return changed;
}

async function loadFromServer() {
  const response = await fetch('/api/data');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  dataRevision = response.headers.get('X-Data-Revision');
  return normalizeData(await response.json());
}

async function fetchGoogleStatus() {
  const response = await fetch('/api/google/status');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// 保存はサーバーに直列で送る(連打しても順序が入れ替わらないように)
function save() {
  const body = JSON.stringify(data);
  const generation = dataGeneration;
  pendingSaves += 1;
  saveChain = saveChain
    .then(async () => {
      try {
        if (generation !== dataGeneration) return;
        const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'enchanter' };
        if (dataRevision) headers['If-Match'] = dataRevision;
        const response = await fetch('/api/data', { method: 'PUT', headers, body });
        if (response.status === 409) {
          await reloadAfterExternalChange();
          alert('別の場所(CLIなど)でデータが更新されていたため、最新の内容を読み込みました。直前の操作は保存されていないので、もう一度行ってください。');
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        dataRevision = response.headers.get('X-Data-Revision') || dataRevision;
        saveWarned = false;
      } finally {
        pendingSaves -= 1;
      }
    })
    .catch((error) => {
      if (!saveWarned) {
        saveWarned = true;
        alert('データを保存できませんでした。サーバー(server.js)が起動しているか確認してください。');
      }
      console.error('保存に失敗しました', error);
    });
}

// 他の場所(CLIなど)で変更されたデータを読み直して再描画する。取り消し履歴は古いデータを指すので捨てる
async function reloadAfterExternalChange() {
  dataGeneration += 1;
  data = await loadFromServer();
  deletionHistory.length = 0;
  lastGanttDragUndo = null;
  lastEntryDragUndo = null;
  renderAll();
}

// 編集中・ドラッグ中・入力途中に再描画すると内容が消えるので、外部変更の取り込みは次の確認に回す
function isUserBusy() {
  const active = document.activeElement;
  const typing = active && active.matches && (
    active.matches('select') || (active.matches('input, textarea') && active.value !== '')
  );
  return Boolean(
    ui.editingTask || ui.editingEntry || ui.editingClient || ui.editingProject || ui.editingCategory ||
    ui.timelineDraft || ui.ganttDraft || ui.ganttEditing || kanbanDrag || ganttDrag || todoGroupDrag || timelineDrag || typing
  );
}

// 画面を開いたまま他の場所で変更されていたら取り込む。保存と順序が入れ替わらないよう同じ連鎖に積む
function checkExternalChange() {
  if (dataRevision === null || document.hidden) return;
  saveChain = saveChain
    .then(async () => {
      if (isUserBusy()) return;
      const response = await fetch('/api/data/revision');
      if (!response.ok) return;
      const { revision } = await response.json();
      // 確認中に操作されて保存が積まれていたら、黙って読み直すとその操作が消えるので見送る
      if (revision !== dataRevision && pendingSaves === 0) await reloadAfterExternalChange();
    })
    .catch((error) => console.warn('データの更新確認に失敗しました', error));
}

// 秘書(Claude)が imports/ に置いたファイルを取り込む。開いたとき・タブに戻ったときに確認する
let inboxChecking = false;
const inboxBrokenNotified = new Set(); // 通知済みの読めない受信箱ファイル
async function checkInbox() {
  if (inboxChecking) return;
  inboxChecking = true;
  try {
    const response = await fetch('/api/inbox');
    if (!response.ok) return; // 受信箱に対応していない古いサーバーでは何もしない
    const { files = [] } = await response.json();
    if (!files.length) return;
    // 保存や外部変更の取り込みが済んでから足す(読み直しの最中に足すと取り込みごと消える)
    await saveChain;
    if (isUserBusy()) return; // 再描画で入力が消えるので次の機会に回す
    const generation = dataGeneration;
    let addedTasks = 0;
    let addedOther = 0;
    const doneNames = [];
    const broken = [];
    for (const file of files) {
      if (file.error || !file.content) { broken.push(file.name); continue; }
      const plan = planMerge(file.content);
      applyMerge(plan);
      addedTasks += plan.tasks.added.length;
      addedOther += MERGE_KEYS.filter((key) => key !== 'tasks').reduce((sum, key) => sum + plan[key].added.length, 0);
      doneNames.push(file.name);
    }
    // 全件スキップでも保存する(前回の保存失敗でメモリにだけ残った分を、ファイルを移す前に確定させる)
    if (doneNames.length) save();
    await saveChain; // 保存が終わってからファイルを移す(保存前に移すと取り込みが失われるため)
    // 409や読み直しで取り込みが捨てられた場合も世代が変わる。ファイルは残し、次回また取り込む
    if (saveWarned || generation !== dataGeneration) return;
    for (const name of doneNames) {
      await fetch('/api/inbox/done', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'enchanter' },
        body: JSON.stringify({ name }),
      });
    }
    const parts = [];
    if (addedTasks || addedOther) parts.push(`📬 秘書から タスク ${addedTasks} 件${addedOther ? `(ほか ${addedOther} 件)` : ''} を追加しました`);
    // 読めないファイルは移さずに残すので、同じファイルの通知はページを開いている間1回だけにする
    const newlyBroken = broken.filter((name) => !inboxBrokenNotified.has(name));
    newlyBroken.forEach((name) => inboxBrokenNotified.add(name));
    if (newlyBroken.length) parts.push(`読めないファイルがありました(imports/ で直すか消してください): ${newlyBroken.join(', ')}`);
    if (parts.length) {
      ui.inboxNotice = parts.join('。');
      renderAll();
    }
  } catch (error) {
    console.error('受信箱の確認に失敗しました', error);
  } finally {
    inboxChecking = false;
  }
}

// 旧localStorage版のデータが残っていて、かつファイル側が空なら移行を提案する
function migrateFromLocalStorage() {
  try {
    if (localStorage.getItem(MIGRATED_FLAG_KEY)) return;
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw || hasRecords(data)) return;
    const legacy = normalizeData(JSON.parse(raw));
    if (!hasRecords(legacy)) return;
    if (!confirm('旧バージョン(ブラウザ内保存)のデータが見つかりました。ファイル保存に移行しますか?')) return;
    data = legacy;
    save();
    localStorage.setItem(MIGRATED_FLAG_KEY, '1');
  } catch (error) {
    console.error('旧データの移行に失敗しました', error);
  }
}

/* ---------- google calendar ---------- */

// Googleカレンダーに登録するタイトルを組み立てる
// プロジェクトIDがあれば「[ID]プロジェクト名：タスク名」、なければ「プロジェクト名：タスク名」、
// プロジェクト未設定なら「タスク名」のみ
function googleEventTitle(task, project) {
  const taskTitle = task ? task.title : '(不明なタスク)';
  if (!project) return taskTitle;
  const projectName = project.customId ? `[${project.customId}]${project.name}` : project.name;
  return `${projectName}：${taskTitle}`;
}

// 完了した作業記録をGoogleカレンダーに反映する(未連携なら何もしない)。
// 計測や保存はブロックしないが、失敗はui.googleSyncFailuresに残してヘッダーに表示する。完了時に解決するPromiseを返す
async function syncEntryToGoogle(entry) {
  if (!entry || entry.end === null || !ui.googleStatus.connected) return;
  const task = taskById(entry.taskId);
  const project = task ? projectById(task.projectId) : null;
  const statusBefore = ui.googleStatus;
  let error = null;
  try {
    const response = await fetch('/api/calendar/sync-entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'enchanter' },
      body: JSON.stringify({
        entryId: entry.id,
        title: googleEventTitle(task, project),
        project: project ? project.name : null,
        start: entry.start,
        end: entry.end,
      }),
    });
    if (response.status === 409) {
      // サーバー側でトークンが失効・削除された。このままだと以後の同期が黙って止まるので連携し直しを促す
      const body = await response.json().catch(() => ({}));
      ui.googleStatus = { ...ui.googleStatus, connected: false, expired: !!body.expired };
      error = 'Google連携が切れています。管理タブから連携し直してください';
    } else if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      error = `${body.error || '同期に失敗しました'}(HTTP ${response.status})`;
    }
  } catch {
    error = 'サーバーに接続できませんでした';
  }
  if (error) console.warn('Googleカレンダーへの同期に失敗しました', entry.id, error);
  noteGoogleSyncResult(entry.id, error, ui.googleStatus !== statusBefore);
}

// 同期結果を記録し、失敗の一覧か連携状態(409による連携切れ)が変わったときだけヘッダーと管理タブの連携カードを描き直す。
// ヘッダーの「カレンダー連携切れ」も、ページを開いたまま同期結果を受けたこの時点で出る
function noteGoogleSyncResult(entryId, error, statusChanged = false) {
  const before = ui.googleSyncFailures;
  const rest = before.filter((failure) => failure.entryId !== entryId);
  ui.googleSyncFailures = error ? [...rest, { entryId, error, at: Date.now() }] : rest;
  if (statusChanged || before.length || ui.googleSyncFailures.length) {
    renderRunningBox();
    renderGoogleCard();
  }
}

// 同期に失敗した作業記録をまとめて送り直す(削除済み・計測中に戻った記録は一覧から外す)。
// 一覧は先に消さず、各記録の結果でnoteGoogleSyncResultが更新する。未連携なら送れないので一覧はそのまま残す
async function retryGoogleSync() {
  if (!ui.googleStatus.connected) return;
  const entries = ui.googleSyncFailures.map((failure) => entryById(failure.entryId));
  const retryable = entries.filter((entry) => entry && entry.end !== null);
  ui.googleSyncFailures = ui.googleSyncFailures.filter((failure) => retryable.some((entry) => entry.id === failure.entryId));
  await Promise.all(retryable.map(syncEntryToGoogle));
}

// 資料リンクのローカルファイルを、サーバーのOSの既定のアプリで開いてもらう
async function openLocalFile(url) {
  try {
    const response = await fetch('/api/open-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'enchanter' },
      body: JSON.stringify({ url }),
    });
    if (response.ok) return;
    const body = await response.json().catch(() => ({}));
    alert(body.error || 'ファイルを開けませんでした');
  } catch (error) {
    console.error('ローカルファイルを開けませんでした', error);
    alert('ファイルを開けませんでした。サーバー(server.js)が起動しているか確認してください。');
  }
}

// 削除した作業記録のGoogleカレンダー予定を削除する(未連携なら何もしない、失敗しても削除操作はブロックしない)
function removeEntriesFromGoogle(entries) {
  if (entries.length === 0 || !ui.googleStatus.connected) return;
  fetch('/api/calendar/delete-entries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'enchanter' },
    body: JSON.stringify({ entryIds: entries.map((entry) => entry.id) }),
  }).catch((error) => console.warn('Googleカレンダーの予定削除に失敗しました', error));
}

async function connectGoogle() {
  try {
    const response = await fetch('/api/google/auth-url');
    const body = await response.json();
    if (!response.ok) {
      alert(body.error || 'Google連携用のURLを取得できませんでした');
      return;
    }
    location.href = body.url;
  } catch (error) {
    console.error('Google連携の開始に失敗しました', error);
    alert('Google連携を開始できませんでした');
  }
}

async function disconnectGoogle() {
  try {
    await fetch('/api/google/disconnect', { method: 'POST', headers: { 'X-Requested-With': 'enchanter' } });
    ui.googleStatus = await fetchGoogleStatus();
    renderAll();
  } catch (error) {
    console.error('Google連携の解除に失敗しました', error);
  }
}

/* ---------- lookup helpers ---------- */

function clientById(id) {
  return data.clients.find((client) => client.id === id) || null;
}

function categoryById(id) {
  return data.categories.find((category) => category.id === id) || null;
}

function projectById(id) {
  return data.projects.find((project) => project.id === id) || null;
}

function taskById(id) {
  return data.tasks.find((task) => task.id === id) || null;
}

function entryById(id) {
  return data.entries.find((entry) => entry.id === id) || null;
}

function runningEntries() {
  return data.entries.filter((entry) => entry.end === null);
}

function runningEntryForTask(taskId) {
  return data.entries.find((entry) => entry.end === null && entry.taskId === taskId) || null;
}

// style属性へ直接入れるため、エスケープ済みの色を返す
function projectColor(projectId) {
  const project = projectById(projectId);
  return esc(project ? project.color : '#9a95b3');
}

// 「クライアント / プロジェクト」形式の表示名
function projectLabel(projectId) {
  const project = projectById(projectId);
  if (!project) return 'プロジェクトなし';
  const client = clientById(project.clientId);
  return client ? `${client.name} / ${project.name}` : project.name;
}
