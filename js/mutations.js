'use strict';

// Enchanter: dataを変更する関数群とURLハッシュの保存/復元

/* ---------- mutations ---------- */

// 削除したタスクと作業記録をゴミ箱(data.trash)へ移す。ゴミ箱はデータと一緒に保存されるので、
// 開き直しても管理タブから戻せる(30日・50件を超えた分は保存時にサーバーが捨てる)。
// このページで削除したものはdeletionHistoryにidを積み、「直前の削除を取り消す」で戻せるようにする
function rememberDeletion(tasks, entries) {
  if (!tasks.length && !entries.length) return null;
  if (!Array.isArray(data.trash)) data.trash = [];
  const item = structuredClone({ id: uid(), deletedAt: Date.now(), tasks, entries });
  data.trash.unshift(item);
  if (data.trash.length > TRASH_MAX_ITEMS) data.trash.length = TRASH_MAX_ITEMS;
  deletionHistory.push(item.id);
  if (deletionHistory.length > TRASH_MAX_ITEMS) deletionHistory.shift();
  return item;
}

// ゴミ箱の1件を元に戻す。既に存在する項目は重複させない。作業記録のタスクが無ければ戻さない。
// 同じタスクが今も計測中なら、戻す計測中の記録は現在時刻で止める。
// 削除時にGoogleカレンダーの予定も消しているので、戻した記録は再同期する。戻したらtrue
function restoreTrashItem(trashId) {
  const index = (data.trash || []).findIndex((item) => item.id === trashId);
  if (index < 0) return false;
  const [removed] = data.trash.splice(index, 1);
  const deletionIndex = deletionHistory.indexOf(trashId);
  if (deletionIndex >= 0) deletionHistory.splice(deletionIndex, 1);
  data.tasks.push(...removed.tasks.filter((task) => !taskById(task.id)));
  const restored = [];
  for (const entry of removed.entries) {
    if (entryById(entry.id) || !taskById(entry.taskId)) continue;
    if (entry.end === null && runningEntryForTask(entry.taskId)) entry.end = Date.now();
    data.entries.push(entry);
    restored.push(entry);
  }
  save();
  restored.forEach(syncEntryToGoogle);
  return true;
}

// このページで最後に削除したものを戻す(ゴミ箱から既に戻した・消えたものは飛ばす)
function undoDeletion() {
  while (deletionHistory.length) {
    if (restoreTrashItem(deletionHistory[deletionHistory.length - 1])) return true;
    deletionHistory.pop();
  }
  return false;
}

// 複数タスクの並行計測に対応(同じタスクの二重計測のみ防ぐ)。startは計測し忘れ用に過去の時刻を渡せる
// 計測を実際に開始したらtrueを返す(演出の発火判定に使う)
function startTimer(taskId, start = Date.now()) {
  if (runningEntryForTask(taskId)) return false;
  const task = taskById(taskId);
  if (!task) return false;
  if (task.status === 'todo' && !isStatusLocked(task)) task.status = 'in_progress';
  data.entries.push({ id: uid(), taskId, start: Math.min(start, Date.now()), end: null });
  save();
  renderAll();
  return true;
}

// 計測し忘れ用: 直前に終わった作業記録(どのタスクでもよい)。
// 前日以前から遡ると日付をまたぐ長い記録になるため今日終わった分だけを対象にし、無ければnull
function lastEndedEntryToday(now = Date.now()) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  let latest = null;
  for (const entry of data.entries) {
    if (entry.end === null || entry.end > now || entry.end < dayStart.getTime()) continue;
    if (latest === null || entry.end > latest.end) latest = entry;
  }
  return latest;
}

// 直前の計測の終了時刻から計測を始める。対象が無いか完了済みのタスクなら何もせずfalse
function startTimerFromLastEnd(taskId) {
  if (taskById(taskId)?.status === 'done') return false;
  const start = lastEndedEntryToday()?.end ?? null;
  if (start === null || runningEntryForTask(taskId)) return false;
  return startTimer(taskId, start);
}

// 実際に停止した作業記録を返す。停止していなければnull
function stopTimer(entryId) {
  const entry = entryById(entryId);
  if (entry && entry.end === null) {
    entry.end = Date.now();
    save();
    syncEntryToGoogle(entry);
    return entry;
  }
  return null;
}

// 時刻fromより前から計測中の作業記録
function entriesRunningSince(from) {
  return runningEntries().filter((entry) => entry.start < from);
}

