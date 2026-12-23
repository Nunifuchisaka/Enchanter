'use strict';

// Enchanter: デスクトップ通知(計測の止め忘れ・今日締め切りのタスク・未済の恒常タスク)。
// 通知はこのブラウザだけの設定で、オン/オフと出した通知の記録をlocalStorageに持つ

const NOTIFY_PREFS_KEY = 'enchanter-notify';
// この時刻(時)を過ぎたら、その日1回だけ通知する
const NOTIFY_DUE_HOUR = 9;
const NOTIFY_REPEAT_HOUR = 17;
const NOTIFY_TITLES_SHOWN = 3;

function notifyPrefs() {
  try {
    const stored = JSON.parse(localStorage.getItem(NOTIFY_PREFS_KEY) || '{}');
    return {
      enabled: stored.enabled === true,
      sent: stored.sent && typeof stored.sent === 'object' && !Array.isArray(stored.sent) ? stored.sent : {},
    };
  } catch {
    return { enabled: false, sent: {} };
  }
}

function saveNotifyPrefs(prefs) {
  try {
    localStorage.setItem(NOTIFY_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 保存できなくても通知自体は出せる
  }
}

// 'unsupported' / 'denied'(ブラウザでブロック) / 'on' / 'off'
function notificationState() {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.permission === 'granted' && notifyPrefs().enabled ? 'on' : 'off';
}

// 恒常的なタスクの今回分の周期が今日で終わるか(毎日は毎日、毎週は日曜、毎月は月末)
function repeatPeriodEndsToday(repeat, today) {
  const tomorrow = fromDateStr(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return repeatPeriodStart(repeat, toDateStr(tomorrow)) !== repeatPeriodStart(repeat, today);
}

function titleList(tasks) {
  const titles = tasks.slice(0, NOTIFY_TITLES_SHOWN).map((task) => `・${task.title}`);
  if (tasks.length > NOTIFY_TITLES_SHOWN) titles.push(`ほか${tasks.length - NOTIFY_TITLES_SHOWN}件`);
  return titles.join('\n');
}

// 今の時点で出すべき、まだ出していない通知 [{ key, title, body }]。sentは出した通知のキー→日付
function pendingNotifications(now, sent) {
  const today = toDateStr(new Date(now));
  const hour = new Date(now).getHours();
  const list = [];
  runningEntries().forEach((entry) => {
    const key = `long:${entry.id}`;
    if (now - entry.start < LONG_TIMER_WARNING_MS || sent[key]) return;
    const task = taskById(entry.taskId);
    list.push({
      key,
      title: '計測を止め忘れていませんか?',
      body: `「${task ? task.title : '(削除済みタスク)'}」の計測が${Math.floor((now - entry.start) / MS_PER_HOUR)}時間を超えています。`,
    });
  });
  if (hour >= NOTIFY_DUE_HOUR && !sent[`due:${today}`]) {
    const due = data.tasks.filter((task) => !task.repeat && task.status !== 'done' && task.plannedEnd === today);
    if (due.length) list.push({ key: `due:${today}`, title: `今日締め切りのタスクが${due.length}件あります`, body: titleList(due) });
  }
  if (hour >= NOTIFY_REPEAT_HOUR && !sent[`repeat:${today}`]) {
    const left = data.tasks.filter((task) => task.repeat && task.status !== 'done' &&
      !isRepeatDoneNow(task, today) && repeatPeriodEndsToday(task.repeat, today));
    if (left.length) list.push({ key: `repeat:${today}`, title: `まだ済んでいない恒常タスクが${left.length}件あります`, body: titleList(left) });
  }
  return list;
}

function showNotification(title, body, tag) {
  try {
    const notification = new Notification(title, { body, tag });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch (error) {
    console.error('通知を表示できませんでした', error);
  }
}

// 出すべき通知を出して記録する。2日より前の記録は捨てる。出した件数を返す
function checkNotifications(now = Date.now()) {
  if (notificationState() !== 'on') return 0;
  const prefs = notifyPrefs();
  const pending = pendingNotifications(now, prefs.sent);
  const today = toDateStr(new Date(now));
  const keepFrom = toDateStr(new Date(now - 2 * MS_PER_DAY));
  const sent = Object.fromEntries(Object.entries(prefs.sent).filter(([, day]) => typeof day === 'string' && day >= keepFrom));
  pending.forEach((item) => {
    showNotification(item.title, item.body, item.key);
    sent[item.key] = today;
  });
  saveNotifyPrefs({ enabled: prefs.enabled, sent });
  return pending.length;
}

// 通知をオンにする(必要ならブラウザに許可を求める)。オンにできたらtrue
async function enableNotifications() {
  if (typeof Notification === 'undefined') return false;
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') return false;
  saveNotifyPrefs({ ...notifyPrefs(), enabled: true });
  return true;
}

function disableNotifications() {
  saveNotifyPrefs({ ...notifyPrefs(), enabled: false });
}
