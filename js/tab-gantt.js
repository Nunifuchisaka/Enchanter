'use strict';

// Enchanter: ガントタブの描画(期間表示: プロジェクトごとの横棒 / 1日表示: 時刻つきの予定のカレンダー)

/* ----- 期間表示の寸法 ----- */

// 左の見出し列の幅はCSSの--gantt-label(狭い画面では細くする)。ドラッグの換算は実際の幅を測る
const GANTT_MONTH_HEIGHT = 26;
const GANTT_HEAD_HEIGHT = 50;
const GANTT_GROUP_HEIGHT = 36;
const GANTT_ROW_HEIGHT = 42;
// 日付の列の最小幅(px)。画面に余裕があれば広がり、足りなければ横にスクロールする
const GANTT_MIN_DAY_WIDTH = { 7: 120, 14: 64, 28: 40, 56: 28 };
const GANTT_RANGE_LABELS = { 7: '1週', 14: '2週', 28: '4週', 56: '8週' };
// 「予定のないタスク」に並べる上限(多すぎると表が長くなるため、重要度の高い順に絞る)
const GANTT_UNPLANNED_MAX = 40;
// 予定のないまとまり・プロジェクトなしのまとまりのキー(プロジェクトidと重ならない)
const GANTT_NO_PROJECT_KEY = '-';

function renderGantt() {
  return ui.ganttView === 'day' ? renderGanttDay() : renderGanttRange();
}

/* ----- 共通 ----- */

// 1日表示のブロックに付ける状態クラス(未着手は付けない)
function planStatusClass(status) {
  switch (status) {
    case 'done': return ' plan-done';
    case 'waiting_review': return ' plan-waiting';
    case 'in_progress': return ' plan-in-progress';
    default: return '';
  }
}

// ツールチップに付ける期限超過・状態の行(未着手で期限内なら何も付けない)
function ganttTipStatus(task, overdue) {
  if (overdue) return '\n⚠ 期限超過';
  if (task.status === 'todo') return '';
  return `\n${TASK_STATUS_ICONS[task.status]} ${TASK_STATUS_LABELS[task.status]}`;
}

// 横棒・ブロックのタイトルの前に付ける記号(期限超過を優先)
function ganttStatusIcon(task, overdue) {
  const icon = overdue ? '⚠' : TASK_STATUS_ICONS[task.status];
  return icon ? `<span class="gantt-icon" aria-hidden="true">${icon}</span>` : '';
}

function ganttStatHtml(label, value, className = '') {
  return `<div class="tt-stat${className ? ` ${className}` : ''}"><span class="tt-stat-label">${label}</span><span class="tt-clock">${value}</span></div>`;
}

function ganttViewSwitchHtml() {
  return `
          <div class="tt-seg" role="group" aria-label="表示の切り替え">
            ${segmentButton('gantt-view', 'ganttView', 'range', '▤ 期間')}
            ${segmentButton('gantt-view', 'ganttView', 'day', '🕐 1日')}
          </div>`;
}

// "12/21" または期間 "12/21–12/26"
function ganttShortRange(task) {
  return task.plannedStart === task.plannedEnd
    ? fmtShortDate(task.plannedStart)
    : `${fmtShortDate(task.plannedStart)}–${fmtShortDate(task.plannedEnd)}`;
}

/* ----- 期間表示 ----- */

// 表示期間の見出し。{ name: "今週から"など(無ければ空), dates: "12/21(月) 〜 1/17(日)" }
function ganttRangeLabel(startStr, endStr, days) {
  const thisWeek = toDateStr(startOfWeek(new Date()));
  const suffix = days > 7 ? 'から' : '';
  const names = { [thisWeek]: '今週', [addDays(thisWeek, -7)]: '先週', [addDays(thisWeek, 7)]: '来週' };
  const withWeekday = (day) => `${fmtShortDate(day)}(${WEEKDAY_LABELS[fromDateStr(day).getDay()]})`;
  return { name: names[startStr] ? `${names[startStr]}${suffix}` : '', dates: `${withWeekday(startStr)} 〜 ${withWeekday(endStr)}` };
}