// 経過時間の更新の間隔(previous→now)がSLEEP_GAP_MS以上空き、その間も計測していたなら、止まっていた期間を
// ui.sleepGapに記録してtrueを返す。frozenはブラウザがタブを凍結していた(PCは動いていた)ときtrue。
// 尋ねている間にもう一度止まったら、期間の終わりだけ延ばす
function noteTickGap(previous, now, frozen = false) {
  if (frozen || now - previous < SLEEP_GAP_MS) return false;
  if (!entriesRunningSince(previous).length) return false;
  // 前の期間の対象が(CLIで止めたなどで)もう無ければ、前の期間は捨てて新しく記録する
  const keepPrevious = ui.sleepGap && entriesRunningSince(ui.sleepGap.from).length;
  ui.sleepGap = keepPrevious ? { from: ui.sleepGap.from, to: now } : { from: previous, to: now };
  return true;
}

// 止まっていた期間の計測の扱いを決める。'stop'は止まった時刻で終える、'split'は止まっていた間だけ除いて続ける、
// それ以外はそのまま続ける。変更した作業記録の件数を返す。renderAll()は呼び出し側の責務
function resolveSleepGap(mode) {
  const gap = ui.sleepGap;
  ui.sleepGap = null;
  if (!gap || (mode !== 'stop' && mode !== 'split')) return 0;
  const affected = entriesRunningSince(gap.from);
  if (!affected.length) return 0;
  affected.forEach((entry) => { entry.end = gap.from; });
  if (mode === 'split') {
    affected.forEach((entry) => {
      data.entries.push({ id: uid(), taskId: entry.taskId, start: Math.min(gap.to, Date.now()), end: null });
    });
  }
  save();
  affected.forEach(syncEntryToGoogle);
  return affected.length;
}

// 停止した作業記録の一覧を返す
function stopAllTimers() {
  const now = Date.now();
  const stopped = runningEntries();
  stopped.forEach((entry) => { entry.end = now; });
  save();
  stopped.forEach(syncEntryToGoogle);
  return stopped;
}

// 恒常的なタスクの今回分(今日・今週・今月)の済みを切り替える。済みにしたら計測中のタイマーも止める。
// 変更があればtrueを返す。save()/renderAll()は呼び出し側の責務
function setRepeatDone(task, done) {
  if (!task.repeat || isRepeatDoneNow(task) === done) return false;
  task.repeatDoneOn = done ? todayStr() : null;
  if (done) {
    const running = runningEntryForTask(task.id);
    if (running) stopTimer(running.id);
  }
  return true;
}

// ステータスを直接設定し、付随する副作用(完了時刻・計測停止)を適用する。恒常的なタスクは完了→未着手以外は変えない。
// 変更があればtrueを返す。save()/renderAll()は呼び出し側の責務
function setTaskStatus(task, status) {
  if (!TASK_STATUS_ORDER.includes(status) || task.status === status || !canChangeStatus(task, status)) return false;
  task.status = status;
  task.kanbanOrder = null;
  if (status === 'done') {
    task.completedAt = Date.now();
    const running = runningEntryForTask(task.id);
    if (running) stopTimer(running.id);
  } else {
    task.completedAt = null;
  }
  return true;
}

// 恒常的なタスクにしたとき、完了していなければ状態を未着手に戻す(以後は変えられない)。
// サーバー側のsanitizeStatus(store.js)も読み込み時に同じ正規化をする
function resetLockedStatus(task) {
  if (!isStatusLocked(task) || task.status === 'done' || task.status === 'todo') return;
  task.status = 'todo';
  task.completedAt = null;
  task.kanbanOrder = null;
}

// 分類エリアを移動する。columnIndexの列のbeforeKeyの直前(nullなら末尾)に入れ、変わったらtrue
function moveTodoGroup(key, columnIndex, beforeKey) {
  const current = normalizeTodoLayout(data.todoLayout);
  if (!TODO_GROUP_KEYS.includes(key) || !current[columnIndex] || key === beforeKey) return false;
  const next = current.map((column) => column.filter((item) => item !== key));
  const target = next[columnIndex];
  const index = beforeKey ? target.indexOf(beforeKey) : -1;
  target.splice(index === -1 ? target.length : index, 0, key);
  if (JSON.stringify(next) === JSON.stringify(current)) return false;
  data.todoLayout = next;
  return true;
}

// 分類エリアの列数(1か2)を変える。変わったらtrue
function setTodoColumnCount(count) {
  if (count !== 1 && count !== 2) return false;
  if (normalizeTodoLayout(data.todoLayout).length === count) return false;
  data.todoLayout = relayoutTodoColumns(data.todoLayout, count);
  return true;
}

