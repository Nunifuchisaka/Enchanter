'use strict';

// Enchanter: ドメインヘルパー(絞り込み・並び順・繰り返しなど)

/* ---------- domain helpers ---------- */

// フォームの段階値(重要度・重さ)入力を0〜3の整数へ正規化
function parseLevel(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 && num <= 3 ? num : 0;
}

// フォームの見積(分)入力を正の整数またはnullに正規化
function parseEstimate(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

// 複数行のテキスト(箇条書き・Markdownのチェックリストなど)を1行1件のサブタスクにする
function parseChecklistLines(text) {
  return String(text).split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+・•]\s*)?(?:\[[ xX]\]\s*)?(?:\d+[.)．]\s*)?/, '').trim())
    .filter(Boolean);
}

// フォームのタグ入力(カンマ/読点区切り)を、トリム済み・空要素なし・重複なしの配列へ正規化
function parseTags(value) {
  const seen = new Set();
  const tags = [];
  for (const raw of String(value || '').split(/[,、]/)) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

// 資料リンクの入力(1行に1件。「タイトル URL」またはURLだけ)を[{ url, title }]へ正規化する。
// http/https以外(javascript:など)はhref属性に入れると危険なので捨てる。同じURLは1件にまとめる
function parseLinks(value) {
  const seen = new Set();
  const links = [];
  for (const line of String(value || '').split(/\r?\n/)) {
    // 1行に複数のURLがあれば別々のリンクにし、URL以外の文字列を最初のリンクのタイトルにする
    const urls = line.match(/https?:\/\/\S+/gi);
    if (!urls) continue;
    const title = line.replace(/https?:\/\/\S+/gi, ' ')
      .replace(/^[\s|:：-]+|[\s|:：-]+$/g, '').replace(/\s+/g, ' ');
    urls.forEach((raw, index) => {
      const url = safeLinkUrl(raw);
      if (!url || seen.has(url)) return;
      seen.add(url);
      links.push({ url, title: index === 0 && title ? title : null });
    });
  }
  return links;
}

// http/httpsのURLだけを正規化して返す。それ以外はnull(store.jsのsanitizeLinksと同じ規則)
function safeLinkUrl(value) {
  try {
    const url = new URL(String(value).trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

// 編集フォームに戻すときの文字列(parseLinksの逆)
function linksToText(links) {
  return (links || []).map((link) => (link.title ? `${link.title} ${link.url}` : link.url)).join('\n');
}

// リンクの表示名。タイトルが無ければホスト名
function linkLabel(link) {
  if (link.title) return link.title;
  try {
    return new URL(link.url).host;
  } catch {
    return link.url;
  }
}

// 全タスクで使われているタグの一覧(五十音順)。タグはタスク側にのみ持ち、マスタは持たない
function allTags() {
  const tags = new Set();
  for (const task of data.tasks) {
    for (const tag of task.tags || []) tags.add(tag);
  }
  return [...tags].sort((a, b) => a.localeCompare(b, 'ja'));
}

// フォームの予定入力を正規化してタスクの予定フィールドを返す。
// 片方だけなら同日扱いにし、終了が開始より前なら入れ替える
function planFromForm(formData) {
  let start = { date: formData.get('plannedStart') || null, time: formData.get('plannedStartTime') || null };
  let end = { date: formData.get('plannedEnd') || null, time: formData.get('plannedEndTime') || null };
  if (!start.date && end.date) start = { ...end };
  if (start.date && !end.date) end = { ...start };
  const reversed = start.date && end.date && (
    end.date < start.date ||
    (end.date === start.date && start.time && end.time && end.time < start.time)
  );
  if (reversed) [start, end] = [end, start];
  return { plannedStart: start.date, plannedEnd: end.date, plannedStartTime: start.time, plannedEndTime: end.time };
}

// 予定日時のラベル("7/5" / "7/5 14:00" / "7/5〜7/6" / "7/5 14:00〜15:00")
function planLabel(task) {
  const startDate = fmtShortDate(task.plannedStart);
  const endDate = fmtShortDate(task.plannedEnd);
  const startTime = task.plannedStartTime ? ` ${task.plannedStartTime}` : '';
  const endTime = task.plannedEndTime ? ` ${task.plannedEndTime}` : '';
  if (task.plannedStart === task.plannedEnd) {
    return task.plannedStartTime && task.plannedEndTime
      ? `${startDate}${startTime}〜${task.plannedEndTime}`
      : `${startDate}${startTime}`;
  }
  return `${startDate}${startTime}〜${endDate}${endTime}`;
}

// 指定日において、タスクの開始/終了のうちその日にあたる側に時刻指定があるか
function hasTimeOnDay(task, day) {
  return (task.plannedStart === day && !!task.plannedStartTime) || (task.plannedEnd === day && !!task.plannedEndTime);
}

// 予定の期限を過ぎた未完了タスク(todayは比較用の "YYYY-MM-DD")
function isOverdue(task, today) {
  return task.status === 'todo' && task.plannedEnd < today;
}

function isDueToday(task) {
  return task.status === 'todo' && task.plannedEnd === todayStr();
}

// 重要度が高い順。同じ重要度なら予定日が近い順(予定なしは後ろ)、同条件なら新しい順
function compareActiveTasks(a, b) {
  const levelA = parseLevel(a.importance);
  const levelB = parseLevel(b.importance);
  if (levelA !== levelB) return levelB - levelA;
  const planA = a.plannedStart || '9999-99-99';
  const planB = b.plannedStart || '9999-99-99';
  if (planA !== planB) return planA < planB ? -1 : 1;
  return b.createdAt - a.createdAt;
}

// ui.todoFilter* のうち、クライアントとプロジェクトの組み合わせが矛盾する場合を整える
function reconcileTodoProjectFilter() {
  const project = projectById(ui.todoFilterProject);
  if (project && ui.todoFilterClient && project.clientId !== ui.todoFilterClient) {
    ui.todoFilterProject = '';
  } else if (project && !ui.todoFilterClient) {
    ui.todoFilterClient = project.clientId || '';
  }
}

// 一覧の絞り込み(検索語・クライアント・プロジェクト・重要度・重さ・年月・タグ・カテゴリ)。Todo/カンバン両タブで共有
function applyTodoFilters(tasks) {
  let result = tasks;
  const words = ui.todoSearch.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length) {
    result = result.filter((task) => {
      const text = [task.title, task.note, ...(task.tags || []), ...(task.links || []).map((link) => `${link.title || ''} ${link.url}`)].join(' ').normalize('NFKC').toLocaleLowerCase();
      return words.every((word) => text.includes(word));
    });
  }
  if (ui.todoFilterClient) {
    result = result.filter((task) => {
      const project = projectById(task.projectId);
      return project && project.clientId === ui.todoFilterClient;
    });
  }
  if (ui.todoFilterProject) {
    result = result.filter((task) => task.projectId === ui.todoFilterProject);
  }
  if (ui.todoFilterImportance !== '') {
    const importance = Number(ui.todoFilterImportance);
    result = result.filter((task) => parseLevel(task.importance) === importance);
  }
  if (ui.todoFilterWeight !== '') {
    const weight = Number(ui.todoFilterWeight);
    result = result.filter((task) => parseLevel(task.weight) === weight);
  }
  if (ui.todoFilterMonth) {
    const monthStart = `${ui.todoFilterMonth}-01`;
    const monthEnd = endOfMonthStr(ui.todoFilterMonth);
    result = result.filter((task) => task.plannedStart && task.plannedEnd && task.plannedStart <= monthEnd && task.plannedEnd >= monthStart);
  }
  if (ui.todoFilterTag) {
    result = result.filter((task) => (task.tags || []).includes(ui.todoFilterTag));
  }
  if (ui.todoFilterCategory) {
    result = result.filter((task) => task.categoryId === ui.todoFilterCategory);
  }
  return result;
}

// 状態切替ボタンの次の状態(最後の状態の次は最初へ戻る)
function nextTaskStatus(status) {
  const index = TASK_STATUS_ORDER.indexOf(status);
  return TASK_STATUS_ORDER[(index + 1) % TASK_STATUS_ORDER.length];
}

// 恒常的なタスク(繰り返し)には完了の概念がないため、状態(進行度)を変えられない
function isStatusLocked(task) {
  return Boolean(task.repeat);
}

// 恒常的なタスクのうち、以前の仕様で完了にした過去分(未着手へ戻すことだけできる)
function canRevertToTodo(task) {
  return isStatusLocked(task) && task.status === 'done';
}

// 状態をstatusへ変えられるか。恒常的なタスクは、以前の仕様で完了にした過去分を未着手へ戻すことだけ許す
function canChangeStatus(task, status) {
  return !isStatusLocked(task) || (canRevertToTodo(task) && status === 'todo');
}

// 恒常的なタスクの「今回分」の期間の開始日(毎日=今日、毎週=今週の月曜、毎月=今月1日)
function repeatPeriodStart(repeat, today = todayStr()) {
  if (repeat === 'weekly') return toDateStr(startOfWeek(fromDateStr(today)));
  if (repeat === 'monthly') return `${today.slice(0, 8)}01`;
  return today;
}

// 恒常的なタスクの今回分(今日・今週・今月)が済んでいるか。済みの印(repeatDoneOn)は周期が変わると自然に外れる
function isRepeatDoneNow(task, today = todayStr()) {
  return Boolean(task.repeat && task.repeatDoneOn &&
    task.repeatDoneOn >= repeatPeriodStart(task.repeat, today) && task.repeatDoneOn <= today);
}

// Todoの分類エリアの配置を整える。列数は保存された配置の列数(1〜TODO_MAX_COLUMNS、それ以外は2列)。
// 未知・重複のキーは捨て、欠けたキーは既定の列(1列なら唯一の列)の末尾に足す
function normalizeTodoLayout(layout) {
  const count = Array.isArray(layout) && layout.length >= 1 && layout.length <= TODO_MAX_COLUMNS
    ? layout.length : DEFAULT_TODO_LAYOUT.length;
  const columns = Array.from({ length: count }, () => []);
  const seen = new Set();
  if (Array.isArray(layout)) {
    layout.slice(0, count).forEach((column, index) => {
      if (!Array.isArray(column)) return;
      column.forEach((key) => {
        if (TODO_GROUP_KEYS.includes(key) && !seen.has(key)) {
          seen.add(key);
          columns[index].push(key);
        }
      });
    });
  }
  DEFAULT_TODO_LAYOUT.forEach((column, index) => {
    column.forEach((key) => {
      if (!seen.has(key)) columns[Math.min(index, count - 1)].push(key);
    });
  });
  return columns;
}

// 列数を変える。1列にするときは左の列の下に右の列を続け、2列にするときは上から半分(端数は左)を左の列にする
function relayoutTodoColumns(layout, count) {
  const keys = normalizeTodoLayout(layout).flat();
  if (count === 1) return [keys];
  const half = Math.ceil(keys.length / 2);
  return [keys.slice(0, half), keys.slice(half)];
}

function isDefaultTodoLayout(layout) {
  return JSON.stringify(normalizeTodoLayout(layout)) === JSON.stringify(DEFAULT_TODO_LAYOUT);
}