// 表示期間と重なる予定付きタスクを、プロジェクトごとのまとまりにする(名前順。プロジェクトなしは最後)
function ganttGroups(startStr, endStr) {
  const inWindow = data.tasks.filter((task) => task.plannedStart && task.plannedEnd && task.plannedStart <= endStr && task.plannedEnd >= startStr);
  const byPlan = (a, b) => (a.plannedStart !== b.plannedStart
    ? (a.plannedStart < b.plannedStart ? -1 : 1)
    : (a.plannedEnd !== b.plannedEnd ? (a.plannedEnd < b.plannedEnd ? -1 : 1) : a.createdAt - b.createdAt));
  const groups = [...data.projects]
    .sort((a, b) => projectLabel(a.id).localeCompare(projectLabel(b.id), 'ja'))
    .map((project) => ({ key: project.id, project, tasks: inWindow.filter((task) => task.projectId === project.id).sort(byPlan) }));
  groups.push({ key: GANTT_NO_PROJECT_KEY, project: null, tasks: inWindow.filter((task) => !projectById(task.projectId)).sort(byPlan) });
  return groups.filter((group) => group.tasks.length);
}

// 予定がまだない未完了のタスク(重要度の高い順)
function ganttUnplannedTasks() {
  return data.tasks
    .filter((task) => task.status !== 'done' && !(task.plannedStart && task.plannedEnd))
    .sort(compareActiveTasks);
}

// 月の見出し(最上段)。同じ月が続く日付を1つのセルにまとめる
function ganttMonthHeadings(startStr, days) {
  const runs = [];
  for (let i = 0; i < days; i++) {
    const date = fromDateStr(addDays(startStr, i));
    const last = runs[runs.length - 1];
    if (last && last.year === date.getFullYear() && last.month === date.getMonth()) {
      last.end = i + 3;
    } else {
      runs.push({ year: date.getFullYear(), month: date.getMonth(), begin: i + 2, end: i + 3 });
    }
  }
  return runs.map((run, index) => {
    const yearPrefix = index === 0 || run.month === 0 ? `${run.year}年` : '';
    return `<div class="gantt-month" style="grid-column:${run.begin} / ${run.end}"><span>${esc(`${yearPrefix}${run.month + 1}月`)}</span></div>`;
  }).join('');
}

// 日付の見出しと、背景の縦の帯(土日・今日の色分け)
function ganttDayHeadings(startStr, days, today) {
  let heads = '';
  let backgrounds = '';
  for (let i = 0; i < days; i++) {
    const day = addDays(startStr, i);
    const weekday = fromDateStr(day).getDay();
    const classes = `${weekday === 0 || weekday === 6 ? ' weekend' : ''}${day === today ? ' today' : ''}`;
    heads += `<div class="gantt-day${classes}" style="grid-column:${i + 2}" title="${esc(fmtDayJa(day))}">
          <span class="gantt-day-num">${fromDateStr(day).getDate()}</span><span class="gantt-day-wd">${WEEKDAY_LABELS[weekday]}</span></div>`;
    backgrounds += `<div class="gantt-col-bg${classes}" style="grid-column:${i + 2}"></div>`;
  }
  return { heads, backgrounds };
}

// 行の見出しの計測ボタン(Todoタブと同じ部品)。完了済みには出さない
function ganttTimerControl(task, running, now) {
  if (task.status === 'done') return '';
  return running ? timerStopButton(running, now) : timerStartButton(task);
}

// まとまりの見出し行(押すと開閉)と、そのまとまりの全体の期間を示す細い帯
function ganttGroupRowHtml(group, row, ctx) {
  const collapsed = ui.ganttCollapsed.includes(group.key);
  const color = group.project ? projectColor(group.project.id) : projectColor(null);
  const name = group.project ? projectLabel(group.project.id) : 'プロジェクトなし';
  const first = group.tasks.reduce((min, task) => (task.plannedStart < min ? task.plannedStart : min), group.tasks[0].plannedStart);
  const last = group.tasks.reduce((max, task) => (task.plannedEnd > max ? task.plannedEnd : max), group.tasks[0].plannedEnd);
  const startIdx = Math.max(ctx.dayIndex(first), 0);
  const endIdx = Math.min(ctx.dayIndex(last), ctx.days - 1);
  const label = collapsed ? `${name}を開く` : `${name}を折りたたむ`;
  return `
          <button type="button" class="gantt-group-label${collapsed ? ' collapsed' : ''}" style="grid-row:${row};--bar-color:${color}"
            data-action="gantt-toggle-group" data-key="${esc(group.key)}" aria-expanded="${!collapsed}" title="${esc(label)}">
            <span class="gantt-caret" aria-hidden="true">▾</span>
            <span class="chip-dot" style="background:${color}"></span>
            <span class="gantt-group-name">${esc(name)}</span>
            <span class="gantt-group-count">${group.tasks.length}</span>
          </button>
          <div class="gantt-group-track" style="grid-row:${row}"></div>
          <div class="gantt-group-span" style="grid-row:${row};grid-column:${startIdx + 2} / ${endIdx + 3};--bar-color:${color}"
            title="${esc(`${name}  ${fmtShortDate(first)} 〜 ${fmtShortDate(last)}`)}"></div>`;
}