// カンバンで複数タスクの並び順を変える。ドロップ先の前後にあるタスクのIDで位置を決める
function reorderKanbanTask(task, status, beforeId, afterId) {
  if (task.status !== status && !canChangeStatus(task, status)) return false;
  const tasks = data.tasks.filter((item) => item.status === status && item.id !== task.id).sort(compareKanbanTasks);
  let index = beforeId ? tasks.findIndex((item) => item.id === beforeId) : -1;
  if (index < 0 && afterId) index = tasks.findIndex((item) => item.id === afterId) + 1;
  if (index < 0) index = tasks.length;
  setTaskStatus(task, status);
  tasks.splice(index, 0, task);
  tasks.forEach((item, order) => { item.kanbanOrder = order; });
  return true;
}

// 確認ダイアログは出さない。ゴミ箱の2回クリック(armTaskDelete)で確認し、取り消しバナーで戻せる
function deleteTask(id) {
  const entries = data.entries.filter((entry) => entry.taskId === id);
  rememberDeletion(data.tasks.filter((task) => task.id === id), entries);
  data.tasks = data.tasks.filter((task) => task.id !== id);
  data.entries = data.entries.filter((entry) => entry.taskId !== id);
  save();
  removeEntriesFromGoogle(entries);
  renderAll();
}

// ゴミ箱の1回目のクリック。ボタンを目立たせ、一定時間内にもう一度押されたら削除する
function armTaskDelete(id) {
  disarmTaskDelete();
  armedDeleteTaskId = id;
  const button = taskDeleteButton(id);
  if (button) {
    button.classList.add('delete-armed');
    button.setAttribute('aria-label', button.dataset.armedLabel);
    button.title = button.dataset.armedLabel;
  }
  armedDeleteTimer = setTimeout(disarmTaskDelete, ARMED_DELETE_MS);
}

// 確認状態を解除する。再描画せずにボタンの見た目だけ戻す
function disarmTaskDelete() {
  clearTimeout(armedDeleteTimer);
  armedDeleteTimer = null;
  if (!armedDeleteTaskId) return;
  const button = taskDeleteButton(armedDeleteTaskId);
  armedDeleteTaskId = null;
  if (button) {
    button.classList.remove('delete-armed');
    button.setAttribute('aria-label', button.dataset.label);
    button.title = 'タスクを削除';
  }
}

function taskDeleteButton(id) {
  return [...document.querySelectorAll('[data-action="del-task"]')].find((button) => button.dataset.id === id) || null;
}

// ゴミ箱の2回目のクリック。行を消すアニメーションを見せてから削除する
function removeTaskWithAnimation(id, button) {
  disarmTaskDelete();
  const row = button ? button.closest('.task-item') : null;
  if (!row || row.classList.contains('task-removing')) {
    if (!row) deleteTask(id);
    return;
  }
  row.style.setProperty('--row-height', `${row.offsetHeight}px`);
  row.classList.add('task-removing');
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    deleteTask(id);
  };
  row.addEventListener('animationend', (event) => { if (event.target === row) finish(); });
  setTimeout(finish, TASK_REMOVE_ANIMATION_MS + 150); // animationendが来ない場合の保険
}

function addSubtasks(taskId, titles) {
  const task = taskById(taskId);
  if (!task || !titles.length) return;
  if (!task.subtasks) task.subtasks = [];
  for (const title of titles) task.subtasks.push({ id: uid(), title, done: false });
  save();
  renderAll();
}

function deleteSubtask(taskId, subtaskId) {
  const task = taskById(taskId);
  if (!task || !task.subtasks) return;
  task.subtasks = task.subtasks.filter((subtask) => subtask.id !== subtaskId);
  save();
  renderAll();
}

// 削除前の確認。参照元(refs)があれば、削除後は「なし」になる旨を伝えて参照を外す。
// 戻り値は削除を続けてよいかどうか
function confirmDeletionOf(kind, refs, refKey, refNoun, emptyLabel) {
  if (refs.length === 0) return confirm(`この${kind}を削除します。よろしいですか?`);
  if (!confirm(`この${kind}には ${refs.length} 件の${refNoun}があります。${refNoun}は「${emptyLabel}」になります。削除しますか?`)) return false;
  refs.forEach((ref) => { ref[refKey] = null; });
  return true;
}

