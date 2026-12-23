'use strict';

// Enchanter: タイムラインタブの描画(計測バー・日ごとのリスト・カレンダー)

/* ----- 時間軸の共通部品(ガントの1日表示と共用) ----- */

const TIMELINE_LANE_WIDTH = 136;
const TIMELINE_LANE_PAD = 4;

// 時間が重なる項目を横方向のレーンへ振り分ける。各項目にlaneを設定し、必要なレーン数を返す
function assignLanes(items) {
  const lanes = [];
  const sorted = [...items].sort((a, b) => a.start - b.start);
  for (const item of sorted) {
    let placed = false;
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i][lanes[i].length - 1].clipEnd <= item.clipStart) {
        lanes[i].push(item);
        item.lane = i;
        placed = true;
        break;
      }
    }
    if (!placed) {
      item.lane = lanes.length;
      lanes.push([item]);
    }
  }
  return lanes.length;
}

function laneLeftPx(lane) {
  return TIMELINE_LANE_PAD + lane * TIMELINE_LANE_WIDTH;
}

// 時間軸上のブロックの位置と高さ(日の範囲に対する%)。極端に短い項目も見えるよう高さに下限を設ける
function timelineBlockPosition(item, dayStart) {
  const top = ((item.clipStart - dayStart) / MS_PER_DAY) * 100;
  const height = ((item.clipEnd - item.clipStart) / MS_PER_DAY) * 100;
  return `top:${top}%;height:${Math.max(height, 0.4)}%;left:${laneLeftPx(item.lane)}px`;
}

// 指定日の予定一覧。untimedOnlyなら時刻指定のないタスクだけを出す
function renderPlannedForDay(day, { untimedOnly = false, label = '📅 この日の予定:' } = {}) {
  let tasks = data.tasks.filter((task) => task.plannedStart && task.plannedStart <= day && day <= task.plannedEnd);
  if (untimedOnly) tasks = tasks.filter((task) => !hasTimeOnDay(task, day));
  tasks = tasks.sort((a, b) =>
    TASK_STATUS_ORDER.indexOf(a.status) - TASK_STATUS_ORDER.indexOf(b.status) || b.createdAt - a.createdAt);
  if (!tasks.length) return '';
  const items = tasks.map((task) => `
    <span class="plan-task ${statusRowClass(task)}">
      <span class="chip-dot" style="background:${projectColor(task.projectId)}"></span>
      ${TASK_STATUS_ICONS[task.status] ? `${TASK_STATUS_ICONS[task.status]} ` : ''}${esc(task.title)}
    </span>`).join('');
  return `<div class="plan-day-row"><span class="plan-day-label">${label}</span>${items}</div>`;
}

// 指定した間隔(時間)おきの時刻ラベル(ガント1日表示用)
function hourLabels(stepHours = 2) {
  const count = 24 / stepHours;
  return Array.from({ length: count }, (_, i) => `<div class="tl-hour">${i * stepHours}時</div>`).join('');
}

// 指定日に重なる作業記録を、日の範囲に切り詰めた項目にする(計測中は現在時刻まで)
function timelineItemsForDay(dayStart, now) {
  const dayEnd = dayStart + MS_PER_DAY;
  const items = [];
  for (const entry of data.entries) {
    const effEnd = entryEnd(entry, now);
    if (entry.start >= dayEnd || effEnd <= dayStart) continue;
    items.push({ ...entry, effEnd, clipStart: Math.max(entry.start, dayStart), clipEnd: Math.min(effEnd, dayEnd) });
  }
  return items;
}

/* ----- 表示期間と集計 ----- */

// カレンダーの1時間あたりの高さ(px)。ui.timelineZoomの段階に対応する
const TIMELINE_HOUR_HEIGHTS = [34, 52, 84];
// カレンダーで、これより短い記録も最低この高さ(px)で描く(css/timeline.cssの.tlc-blockのmin-heightと合わせる)
const TIMELINE_MIN_BLOCK_PX = 18;
// プロジェクト別内訳の凡例に出す件数(これを超えた分は「ほかN件」にまとめる)
const TIMELINE_BREAKDOWN_MAX = 8;
// 入力欄の候補に、完了済みのタスクを出す期間(最後の記録からの日数)
const TIMELINE_DONE_CHOICE_DAYS = 30;

// 表示する日付の並び。リストと週カレンダーは月曜始まりの1週間、1日表示はその日だけ
function timelineDays() {
  if (ui.timelineView === 'calendar' && ui.timelineSpan === 'day') return [ui.timelineDate];
  const weekStart = toDateStr(startOfWeek(fromDateStr(ui.timelineDate)));
  return Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
}

// "今日" / "昨日" などの呼び名(無ければ空)
function relativeDayName(day, today = todayStr()) {
  if (day === today) return '今日';
  if (day === addDays(today, -1)) return '昨日';
  if (day === addDays(today, 1)) return '明日';
  return '';
}