// タスクの横棒。ドラッグで移動、両端のつまみで開始日・終了日を変えられる
function ganttBarHtml(task, row, ctx, tip) {
  const s = ctx.dayIndex(task.plannedStart);
  const e = ctx.dayIndex(task.plannedEnd);
  const clipLeft = s < 0;
  const clipRight = e > ctx.days - 1;
  const startIdx = Math.max(s, 0);
  const endIdx = Math.min(e, ctx.days - 1);
  const overdue = isOverdue(task, ctx.today);
  const statusClass = statusRowClass(task);
  const running = runningEntryForTask(task.id);
  // 狭い棒(見込みの幅が100px未満)は名前を棒の右に出す。右に余白がなければ棒の中に収める
  const short = (endIdx - startIdx + 1) * ctx.minDay < 100 && endIdx < ctx.days - 1;
  const classes = ['gantt-bar', statusClass, overdue && 'overdue', running && 'running', clipLeft && 'clip-left', clipRight && 'clip-right', short && 'gantt-bar-short']
    .filter(Boolean).join(' ');
  const handle = (edge) => `<span class="gantt-handle gantt-handle-${edge}" data-action-pointer="gantt-resize-${edge}" data-id="${esc(task.id)}" title="${edge === 'start' ? '開始日を変える' : '終了日を変える'}"></span>`;
  return `
          <div class="${classes}" style="grid-column:${startIdx + 2} / ${endIdx + 3};grid-row:${row};--bar-color:${projectColor(task.projectId)}"
            data-action-pointer="gantt-move" data-id="${esc(task.id)}" title="${esc(tip)}">
            ${clipLeft ? '' : handle('start')}
            ${short
              ? ganttStatusIcon(task, overdue)
              : `<span class="gantt-bar-text">${ganttStatusIcon(task, overdue)}<span class="gantt-bar-title">${esc(task.title)}</span></span>`}
            <span class="gantt-bar-dates">${esc(ganttShortRange(task))}</span>
            ${clipRight ? '' : handle('end')}
          </div>${short ? `
          <span class="gantt-bar-out${statusClass ? ` ${statusClass}` : ''}" style="grid-column:${endIdx + 3} / -1;grid-row:${row}" aria-hidden="true">${esc(task.title)}</span>` : ''}`;
}

// タスクの行(左の見出し + 横棒)
function ganttTaskRowHtml(task, project, row, ctx) {
  const overdue = isOverdue(task, ctx.today);
  const statusClass = statusRowClass(task);
  const totalDays = ctx.dayIndex(task.plannedEnd) - ctx.dayIndex(task.plannedStart) + 1;
  const tip = `${task.title}${project ? ` (${projectLabel(project.id)})` : ''}\n${planLabel(task)} (${totalDays}日間)${ganttTipStatus(task, overdue)}`;
  return `
          <div class="gantt-task-label${statusClass ? ` ${statusClass}` : ''}${overdue ? ' overdue' : ''}" style="grid-row:${row}">
            ${statusToggle(task, statusClass)}
            <span class="gantt-task-text" title="${esc(tip)}">
              <span class="gantt-task-title">${overdue ? '<span class="overdue-mark">⚠</span> ' : ''}${esc(task.title)}</span>
              <span class="gantt-task-meta">${esc(planLabel(task))}${totalDays > 1 ? `・${totalDays}日` : ''}</span>
            </span>
            ${ganttTimerControl(task, runningEntryForTask(task.id), ctx.now)}
          </div>
          <div class="gantt-track" style="grid-row:${row}"></div>
          ${ganttBarHtml(task, row, ctx, tip)}`;
}