function deleteClient(id) {
  const projects = data.projects.filter((project) => project.clientId === id);
  if (!confirmDeletionOf('クライアント', projects, 'clientId', 'プロジェクト', 'クライアントなし')) return;
  data.clients = data.clients.filter((client) => client.id !== id);
  save();
  renderAll();
}

function deleteCategory(id) {
  const tasks = data.tasks.filter((task) => task.categoryId === id);
  if (!confirmDeletionOf('カテゴリ', tasks, 'categoryId', 'タスク', 'カテゴリなし')) return;
  data.categories = data.categories.filter((category) => category.id !== id);
  if (ui.todoFilterCategory === id) ui.todoFilterCategory = '';
  save();
  renderAll();
}

function deleteProject(id) {
  const tasks = data.tasks.filter((task) => task.projectId === id);
  if (!confirmDeletionOf('プロジェクト', tasks, 'projectId', 'タスク', 'プロジェクトなし')) return;
  data.projects = data.projects.filter((project) => project.id !== id);
  save();
  renderAll();
}

// ガントのドラッグ移動の前後で、予定の値を元に戻せるように控える
function snapshotPlan(task) {
  return {
    taskId: task.id,
    plannedStart: task.plannedStart,
    plannedEnd: task.plannedEnd,
    plannedStartTime: task.plannedStartTime,
    plannedEndTime: task.plannedEndTime,
  };
}

// ガントで予定を変える。直前の1回はCtrl+Zで戻せるよう、変更前の値を控える(保存と再描画は呼び出し側)
function changeTaskPlan(task, changes) {
  lastGanttDragUndo = snapshotPlan(task);
  lastEntryDragUndo = null;
  Object.assign(task, changes);
}

function undoLastGanttDrag() {
  if (!lastGanttDragUndo) return false;
  const task = taskById(lastGanttDragUndo.taskId);
  if (!task) {
    lastGanttDragUndo = null;
    return false;
  }
  task.plannedStart = lastGanttDragUndo.plannedStart;
  task.plannedEnd = lastGanttDragUndo.plannedEnd;
  task.plannedStartTime = lastGanttDragUndo.plannedStartTime;
  task.plannedEndTime = lastGanttDragUndo.plannedEndTime;
  lastGanttDragUndo = null;
  save();
  renderAll();
  return true;
}

/* ----- タイムライン(作業記録の追加・時刻変更) ----- */

// タイムラインの入力欄に一覧にない名前が入力されたときに作るタスク(プロジェクトなし・未着手)
function createQuickTask(title) {
  const task = {
    id: uid(),
    title,
    projectId: null,
    categoryId: null,
    status: 'todo',
    createdAt: Date.now(),
    completedAt: null,
    repeat: null,
    estimateMinutes: null,
    importance: 0,
    weight: 0,
    note: null,
    tags: [],
    links: [],
    subtasks: [],
    plannedStart: null,
    plannedEnd: null,
    plannedStartTime: null,
    plannedEndTime: null,
  };
  data.tasks.push(task);
  return task;
}

// カレンダーのドラッグで作業記録の時刻を変える(直前の1回はCtrl+Zで戻せる)。変わらなければfalse
function setEntryTimes(entry, start, end) {
  if (entry.start === start && entry.end === end) return false;
  lastEntryDragUndo = { entryId: entry.id, start: entry.start, end: entry.end };
  lastGanttDragUndo = null;
  entry.start = start;
  entry.end = end;
  save();
  if (end !== null) syncEntryToGoogle(entry);
  return true;
}

function undoLastEntryDrag() {
  if (!lastEntryDragUndo) return false;
  const undo = lastEntryDragUndo;
  lastEntryDragUndo = null;
  const entry = entryById(undo.entryId);
  // 計測中だった記録が止められた後などは、状態が食い違うので戻さない
  if (!entry || (entry.end === null) !== (undo.end === null)) return false;
  entry.start = undo.start;
  entry.end = undo.end;
  save();
  if (entry.end !== null) syncEntryToGoogle(entry);
  renderAll();
  return true;
}

/* ----- URLハッシュ(タブ状態の保存/復元) ----- */

const HASH_TABS = ['todo', 'kanban', 'timeline', 'gantt', 'report', 'manage'];
const HASH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HASH_MONTH_RE = /^\d{4}-\d{2}$/;