// "12月23日(水)"(今年でなければ年を付ける)
function fmtDayJa(day) {
  const date = fromDateStr(day);
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日(${WEEKDAY_LABELS[date.getDay()]})`;
}

// 表示期間の見出し。{ name: "今週"など(無ければ空), dates: "12/21(月) 〜 12/27(日)" }
function timelineRangeLabel(days) {
  if (days.length === 1) return { name: relativeDayName(days[0]), dates: fmtDayJa(days[0]) };
  const thisWeek = toDateStr(startOfWeek(new Date()));
  const names = { [thisWeek]: '今週', [addDays(thisWeek, -7)]: '先週', [addDays(thisWeek, 7)]: '来週' };
  const last = days[days.length - 1];
  const withWeekday = (day) => `${fmtShortDate(day)}(${WEEKDAY_LABELS[fromDateStr(day).getDay()]})`;
  return { name: names[days[0]] || '', dates: `${withWeekday(days[0])} 〜 ${withWeekday(last)}` };
}

// 期間[rangeStart, rangeEnd)の作業時間の合計。liveCountは今も増え続けている(計測中の)記録の数
function timelineTotal(rangeStart, rangeEnd, now) {
  let total = 0;
  let liveCount = 0;
  for (const entry of data.entries) {
    const ms = overlapMs(entry, rangeStart, rangeEnd, now);
    if (ms <= 0) continue;
    total += ms;
    if (entry.end === null && now < rangeEnd) liveCount += 1;
  }
  return { total, liveCount };
}

// 合計時間("1:23:45")。計測中の分があれば、main.jsの毎秒更新が進められる属性を付ける
// (liveCount件が同時に進むので、表示 = (現在 - since) × liveCount になるsinceを渡す)
function liveClockHtml({ total, liveCount }, now, className = '') {
  const live = liveCount
    ? ` data-live-since="${Math.round(now - total / liveCount)}"${liveCount > 1 ? ` data-live-scale="${liveCount}"` : ''}`
    : '';
  return `<span class="tt-clock${className ? ` ${className}` : ''}"${live}>${fmtClock(total)}</span>`;
}

// 項目(日の範囲に切り詰めた作業記録)の合計を、liveClockHtmlに渡せる形にする
function itemsTotal(items, dayEnd, now) {
  return {
    total: items.reduce((sum, item) => sum + (item.clipEnd - item.clipStart), 0),
    liveCount: items.filter((item) => item.end === null && now < dayEnd).length,
  };
}

/* ----- タスクの入力欄(候補つき) ----- */

// 入力欄の候補に出すタスクの表示名(タスクid → "タイトル — プロジェクト")。同じ表示名には番号を付けて区別する
function taskPickLabels() {
  const labels = new Map();
  const used = new Map();
  for (const task of data.tasks) {
    const project = projectById(task.projectId);
    const base = `${String(task.title).trim()}${project ? ` — ${project.name}` : ''}${task.status === 'done' ? '（完了）' : ''}`;
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    labels.set(task.id, count === 1 ? base : `${base} (${count})`);
  }
  return labels;
}

// 入力された文字列からタスクを探す。候補の表示名か、未完了のタスク名(1件だけのとき)に一致すれば返す
function findTaskByPick(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  for (const [id, label] of taskPickLabels()) {
    if (label === value) return taskById(id);
  }
  const sameTitle = data.tasks.filter((task) => String(task.title).trim() === value && task.status !== 'done');
  return sameTitle.length === 1 ? sameTitle[0] : null;
}

// 候補の一覧(<datalist>)。最近記録したタスクを先に出し、完了済みは最近記録したものだけを後ろに出す
function taskPickListHtml(labels, now) {
  const lastTracked = new Map();
  for (const entry of data.entries) {
    if (entry.start > (lastTracked.get(entry.taskId) || 0)) lastTracked.set(entry.taskId, entry.start);
  }
  const recentLimit = now - TIMELINE_DONE_CHOICE_DAYS * MS_PER_DAY;
  const tracked = (task) => lastTracked.get(task.id) || 0;
  const options = data.tasks
    .filter((task) => task.status !== 'done' || tracked(task) >= recentLimit)
    .sort((a, b) =>
      (a.status === 'done') - (b.status === 'done') || tracked(b) - tracked(a) || b.createdAt - a.createdAt)
    .map((task) => `<option value="${esc(labels.get(task.id))}"></option>`)
    .join('');
  return `<datalist id="tt-task-list">${options}</datalist>`;
}

function taskPickInput(value, { placeholder = 'タスク名', required = true } = {}) {
  return `<input class="tt-what" type="text" name="task" list="tt-task-list" autocomplete="off" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="タスク"${required ? ' required' : ''}>`;
}

/* ----- 計測バー ----- */

// 画面上部の入力欄。タイマーで計測を始めるか、時刻を入力して記録を追加するかを右端で切り替える
function timerBarHtml() {
  const manual = ui.timelineMode === 'manual';
  const modeButton = (mode, icon, label) => `
        <button type="button" class="tt-mode-btn${ui.timelineMode === mode ? ' active' : ''}" data-action="tl-mode" data-mode="${mode}"
          aria-pressed="${ui.timelineMode === mode}" title="${label}" aria-label="${label}">${icon}</button>`;
  const manualFields = manual ? `
        <input type="date" name="date" value="${esc(ui.timelineDate)}" aria-label="日付" required>
        <span class="tt-time-range">
          <input type="time" name="start" step="60" aria-label="開始時刻" required>
          <span aria-hidden="true">–</span>
          <input type="time" name="end" step="60" aria-label="終了時刻" required>
        </span>` : '';
  const hint = manual
    ? '時刻を入力して記録を追加します。終了が開始より前のときは翌日までの記録になります。'
    : 'タスク名の一部を入力すると候補が出ます。一覧にない名前は、新しいタスクとして登録して計測を始めます。';
  return `
    <div class="card tt-bar">
      <form class="tt-bar-form${manual ? ' tt-bar-manual' : ''}" data-action-submit="${manual ? 'add-entry' : 'tl-start'}">
        ${taskPickInput('', { placeholder: manual ? '何の作業を記録しますか?' : 'いま何に取り組みますか?' })}
        ${manualFields}
        <button class="tt-go${manual ? ' tt-go-add' : ''}" type="submit"
          title="${manual ? '記録を追加' : '計測を始める'}" aria-label="${manual ? '記録を追加' : '計測を始める'}">${manual ? '＋' : '▶'}</button>
        <div class="tt-mode" role="group" aria-label="入力方法">
          ${modeButton('timer', '⏱', 'タイマーで計測する')}
          ${modeButton('manual', '✎', '時刻を入力して記録を追加する')}
        </div>
      </form>
      <p class="tt-hint">${hint}</p>
    </div>`;
}

/* ----- ツールバー(期間の移動・合計・表示の切り替え) ----- */

function segmentButton(action, key, value, label, title = '') {
  const active = ui[key] === value;
  return `<button type="button" class="tt-seg-btn${active ? ' active' : ''}" data-action="${action}" data-value="${value}" aria-pressed="${active}"${title ? ` title="${title}"` : ''}>${label}</button>`;
}

function timelineToolbarHtml(days, now) {
  const single = days.length === 1;
  const unit = single ? '日' : '週';
  const range = timelineRangeLabel(days);
  const today = todayStr();
  const todayStart = fromDateStr(today).getTime();
  const rangeStart = fromDateStr(days[0]).getTime();
  const rangeEnd = fromDateStr(days[days.length - 1]).getTime() + MS_PER_DAY;
  // 1日表示で今日を見ているときは、同じ数字を2つ並べない
  const showToday = !(single && days[0] === today);
  const calendarTools = ui.timelineView === 'calendar' ? `
        <div class="tt-seg" role="group" aria-label="表示する期間">
          ${segmentButton('tl-span', 'timelineSpan', 'day', '日')}
          ${segmentButton('tl-span', 'timelineSpan', 'week', '週')}
        </div>
        <div class="tt-seg" role="group" aria-label="拡大・縮小">
          <button type="button" class="tt-seg-btn" data-action="tl-zoom" data-delta="-1" title="縮小" aria-label="縮小"${ui.timelineZoom <= 0 ? ' disabled' : ''}>−</button>
          <button type="button" class="tt-seg-btn" data-action="tl-zoom" data-delta="1" title="拡大" aria-label="拡大"${ui.timelineZoom >= TIMELINE_HOUR_HEIGHTS.length - 1 ? ' disabled' : ''}>＋</button>
        </div>` : '';
  return `
      <div class="tt-toolbar">
        <div class="tt-nav">
          <button class="btn-icon" data-action="tl-shift" data-days="${-days.length}" title="前の${unit}" aria-label="前の${unit}">◀</button>
          <button class="btn-icon" data-action="tl-shift" data-days="${days.length}" title="次の${unit}" aria-label="次の${unit}">▶</button>
          <div class="tt-range">
            ${range.name ? `<b class="tt-range-name">${range.name}</b>` : ''}
            <span class="tt-range-dates">${range.dates}</span>
          </div>
          <input class="tt-date-input" type="date" value="${esc(ui.timelineDate)}" data-action-change="tl-date" aria-label="表示する日付">
          <button class="btn" data-action="tl-today"${ui.timelineDate === today ? ' disabled' : ''}>今日</button>
        </div>
        <div class="tt-stats">
          ${showToday ? `<div class="tt-stat"><span class="tt-stat-label">今日</span>${liveClockHtml(timelineTotal(todayStart, todayStart + MS_PER_DAY, now), now)}</div>` : ''}
          <div class="tt-stat"><span class="tt-stat-label">${range.name || `この${unit}`}の合計</span>${liveClockHtml(timelineTotal(rangeStart, rangeEnd, now), now)}</div>
        </div>
        <div class="tt-view-tools">
          ${calendarTools}
          <div class="tt-seg" role="group" aria-label="表示の切り替え">
            ${segmentButton('tl-view', 'timelineView', 'list', '☰ リスト')}
            ${segmentButton('tl-view', 'timelineView', 'calendar', '▦ カレンダー')}
          </div>
        </div>
      </div>`;
}

// 表示期間のプロジェクト別内訳(割合の帯と、時間の多い順の凡例)
function timelineBreakdownHtml(dayData) {
  const byProject = new Map();
  let total = 0;
  for (const { items } of dayData) {
    for (const item of items) {
      const task = taskById(item.taskId);
      const projectId = task && projectById(task.projectId) ? task.projectId : '';
      const ms = item.clipEnd - item.clipStart;
      byProject.set(projectId, (byProject.get(projectId) || 0) + ms);
      total += ms;
    }
  }
  if (!total) return '';
  const rows = [...byProject.entries()].sort((a, b) => b[1] - a[1]);
  const segments = rows.map(([projectId, ms]) =>
    `<span class="tt-break-seg" style="flex-grow:${Math.max(1, Math.round(ms / MS_PER_MINUTE))};background:${projectColor(projectId)}" title="${esc(`${projectLabel(projectId)} ${fmtDur(ms)}`)}"></span>`).join('');
  // 凡例は時間の多い順に上位だけ出し、残りは1つにまとめる(帯には全部出す)
  const shown = rows.slice(0, TIMELINE_BREAKDOWN_MAX);
  const restMs = rows.slice(TIMELINE_BREAKDOWN_MAX).reduce((sum, [, ms]) => sum + ms, 0);
  const legendItem = (dot, label, ms) => `
          <span class="tt-break-item">${dot}${label}
            <b>${fmtDur(ms)}</b><span class="tt-break-pct">${percentOf(ms, total)}%</span></span>`;
  const legend = shown.map(([projectId, ms]) =>
    legendItem(`<span class="chip-dot" style="background:${projectColor(projectId)}"></span>`, esc(projectLabel(projectId)), ms)).join('')
    + (restMs ? legendItem('', `ほか${rows.length - shown.length}件`, restMs) : '');
  return `
      <div class="tt-break" aria-label="プロジェクト別の内訳">
        <div class="tt-break-bar" aria-hidden="true">${segments}</div>
        <div class="tt-break-legend">${legend}</div>
      </div>`;
}

/* ----- 作業記録の編集フォーム(リストの行・カレンダーのパネルで共用) ----- */

function entryEditFormHtml(entry, labels) {
  const task = taskById(entry.taskId);
  const running = entry.end === null;
  // 24時間以上の記録は時刻だけでは終了日を決められないので、日時で入力する
  const long = !running && entry.end - entry.start >= MS_PER_DAY;
  const dateTime = (timestamp) => `${toDateStr(new Date(timestamp))}T${fmtTime(timestamp)}`;
  const times = long ? `
        <label>開始 <input type="datetime-local" name="start" step="60" value="${dateTime(entry.start)}" required></label>
        <label>終了 <input type="datetime-local" name="end" step="60" value="${dateTime(entry.end)}" required></label>` : `
        <input type="date" name="date" value="${toDateStr(new Date(entry.start))}" aria-label="開始日" required>
        <span class="tt-time-range">
          <input type="time" name="startTime" step="60" value="${fmtTime(entry.start)}" aria-label="開始時刻" required>
          <span aria-hidden="true">–</span>
          ${running
            ? '<span class="tt-running-tag">計測中</span>'
            : `<input type="time" name="endTime" step="60" value="${fmtTime(entry.end)}" aria-label="終了時刻" required>`}
        </span>`;
  return `
      <form class="tt-edit-form" data-action-submit="save-entry" data-id="${esc(entry.id)}">
        ${taskPickInput(task ? labels.get(task.id) : '', { placeholder: task ? 'タスク名' : '(削除済みタスク)', required: Boolean(task) })}
        <div class="tt-edit-times">${times}</div>
        <div class="tt-edit-actions">
          <button class="btn btn-primary" type="submit">保存</button>
          <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
          <button class="btn-icon danger" type="button" data-action="del-entry" data-id="${esc(entry.id)}" title="作業記録を削除" aria-label="${esc(task ? task.title : '削除済みタスク')}の作業記録を削除">🗑</button>
        </div>
      </form>`;
}

/* ----- リスト表示 ----- */

// 記録の時刻("09:30")。表示している日と違う日の時刻には日付を付ける("12/22 22:30")
function entryTimeLabel(timestamp, dayStart) {
  const time = fmtTime(timestamp);
  const inDay = timestamp >= dayStart && timestamp < dayStart + MS_PER_DAY;
  return inDay ? time : `<span class="tt-other-day">${fmtShortDate(toDateStr(new Date(timestamp)))}</span> ${time}`;
}

function entryRangeLabel(item, dayStart) {
  return `${entryTimeLabel(item.start, dayStart)} – ${item.end === null ? '計測中' : entryTimeLabel(item.end, dayStart)}`;
}

function entryMainHtml(task) {
  const project = task ? projectById(task.projectId) : null;
  return `
        <div class="tt-entry-main">
          <span class="tt-entry-title">${esc(task ? task.title : '(削除済みタスク)')}</span>
          ${project ? `<span class="tt-entry-project"><span class="chip-dot" style="background:${esc(project.color)}"></span>${esc(projectLabel(project.id))}</span>` : ''}
        </div>`;
}

// 行の右端の計測ボタン。計測中の記録があれば停止、無ければ「このタスクの計測を始める」
function entryTimerButton(task, runningItem) {
  if (runningItem) {
    return `<button class="tt-play tt-stop" data-action="stop-timer" data-id="${esc(runningItem.id)}" title="計測を停止" aria-label="${esc(task ? task.title : 'タスク')}の計測を停止">■</button>`;
  }
  if (!task || task.status === 'done' || runningEntryForTask(task.id)) return '<span class="tt-play-none"></span>';
  return `<button class="tt-play" data-action="start-timer" data-id="${esc(task.id)}" title="このタスクの計測を始める" aria-label="${esc(task.title)}の計測を始める">▶</button>`;
}

// 作業記録1件の行。時刻を押すとその場で編集フォームに変わる
function timelineEntryRowHtml(item, dayStart, now, labels, child = false) {
  if (ui.editingEntry === item.id) {
    return `<li class="tt-entry tt-editing${child ? ' tt-child' : ''}">${entryEditFormHtml(entryById(item.id) || item, labels)}</li>`;
  }
  const task = taskById(item.taskId);
  const running = item.end === null;
  const total = itemsTotal([item], dayStart + MS_PER_DAY, now);
  return `
      <li class="tt-entry${running ? ' running' : ''}${child ? ' tt-child' : ''}" style="--tt-color:${projectColor(task ? task.projectId : null)}">
        <span class="tt-count tt-count-none" aria-hidden="true"></span>
        ${entryMainHtml(task)}
        <button type="button" class="tt-entry-time" data-action="edit-entry" data-id="${esc(item.id)}" title="時刻・タスクを編集"
          aria-label="${esc(task ? task.title : '削除済みタスク')}の作業記録を編集">${entryRangeLabel(item, dayStart)}</button>
        ${liveClockHtml(total, now, 'tt-entry-dur')}
        <span class="tt-entry-actions">
          ${entryTimerButton(task, running ? item : null)}
          <button class="btn-icon danger tt-entry-del" data-action="del-entry" data-id="${esc(item.id)}" title="作業記録を削除" aria-label="${esc(task ? task.title : '削除済みタスク')}の作業記録を削除">🗑</button>
        </span>
      </li>`;
}

// 同じ日・同じタスクの記録が複数あるときのまとめ行。件数を押すと1件ずつの行が開く
function timelineGroupRowHtml(key, items, dayStart, now, labels) {
  const task = taskById(items[0].taskId);
  const expanded = ui.timelineExpanded.includes(key) || items.some((item) => item.id === ui.editingEntry);
  const runningItem = items.find((item) => item.end === null) || null;
  const first = items.reduce((earliest, item) => (item.start < earliest.start ? item : earliest));
  const last = runningItem || items.reduce((latest, item) => (item.end > latest.end ? item : latest));
  const range = `${entryTimeLabel(first.start, dayStart)} – ${last.end === null ? '計測中' : entryTimeLabel(last.end, dayStart)}`;
  const toggleLabel = `${items.length}件の記録を${expanded ? '閉じる' : '開く'}`;
  const row = `
      <li class="tt-entry tt-group${runningItem ? ' running' : ''}${expanded ? ' expanded' : ''}" style="--tt-color:${projectColor(task ? task.projectId : null)}">
        <button type="button" class="tt-count" data-action="tl-toggle-group" data-key="${esc(key)}" aria-expanded="${expanded}" title="${toggleLabel}" aria-label="${toggleLabel}">${items.length}</button>
        ${entryMainHtml(task)}
        <button type="button" class="tt-entry-time" data-action="tl-toggle-group" data-key="${esc(key)}" title="${toggleLabel}">${range}</button>
        ${liveClockHtml(itemsTotal(items, dayStart + MS_PER_DAY, now), now, 'tt-entry-dur')}
        <span class="tt-entry-actions">
          ${entryTimerButton(task, runningItem)}
          <span class="tt-play-none"></span>
        </span>
      </li>`;
  return row + (expanded ? items.map((item) => timelineEntryRowHtml(item, dayStart, now, labels, true)).join('') : '');
}

// 1日分のまとまり(見出し・合計・記録の行)。行は新しい順で、同じタスクは1行にまとめる
function timelineDayGroupHtml({ day, dayStart, items }, now, labels) {
  const byTask = new Map();
  for (const item of [...items].sort((a, b) => b.start - a.start)) {
    if (!byTask.has(item.taskId)) byTask.set(item.taskId, []);
    byTask.get(item.taskId).push(item);
  }
  const rows = [...byTask.entries()].map(([taskId, group]) => (group.length === 1
    ? timelineEntryRowHtml(group[0], dayStart, now, labels)
    : timelineGroupRowHtml(`${day}|${taskId}`, group, dayStart, now, labels))).join('');
  const name = relativeDayName(day);
  return `
      <section class="tt-day${day === todayStr() ? ' is-today' : ''}">
        <header class="tt-day-head">
          <h3 class="tt-day-title">${name ? `<b>${name}</b>` : ''}<span class="tt-day-date">${fmtDayJa(day)}</span></h3>
          ${items.length ? liveClockHtml(itemsTotal(items, dayStart + MS_PER_DAY, now), now, 'tt-day-total') : ''}
          <button class="btn-icon" data-action="tl-add-on" data-day="${esc(day)}" title="この日に記録を追加" aria-label="${fmtDayJa(day)}に記録を追加">＋</button>
        </header>
        ${items.length
          ? `<ul class="tt-entries">${rows}</ul>`
          : '<p class="tt-day-empty">この日の作業記録はまだありません。</p>'}
      </section>`;
}

// 日ごとのリスト(新しい日が上)。記録のある日と、選択中の日を出す
function timelineListHtml(dayData, now, labels) {
  return [...dayData].reverse()
    .filter(({ day, items }) => items.length || day === ui.timelineDate)
    .map((group) => timelineDayGroupHtml(group, now, labels))
    .join('');
}

/* ----- カレンダー表示 ----- */

// 同じ日の中で時間が重なる記録を横に並べる。重なりのまとまりごとに列数を決め、各項目にlaneとlaneCountを付ける。
// minMsは描画上の最小の長さ(短い記録も最低の高さで描くので、その分も重なりとして扱う)
function layoutCalendarItems(items, minMs) {
  const sorted = [...items].sort((a, b) => a.clipStart - b.clipStart || b.clipEnd - a.clipEnd);
  let cluster = [];
  let laneEnds = [];
  let clusterEnd = -Infinity;
  const closeCluster = () => {
    for (const item of cluster) item.laneCount = laneEnds.length;
    cluster = [];
    laneEnds = [];
  };
  for (const item of sorted) {
    const visibleEnd = Math.max(item.clipEnd, item.clipStart + minMs);
    if (item.clipStart >= clusterEnd) closeCluster();
    let lane = laneEnds.findIndex((end) => end <= item.clipStart);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = visibleEnd;
    item.lane = lane;
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, visibleEnd);
  }
  closeCluster();
  return sorted;
}

function dayPercent(timestamp, dayStart) {
  return (((timestamp - dayStart) / MS_PER_DAY) * 100).toFixed(3);
}

// 作業記録のブロック。押すと編集、ドラッグで移動、上下の端で開始・終了を変えられる(計測中は開始だけ)
function calendarBlockHtml(item, dayStart, hourHeight) {
  const task = taskById(item.taskId);
  const project = task ? projectById(task.projectId) : null;
  const running = item.end === null;
  const dayEnd = dayStart + MS_PER_DAY;
  const title = task ? task.title : '(削除済みタスク)';
  const range = `${fmtTime(item.start)}–${running ? '計測中' : fmtTime(item.end)}`;
  const width = 100 / item.laneCount;
  const short = ((item.clipEnd - item.clipStart) / MS_PER_HOUR) * hourHeight < 34;
  const classes = ['tlc-block', running && 'running', short && 'tlc-block-short', ui.editingEntry === item.id && 'is-editing']
    .filter(Boolean).join(' ');
  const tip = `${title}${project ? ` (${projectLabel(project.id)})` : ''}\n${range} (${fmtDur(entryEnd(item, item.effEnd) - item.start)})`;
  const handle = (edge) => `<span class="tlc-handle tlc-handle-${edge}" data-action-pointer="tlc-resize-${edge}" data-id="${esc(item.id)}"></span>`;
  return `
          <button type="button" class="${classes}" data-action="edit-entry" data-id="${esc(item.id)}"
            ${running ? `data-running-start="${item.clipStart}" data-day-end="${dayEnd}"` : 'data-action-pointer="tlc-move"'}
            style="top:${dayPercent(item.clipStart, dayStart)}%;height:${dayPercent(item.clipEnd, item.clipStart)}%;left:calc(${(item.lane * width).toFixed(3)}% + 1px);width:calc(${width.toFixed(3)}% - 3px);--tlc-color:${projectColor(task ? task.projectId : null)}"
            title="${esc(tip)}">
            <span class="tlc-block-title">${esc(title)}</span>
            <span class="tlc-block-meta">${range}${project ? ` ・ ${esc(project.name)}` : ''}</span>
            ${item.start >= dayStart ? handle('start') : ''}
            ${!running && item.end <= dayEnd ? handle('end') : ''}
          </button>`;
}

// ブロックの横に出す編集パネル。列の左半分なら右側、右半分なら左側に出し、下のほうの記録では上へ伸ばす
function calendarPopoverHtml(title, formHtml, startPct, endPct, dayIndex, dayCount) {
  const side = dayCount === 1 ? 'inside' : dayIndex < dayCount / 2 ? 'right' : 'left';
  const vertical = Number(startPct) > 55 ? `bottom:${(100 - Number(endPct)).toFixed(3)}%` : `top:${startPct}%`;
  return `
          <div class="tlc-popover tlc-popover-${side}" style="${vertical}" role="dialog" aria-label="${title}">
            <div class="tlc-popover-head"><b>${title}</b><button class="btn-icon" type="button" data-action="cancel-edit" title="閉じる" aria-label="閉じる">✕</button></div>
            ${formHtml}
          </div>`;
}

// 空き時間をドラッグ・クリックして作った保存前の記録(点線の枠と、タスクを選んで追加するパネル)
function calendarDraftHtml(draft, dayStart, dayIndex, dayCount) {
  const end = Math.min(draft.end, dayStart + MS_PER_DAY);
  const startPct = dayPercent(draft.start, dayStart);
  const form = `
            <form class="tt-edit-form" data-action-submit="add-entry">
              ${taskPickInput('', { placeholder: '何の作業を記録しますか?' })}
              <div class="tt-edit-times">
                <input type="date" name="date" value="${toDateStr(new Date(draft.start))}" aria-label="日付" required>
                <span class="tt-time-range">
                  <input type="time" name="start" step="60" value="${fmtTime(draft.start)}" aria-label="開始時刻" required>
                  <span aria-hidden="true">–</span>
                  <input type="time" name="end" step="60" value="${fmtTime(draft.end)}" aria-label="終了時刻" required>
                </span>
              </div>
              <div class="tt-edit-actions">
                <button class="btn btn-primary" type="submit">追加</button>
                <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
              </div>
            </form>`;
  return `
          <div class="tlc-block tlc-draft" style="top:${startPct}%;height:${dayPercent(end, draft.start)}%">
            <span class="tlc-block-meta">${fmtTime(draft.start)}–${fmtTime(draft.end)}</span>
          </div>
          ${calendarPopoverHtml('記録を追加', form, startPct, dayPercent(end, dayStart), dayIndex, dayCount)}`;
}

// 最初に開いたときの縦スクロール位置(分)。記録の始まりか現在時刻の少し前から見せる
function calendarDefaultMinute(dayData, now) {
  const minutes = [];
  for (const { dayStart, items } of dayData) {
    for (const item of items) {
      if (item.start >= dayStart) minutes.push((item.start - dayStart) / MS_PER_MINUTE);
    }
    if (now >= dayStart && now < dayStart + MS_PER_DAY) minutes.push((now - dayStart) / MS_PER_MINUTE - 120);
  }
  const earliest = minutes.length ? Math.min(...minutes) : 8 * 60;
  return Math.max(0, Math.floor((earliest - 30) / 60) * 60);
}

function timelineCalendarHtml(dayData, now, labels) {
  const hourHeight = TIMELINE_HOUR_HEIGHTS[ui.timelineZoom] || TIMELINE_HOUR_HEIGHTS[1];
  const minBlockMs = (TIMELINE_MIN_BLOCK_PX / hourHeight) * MS_PER_HOUR;
  const today = todayStr();
  const dayCount = dayData.length;
  const editing = ui.editingEntry ? entryById(ui.editingEntry) : null;
  let popoverShown = false;

  const heads = dayData.map(({ day, dayStart, items }) => {
    const date = fromDateStr(day);
    return `
          <button type="button" class="tlc-day-head${day === today ? ' is-today' : ''}" data-action="tl-open-day" data-day="${esc(day)}"
            title="${dayCount === 1 ? '' : 'この日だけを表示'}" aria-label="${fmtDayJa(day)}">
            <span class="tlc-dow">${WEEKDAY_LABELS[date.getDay()]}</span>
            <span class="tlc-date">${date.getDate()}</span>
            ${items.length ? liveClockHtml(itemsTotal(items, dayStart + MS_PER_DAY, now), now, 'tlc-day-total') : '<span class="tlc-day-total">–</span>'}
          </button>`;
  }).join('');

  const columns = dayData.map(({ day, dayStart, items }, dayIndex) => {
    const dayEnd = dayStart + MS_PER_DAY;
    const blocks = layoutCalendarItems(items, minBlockMs).map((item) => calendarBlockHtml(item, dayStart, hourHeight)).join('');
    let extras = '';
    if (now >= dayStart && now < dayEnd) extras += `<div class="tlc-now" style="top:${dayPercent(now, dayStart)}%" aria-hidden="true"></div>`;
    // 編集パネルは、その記録が見えている最初の列にだけ出す(日をまたぐ記録は2つの列に描かれるため)
    const editingItem = editing && !popoverShown ? items.find((item) => item.id === editing.id) : null;
    if (editingItem) {
      popoverShown = true;
      extras += calendarPopoverHtml('記録を編集', entryEditFormHtml(editing, labels),
        dayPercent(editingItem.clipStart, dayStart), dayPercent(editingItem.clipEnd, dayStart), dayIndex, dayCount);
    }
    const draft = ui.timelineDraft;
    if (draft && draft.start >= dayStart && draft.start < dayEnd) extras += calendarDraftHtml(draft, dayStart, dayIndex, dayCount);
    return `
        <div class="tlc-col${day === today ? ' is-today' : ''}" data-day="${esc(day)}" data-action-pointer="tlc-create">${blocks}${extras}
        </div>`;
  }).join('');

  const hours = Array.from({ length: 24 }, (_, hour) => `<div class="tlc-hour"><span>${hour}:00</span></div>`).join('');
  return `
      <div class="tlc${dayCount === 1 ? ' tlc-single' : ''}" style="--tlc-hour:${hourHeight}px;--tlc-days:${dayCount}">
        <div class="tlc-scroll" data-hour-height="${hourHeight}" data-default-minute="${calendarDefaultMinute(dayData, now)}">
          <div class="tlc-head">
            <div class="tlc-corner" aria-hidden="true"></div>
            ${heads}
          </div>
          <div class="tlc-body">
            <div class="tlc-gutter" aria-hidden="true">${hours}</div>
            ${columns}
          </div>
        </div>
      </div>
      <p class="tt-hint">空いている時間をドラッグ(またはクリック)すると記録を追加できます。記録はドラッグで移動、上下の端をドラッグで開始・終了を変えられます(5分刻み。Ctrl+Zで直前の移動を取り消し)。</p>`;
}

/* ----- カレンダーの表示位置と毎秒の更新 ----- */

// カレンダーの縦スクロール位置(上端の時刻・0時からの分)。再描画と拡大・縮小をまたいで保つ
let timelineScrollMinute = null;

// 再描画の前に、いまの縦スクロール位置を覚える(render-app.jsのrenderAllから呼ぶ)
function rememberTimelineScroll(view) {
  const scroller = view.querySelector('.tlc-scroll');
  if (scroller) timelineScrollMinute = (scroller.scrollTop / Number(scroller.dataset.hourHeight)) * 60;
}

// 再描画の後に、縦スクロール位置を戻す。編集パネルが隠れていれば見える位置まで動かす
function afterRenderTimeline(view) {
  const scroller = view.querySelector('.tlc-scroll');
  if (!scroller) return;
  const minute = timelineScrollMinute ?? Number(scroller.dataset.defaultMinute);
  scroller.scrollTop = (minute / 60) * Number(scroller.dataset.hourHeight);
  // 編集パネルがカレンダーの枠からはみ出していれば、枠の中だけをスクロールして見せる
  // (画面の下に固定して出す狭い画面では不要)
  const popover = scroller.querySelector('.tlc-popover');
  if (!popover || getComputedStyle(popover).position === 'fixed') return;
  const frame = scroller.getBoundingClientRect();
  const panel = popover.getBoundingClientRect();
  const visibleTop = frame.top + scroller.querySelector('.tlc-head').offsetHeight;
  if (panel.bottom > frame.bottom) scroller.scrollTop += panel.bottom - frame.bottom + 8;
  else if (panel.top < visibleTop) scroller.scrollTop -= visibleTop - panel.top + 8;
}

// 現在時刻の線と計測中のブロックの長さを進める(main.jsの毎秒更新から呼ぶ)
function tickTimeline(now) {
  if (ui.tab !== 'timeline' || ui.timelineView !== 'calendar' || timelineDrag) return;
  const nowLine = document.querySelector('.tlc-now');
  if (nowLine) {
    const dayStart = fromDateStr(nowLine.parentElement.dataset.day).getTime();
    nowLine.style.top = `${dayPercent(Math.min(now, dayStart + MS_PER_DAY), dayStart)}%`;
  }
  document.querySelectorAll('.tlc-block[data-running-start]').forEach((block) => {
    const start = Number(block.dataset.runningStart);
    block.style.height = `${dayPercent(Math.min(now, Number(block.dataset.dayEnd)), start)}%`;
  });
}

/* ----- タブ全体 ----- */

function renderTimeline() {
  const now = Date.now();
  const labels = taskPickLabels();
  const days = timelineDays();
  const dayData = days.map((day) => {
    const dayStart = fromDateStr(day).getTime();
    return { day, dayStart, items: timelineItemsForDay(dayStart, now) };
  });
  const body = ui.timelineView === 'calendar'
    ? timelineCalendarHtml(dayData, now, labels)
    : timelineListHtml(dayData, now, labels);

  return `${taskPickListHtml(labels, now)}${timerBarHtml()}
    <div class="card tt-main">
      ${timelineToolbarHtml(days, now)}
      ${timelineBreakdownHtml(dayData)}
      ${renderPlannedForDay(ui.timelineDate, { label: `📅 ${fmtShortDate(ui.timelineDate)}の予定:` })}
      ${body}
    </div>`;
}