// 予定のないタスクの行。空いている帯をドラッグ(またはクリック)すると、その日付に予定を入れる
function ganttUnplannedRowHtml(task, row, ctx) {
  const statusClass = statusRowClass(task);
  const project = projectById(task.projectId);
  return `
          <div class="gantt-task-label unplanned${statusClass ? ` ${statusClass}` : ''}" style="grid-row:${row}">
            ${statusToggle(task, statusClass)}
            <span class="gantt-task-text">
              <span class="gantt-task-title">${esc(task.title)}</span>
              <span class="gantt-task-meta">${project ? `<span class="chip-dot" style="background:${projectColor(project.id)}"></span>${esc(projectLabel(project.id))}` : '予定なし'}</span>
            </span>
            ${ganttTimerControl(task, runningEntryForTask(task.id), ctx.now)}
          </div>
          <div class="gantt-track gantt-track-empty" style="grid-row:${row};--bar-color:${projectColor(task.projectId)}"
            data-action-pointer="gantt-create" data-id="${esc(task.id)}">
            <span class="gantt-track-hint">ドラッグして予定を入れる</span>
          </div>`;
}

function ganttRangeToolbarHtml(startStr, endStr, days, groups) {
  const range = ganttRangeLabel(startStr, endStr, days);
  const thisWeek = toDateStr(startOfWeek(new Date()));
  const today = todayStr();
  const tasks = groups.flatMap((group) => group.tasks);
  const overdueCount = tasks.filter((task) => isOverdue(task, today)).length;
  const doneCount = tasks.filter((task) => task.status === 'done').length;
  return `
      <div class="tt-toolbar">
        <div class="tt-nav">
          <button class="btn-icon" data-action="gantt-shift" data-days="-7" title="前の週" aria-label="前の週">◀</button>
          <button class="btn-icon" data-action="gantt-shift" data-days="7" title="次の週" aria-label="次の週">▶</button>
          <div class="tt-range">
            ${range.name ? `<b class="tt-range-name">${range.name}</b>` : ''}
            <span class="tt-range-dates">${range.dates}</span>
          </div>
          <input class="tt-date-input" type="date" value="${esc(startStr)}" data-action-change="gantt-jump" aria-label="この日を含む週から表示">
          <button class="btn" data-action="gantt-today"${startStr === thisWeek ? ' disabled' : ''}>今日</button>
        </div>
        <div class="tt-stats">
          ${ganttStatHtml('予定', `${tasks.length}<small>件</small>`)}
          ${ganttStatHtml('完了', `${doneCount}<small>件</small>`)}
          ${overdueCount ? ganttStatHtml('期限超過', `${overdueCount}<small>件</small>`, 'gantt-stat-danger') : ''}
        </div>
        <div class="tt-view-tools">
          <div class="tt-seg" role="group" aria-label="表示する期間">
            ${GANTT_PREF_VALUES.ganttDays.slice().sort((a, b) => a - b)
              .map((value) => segmentButton('gantt-days', 'ganttDays', value, GANTT_RANGE_LABELS[value], `${GANTT_RANGE_LABELS[value]}間を表示`)).join('')}
          </div>
          ${ganttViewSwitchHtml()}
        </div>
      </div>`;
}