// 現在のuiから「#タブ?パラメータ」形式のハッシュを作る(タブごとに意味のある値のみ)
function buildHash() {
  const params = new URLSearchParams();
  if (ui.tab === 'todo' || ui.tab === 'kanban') {
    if (ui.todoSearch) params.set('q', ui.todoSearch);
    if (ui.todoFilterClient) params.set('client', ui.todoFilterClient);
    if (ui.todoFilterProject) params.set('project', ui.todoFilterProject);
    if (ui.todoFilterImportance !== '') params.set('importance', ui.todoFilterImportance);
    if (ui.todoFilterWeight !== '') params.set('weight', ui.todoFilterWeight);
    if (ui.todoFilterMonth) params.set('month', ui.todoFilterMonth);
    if (ui.todoFilterTag) params.set('tag', ui.todoFilterTag);
    if (ui.todoFilterCategory) params.set('category', ui.todoFilterCategory);
    if (ui.activeFilterId) params.set('filter', ui.activeFilterId);
  } else if (ui.tab === 'timeline') {
    params.set('date', ui.timelineDate);
  } else if (ui.tab === 'gantt') {
    params.set('view', ui.ganttView);
    params.set('date', ui.ganttDate);
    params.set('start', ui.ganttStart);
    params.set('days', ui.ganttDays);
  } else if (ui.tab === 'report') {
    params.set('from', ui.reportFrom);
    params.set('to', ui.reportTo);
  }
  // 画像候補の比較ボードはどのタブの上でも開くので、再読み込みしても開き直せるよう残す
  if (ui.compareTaskId) params.set('compare', ui.compareTaskId);
  const query = params.toString();
  return `#${ui.tab}${query ? `?${query}` : ''}`;
}

// Todo/カンバンのハッシュパラメータを、存在確認したうえでuiへ反映する
function applyTodoHash(params) {
  ui.todoSearch = params.get('q') || '';
  const clientId = params.get('client') || '';
  const projectId = params.get('project') || '';
  const importance = params.get('importance');
  const weight = params.get('weight');
  const month = params.get('month') || '';
  const tag = params.get('tag') || '';
  const categoryId = params.get('category') || '';
  const filterId = params.get('filter');
  ui.todoFilterClient = clientById(clientId) ? clientId : '';
  ui.todoFilterProject = projectById(projectId) ? projectId : '';
  ui.todoFilterImportance = ['0', '1', '2', '3'].includes(importance) ? importance : '';
  ui.todoFilterWeight = ['0', '1', '2', '3'].includes(weight) ? weight : '';
  ui.todoFilterMonth = HASH_MONTH_RE.test(month) ? month : '';
  ui.todoFilterTag = data.tasks.some((task) => (task.tags || []).includes(tag)) ? tag : '';
  ui.todoFilterCategory = categoryById(categoryId) ? categoryId : '';
  ui.activeFilterId = filterId && data.filters.some((filter) => filter.id === filterId) ? filterId : null;
  reconcileTodoProjectFilter();
}

// location.hashを検証しつつuiへ反映する(不正な値は無視して現状維持)
function applyHash() {
  const hash = decodeURIComponent(location.hash.replace(/^#/, ''));
  if (!hash) return;
  const [tab, query] = hash.split('?');
  if (!HASH_TABS.includes(tab)) return;
  ui.tab = tab;
  const params = new URLSearchParams(query || '');
  const date = params.get('date');
  const compareId = params.get('compare');
  if (compareId && taskById(compareId)) {
    if (ui.compareTaskId !== compareId) openCompare(compareId);
  } else {
    ui.compareTaskId = null;
    ui.compareFocusId = null;
  }
  if (tab === 'todo' || tab === 'kanban') {
    applyTodoHash(params);
  } else if (tab === 'timeline' && HASH_DATE_RE.test(date || '')) {
    ui.timelineDate = date;
  } else if (tab === 'gantt') {
    if (HASH_DATE_RE.test(date || '')) ui.ganttDate = date;
    if (HASH_DATE_RE.test(params.get('start') || '')) ui.ganttStart = params.get('start');
    if (GANTT_PREF_VALUES.ganttDays.includes(Number(params.get('days')))) ui.ganttDays = Number(params.get('days'));
    if (GANTT_PREF_VALUES.ganttView.includes(params.get('view'))) ui.ganttView = params.get('view');
  } else if (tab === 'report') {
    if (HASH_DATE_RE.test(params.get('from') || '')) ui.reportFrom = params.get('from');
    if (HASH_DATE_RE.test(params.get('to') || '')) ui.reportTo = params.get('to');
    if (ui.reportFrom > ui.reportTo) ui.reportTo = ui.reportFrom;
  }
}