// 期間表示: プロジェクトごとにまとめたタスクを日付軸に沿って横棒で並べる
function renderGanttRange() {
  const now = Date.now();
  const days = ui.ganttDays;
  const startStr = ui.ganttStart;
  const endStr = addDays(startStr, days - 1);
  const startTime = fromDateStr(startStr).getTime();
  const today = todayStr();
  const ctx = {
    days,
    today,
    now,
    minDay: GANTT_MIN_DAY_WIDTH[days] || 40,
    dayIndex: (dateStr) => Math.round((fromDateStr(dateStr).getTime() - startTime) / MS_PER_DAY),
  };
  const groups = ganttGroups(startStr, endStr);
  const unplanned = ganttUnplannedTasks();
  const { heads, backgrounds } = ganttDayHeadings(startStr, days, today);

  let row = 3;
  const rowHeights = [];
  let rows = '';
  const addRow = (height, html) => {
    rows += html;
    rowHeights.push(`${height}px`);
    row += 1;
  };
  for (const group of groups) {
    addRow(GANTT_GROUP_HEIGHT, ganttGroupRowHtml(group, row, ctx));
    if (ui.ganttCollapsed.includes(group.key)) continue;
    for (const task of group.tasks) addRow(GANTT_ROW_HEIGHT, ganttTaskRowHtml(task, group.project, row, ctx));
  }
  if (!groups.length) {
    addRow(64, `<div class="gantt-empty" style="grid-row:${row}">この期間に予定のあるタスクはありません。${unplanned.length ? '下の「予定のないタスク」の帯をドラッグすると予定を入れられます。' : 'Todoタブでタスクに予定を設定してください。'}</div>`);
  }
  if (unplanned.length) {
    const open = ui.ganttShowUnplanned;
    addRow(GANTT_GROUP_HEIGHT, `
          <button type="button" class="gantt-group-label gantt-unplanned-label${open ? '' : ' collapsed'}" style="grid-row:${row}"
            data-action="gantt-toggle-unplanned" aria-expanded="${open}" title="${open ? '予定のないタスクを隠す' : '予定のないタスクを表示'}">
            <span class="gantt-caret" aria-hidden="true">▾</span>
            <span class="gantt-group-name">予定のないタスク</span>
            <span class="gantt-group-count">${unplanned.length}</span>
          </button>
          <div class="gantt-group-track gantt-unplanned-track" style="grid-row:${row}">${open ? '' : '<span class="gantt-track-hint">開いて帯をドラッグすると予定を入れられます</span>'}</div>`);
    if (open) {
      for (const task of unplanned.slice(0, GANTT_UNPLANNED_MAX)) addRow(GANTT_ROW_HEIGHT, ganttUnplannedRowHtml(task, row, ctx));
      if (unplanned.length > GANTT_UNPLANNED_MAX) {
        addRow(32, `<div class="gantt-empty gantt-more" style="grid-row:${row}">ほか${unplanned.length - GANTT_UNPLANNED_MAX}件(重要度の高い順に${GANTT_UNPLANNED_MAX}件を表示)</div>`);
      }
    }
  }

  const todayIdx = ctx.dayIndex(today);
  const todayLine = todayIdx >= 0 && todayIdx < days
    ? `<div class="gantt-now" style="grid-column:${todayIdx + 2};margin-left:${(((now - fromDateStr(today).getTime()) / MS_PER_DAY) * 100).toFixed(2)}%" aria-hidden="true"></div>`
    : '';

  return `
    <div class="card tt-main gantt-main">
      ${ganttRangeToolbarHtml(startStr, endStr, days, groups)}
      <div class="gantt-wrap">
        <div class="gantt-grid${days >= 56 ? ' gantt-compact' : ''}" data-days="${days}" data-start="${esc(startStr)}"
          style="grid-template-columns:var(--gantt-label) repeat(${days}, minmax(${ctx.minDay}px, 1fr));grid-template-rows:${GANTT_MONTH_HEIGHT}px ${GANTT_HEAD_HEIGHT}px ${rowHeights.join(' ')}">
          ${backgrounds}
          <div class="gantt-corner-top"></div>
          ${ganttMonthHeadings(startStr, days)}
          <div class="gantt-corner">タスク</div>
          ${heads}
          ${rows}
          ${todayLine}
        </div>
      </div>
      <p class="tt-hint">横棒はドラッグで移動、両端をドラッグで開始日・終了日を変えられます(Ctrl+Zで直前の変更を取り消し)。左の丸で状態を切り替え、プロジェクト名を押すと折りたためます。</p>
    </div>`;
}

/* ----- 1日表示 ----- */

// 指定日に時刻付きで予定が入るタスクを、その日の範囲に切り詰めた項目にする
function ganttDayItems(day) {
  const dayStart = fromDateStr(day).getTime();
  const dayEnd = dayStart + MS_PER_DAY;
  return data.tasks
    .filter((task) => task.plannedStart && task.plannedStart <= day && day <= task.plannedEnd && hasTimeOnDay(task, day))
    .map((task) => {
      let start = dayStart;
      let end = dayEnd;
      if (task.plannedStart === day && task.plannedStartTime) start = timeToTimestamp(dayStart, task.plannedStartTime);
      if (task.plannedEnd === day && task.plannedEndTime) end = timeToTimestamp(dayStart, task.plannedEndTime);
      if (end <= start) end = dayEnd;
      return { task, id: task.id, start, end, clipStart: start, clipEnd: end };
    });
}

// 1日のうちに収まる予定だけ、カレンダー上で時刻を動かせる
function isGanttPlanMovable(task, day) {
  return task.plannedStart === day && task.plannedEnd === day && Boolean(task.plannedStartTime);
}

// 予定のブロック。押すと時刻の編集、ドラッグで移動、上下の端で開始・終了を変えられる(1日に収まる予定のみ)
function ganttPlanBlockHtml(item, day, dayStart, hourHeight) {
  const task = item.task;
  const project = projectById(task.projectId);
  const overdue = isOverdue(task, todayStr());
  const movable = isGanttPlanMovable(task, day);
  const width = 100 / item.laneCount;
  const short = ((item.clipEnd - item.clipStart) / MS_PER_HOUR) * hourHeight < 34;
  const range = `${fmtTime(item.clipStart)}–${item.clipEnd >= dayStart + MS_PER_DAY ? '24:00' : fmtTime(item.clipEnd)}`;
  const classes = `tlc-block gantt-plan${planStatusClass(task.status)}${overdue ? ' plan-overdue' : ''}${short ? ' tlc-block-short' : ''}${ui.ganttEditing === task.id ? ' is-editing' : ''}${movable ? '' : ' gantt-plan-fixed'}`;
  const tip = `${task.title}${project ? ` (${projectLabel(project.id)})` : ''}\n${planLabel(task)}${ganttTipStatus(task, overdue)}${movable ? '' : '\n(複数日にわたる予定はTodoタブで編集できます)'}`;
  const handle = (edge) => `<span class="tlc-handle tlc-handle-${edge}" data-action-pointer="tlc-resize-${edge}" data-id="${esc(task.id)}"></span>`;
  const tag = movable ? 'button type="button"' : 'div';
  return `
          <${tag} class="${classes}"${movable ? ` data-action="gantt-plan-edit" data-id="${esc(task.id)}" data-action-pointer="tlc-move"` : ''}
            style="top:${dayPercent(item.clipStart, dayStart)}%;height:${dayPercent(item.clipEnd, item.clipStart)}%;left:calc(${(item.lane * width).toFixed(3)}% + 1px);width:calc(${width.toFixed(3)}% - 3px);--tlc-color:${projectColor(task.projectId)}"
            title="${esc(tip)}">
            <span class="tlc-block-title">${ganttStatusIcon(task, overdue)}${esc(task.title)}</span>
            <span class="tlc-block-meta">${range}${project ? ` ・ ${esc(project.name)}` : ''}</span>
            ${movable ? handle('start') : ''}
            ${movable && task.plannedEndTime ? handle('end') : ''}
          </${tag.split(' ')[0]}>`;
}

// 予定の時刻を編集するフォーム(カレンダーのブロックの横に出す)
function ganttPlanFormHtml(task) {
  const project = projectById(task.projectId);
  return `
            <form class="tt-edit-form" data-action-submit="gantt-save-plan" data-id="${esc(task.id)}">
              <div class="gantt-pop-task"><span class="chip-dot" style="background:${projectColor(task.projectId)}"></span><b>${esc(task.title)}</b>${project ? `<span class="gantt-pop-project">${esc(projectLabel(project.id))}</span>` : ''}</div>
              <div class="tt-edit-times">
                <input type="date" name="date" value="${esc(task.plannedStart)}" aria-label="日付" required>
                <span class="tt-time-range">
                  <input type="time" name="start" step="60" value="${esc(task.plannedStartTime || '')}" aria-label="開始時刻" required>
                  <span aria-hidden="true">–</span>
                  <input type="time" name="end" step="60" value="${esc(task.plannedEndTime || '')}" aria-label="終了時刻" required>
                </span>
              </div>
              <div class="tt-edit-actions">
                <button class="btn btn-primary" type="submit">保存</button>
                <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
                <button class="btn gantt-pop-allday" type="button" data-action="gantt-plan-allday" data-id="${esc(task.id)}" title="時刻を外して、終日の予定にする">終日にする</button>
              </div>
            </form>`;
}

// 空き時間をドラッグ・クリックして作った保存前の予定(点線の枠と、タスクを選んで予定を入れるパネル)
function ganttDraftHtml(draft, dayStart) {
  const end = Math.min(draft.end, dayStart + MS_PER_DAY);
  const startPct = dayPercent(draft.start, dayStart);
  const form = `
            <form class="tt-edit-form" data-action-submit="gantt-add-plan">
              ${taskPickInput('', { placeholder: 'どのタスクの予定を入れますか?' })}
              <div class="tt-edit-times">
                <input type="date" name="date" value="${toDateStr(new Date(draft.start))}" aria-label="日付" required>
                <span class="tt-time-range">
                  <input type="time" name="start" step="60" value="${fmtTime(draft.start)}" aria-label="開始時刻" required>
                  <span aria-hidden="true">–</span>
                  <input type="time" name="end" step="60" value="${end >= dayStart + MS_PER_DAY ? '23:59' : fmtTime(end)}" aria-label="終了時刻" required>
                </span>
              </div>
              <p class="gantt-pop-note">一覧にない名前は、新しいタスクとして登録します。</p>
              <div class="tt-edit-actions">
                <button class="btn btn-primary" type="submit">予定を入れる</button>
                <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
              </div>
            </form>`;
  return `
          <div class="tlc-block tlc-draft" style="top:${startPct}%;height:${dayPercent(end, draft.start)}%">
            <span class="tlc-block-meta">${fmtTime(draft.start)}–${fmtTime(end)}</span>
          </div>
          ${calendarPopoverHtml('予定を追加', form, startPct, dayPercent(end, dayStart), 0, 1)}`;
}

// 時刻の指定がない(終日の)予定の帯
function ganttAllDayHtml(day, today) {
  const tasks = data.tasks
    .filter((task) => task.plannedStart && task.plannedStart <= day && day <= task.plannedEnd && !hasTimeOnDay(task, day))
    .sort((a, b) => TASK_STATUS_ORDER.indexOf(a.status) - TASK_STATUS_ORDER.indexOf(b.status) || (a.plannedStart < b.plannedStart ? -1 : 1));
  const chips = tasks.map((task) => {
    const overdue = isOverdue(task, today);
    const statusClass = statusRowClass(task);
    return `<span class="gantt-allday-chip${statusClass ? ` ${statusClass}` : ''}${overdue ? ' overdue' : ''}" style="--tlc-color:${projectColor(task.projectId)}"
        title="${esc(`${task.title}\n${planLabel(task)}${ganttTipStatus(task, overdue)}`)}">
        ${ganttStatusIcon(task, overdue)}<span class="gantt-allday-title">${esc(task.title)}</span>
        ${task.plannedStart === task.plannedEnd ? '' : `<span class="gantt-allday-range">${esc(ganttShortRange(task))}</span>`}
      </span>`;
  }).join('');
  return `
      <div class="gantt-allday">
        <span class="gantt-allday-label">終日</span>
        <div class="gantt-allday-list">${chips || '<span class="gantt-allday-empty">終日の予定はありません</span>'}</div>
      </div>`;
}

function ganttDayToolbarHtml(day, items) {
  const today = todayStr();
  const name = relativeDayName(day, today);
  const plannedMs = items.reduce((sum, item) => sum + (item.clipEnd - item.clipStart), 0);
  const dayCount = data.tasks.filter((task) => task.plannedStart && task.plannedStart <= day && day <= task.plannedEnd).length;
  return `
      <div class="tt-toolbar">
        <div class="tt-nav">
          <button class="btn-icon" data-action="gantt-day-shift" data-days="-1" title="前の日" aria-label="前の日">◀</button>
          <button class="btn-icon" data-action="gantt-day-shift" data-days="1" title="次の日" aria-label="次の日">▶</button>
          <div class="tt-range">
            ${name ? `<b class="tt-range-name">${name}</b>` : ''}
            <span class="tt-range-dates">${fmtDayJa(day)}</span>
          </div>
          <input class="tt-date-input" type="date" value="${esc(day)}" data-action-change="gantt-date" aria-label="表示する日付">
          <button class="btn" data-action="gantt-day-today"${day === today ? ' disabled' : ''}>今日</button>
        </div>
        <div class="tt-stats">
          ${ganttStatHtml('この日の予定', `${dayCount}<small>件</small>`)}
          ${ganttStatHtml('時刻指定の合計', plannedMs ? esc(fmtDur(plannedMs)) : '–')}
        </div>
        <div class="tt-view-tools">
          <div class="tt-seg" role="group" aria-label="拡大・縮小">
            <button type="button" class="tt-seg-btn" data-action="tl-zoom" data-delta="-1" title="縮小" aria-label="縮小"${ui.timelineZoom <= 0 ? ' disabled' : ''}>−</button>
            <button type="button" class="tt-seg-btn" data-action="tl-zoom" data-delta="1" title="拡大" aria-label="拡大"${ui.timelineZoom >= TIMELINE_HOUR_HEIGHTS.length - 1 ? ' disabled' : ''}>＋</button>
          </div>
          ${ganttViewSwitchHtml()}
        </div>
      </div>`;
}

// 1日表示: 時刻つきの予定を、タイムラインのカレンダーと同じ見た目で並べる
function renderGanttDay() {
  const now = Date.now();
  const day = ui.ganttDate;
  const dayStart = fromDateStr(day).getTime();
  const dayEnd = dayStart + MS_PER_DAY;
  const today = todayStr();
  const hourHeight = TIMELINE_HOUR_HEIGHTS[ui.timelineZoom] || TIMELINE_HOUR_HEIGHTS[1];
  const items = ganttDayItems(day);
  const blocks = layoutCalendarItems(items, (TIMELINE_MIN_BLOCK_PX / hourHeight) * MS_PER_HOUR)
    .map((item) => ganttPlanBlockHtml(item, day, dayStart, hourHeight)).join('');

  let extras = '';
  if (now >= dayStart && now < dayEnd) extras += `<div class="tlc-now" style="top:${dayPercent(now, dayStart)}%" aria-hidden="true"></div>`;
  const editing = ui.ganttEditing ? items.find((item) => item.id === ui.ganttEditing) : null;
  if (editing) {
    extras += calendarPopoverHtml('予定を編集', ganttPlanFormHtml(editing.task),
      dayPercent(editing.clipStart, dayStart), dayPercent(editing.clipEnd, dayStart), 0, 1);
  }
  if (ui.ganttDraft && ui.ganttDraft.start >= dayStart && ui.ganttDraft.start < dayEnd) extras += ganttDraftHtml(ui.ganttDraft, dayStart);

  // 最初に開いたときは、最初の予定(無ければ現在時刻の少し前か8時)から見せる
  const minutes = items.map((item) => (item.clipStart - dayStart) / MS_PER_MINUTE);
  if (now >= dayStart && now < dayEnd) minutes.push((now - dayStart) / MS_PER_MINUTE - 120);
  const defaultMinute = Math.max(0, Math.floor(((minutes.length ? Math.min(...minutes) : 8 * 60) - 30) / 60) * 60);
  const hours = Array.from({ length: 24 }, (_, hour) => `<div class="tlc-hour"><span>${hour}:00</span></div>`).join('');
  const date = fromDateStr(day);
  const labels = taskPickLabels();

  return `${taskPickListHtml(labels, now)}
    <div class="card tt-main gantt-main">
      ${ganttDayToolbarHtml(day, items)}
      ${ganttAllDayHtml(day, today)}
      <div class="tlc tlc-single gantt-day-cal" style="--tlc-hour:${hourHeight}px;--tlc-days:1">
        <div class="tlc-scroll" data-hour-height="${hourHeight}" data-default-minute="${defaultMinute}">
          <div class="tlc-head">
            <div class="tlc-corner" aria-hidden="true"></div>
            <div class="tlc-day-head${day === today ? ' is-today' : ''}">
              <span class="tlc-dow">${WEEKDAY_LABELS[date.getDay()]}</span>
              <span class="tlc-date">${date.getDate()}</span>
              <span class="tlc-day-total">${items.length ? `時刻指定 ${items.length}件` : '–'}</span>
            </div>
          </div>
          <div class="tlc-body">
            <div class="tlc-gutter" aria-hidden="true">${hours}</div>
            <div class="tlc-col${day === today ? ' is-today' : ''}" data-day="${esc(day)}" data-plan="1" data-action-pointer="tlc-create">${blocks}${extras}
            </div>
          </div>
        </div>
      </div>
      <p class="tt-hint">空いている時間をドラッグ(またはクリック)すると、タスクの予定を入れられます。予定はドラッグで移動、上下の端をドラッグで開始・終了を変えられます(5分刻み。Ctrl+Zで直前の変更を取り消し)。</p>
    </div>`;
}
