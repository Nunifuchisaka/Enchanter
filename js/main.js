'use strict';

// Enchanter: 経過時間の更新(ticker)と起動処理(init)

/* ---------- ticker ---------- */

// PCのスリープ検知用: 前回の更新時刻と、その後にブラウザがタブを凍結したか(凍結はスリープではない)
let lastTickAt = Date.now();
let frozenSinceTick = false;
document.addEventListener('freeze', () => { frozenSinceTick = true; });

// 計測中の経過時間と、止め忘れ警告の表示を1秒ごとに更新する
setInterval(() => {
  const now = Date.now();
  const previousTick = lastTickAt;
  const frozen = frozenSinceTick;
  lastTickAt = now;
  frozenSinceTick = false;
  // 編集中に画面全体を描き直すと入力途中の内容が消えるので、そのときは確認のバナーだけを出す
  if (noteTickGap(previousTick, now, frozen)) {
    if (isUserBusy()) refreshSleepBanner();
    else renderAll();
  }
  document.querySelectorAll('[data-warning-since]').forEach((element) => {
    element.hidden = now - Number(element.dataset.warningSince) < LONG_TIMER_WARNING_MS;
  });
  // data-live-scaleは、同時に計測中の記録が複数ある合計(タイムラインの日・週の合計)を進める倍率
  document.querySelectorAll('[data-live-since]').forEach((element) => {
    element.textContent = fmtClock((now - Number(element.dataset.liveSince)) * (Number(element.dataset.liveScale) || 1));
  });
  tickTimeline(now);
  updateDocumentTitle(now);
}, 1000);

// CLIなど他の場所での変更を定期的に取り込む
setInterval(checkExternalChange, EXTERNAL_CHANGE_CHECK_MS);

// デスクトップ通知(オンのときだけ)を1分ごとに確認する
setInterval(() => checkNotifications(), MS_PER_MINUTE);

/* ---------- init ---------- */

async function init() {
  const view = document.getElementById('view');
  if (location.protocol === 'file:') {
    view.innerHTML = `
      <div class="card">
        <h2>⚠ サーバー経由で開いてください</h2>
        <p>このバージョンはデータをローカルファイルに保存するため、サーバーの起動が必要です。</p>
        <p style="margin-top:8px">
          <code>start.cmd</code> をダブルクリック(または <code>node server.js</code> を実行)して、
          <a href="http://localhost:8787">http://localhost:8787</a> を開いてください。<br>
          Dockerの場合は <code>docker compose up -d</code> で起動できます。
        </p>
      </div>`;
    return;
  }
  try {
    data = await loadFromServer();
  } catch (error) {
    console.error('データの読み込みに失敗しました', error);
    view.innerHTML = `
      <div class="card">
        <h2>⚠ データを読み込めませんでした</h2>
        <p>サーバー(server.js)との通信に失敗しました。ページを再読み込みしてください。</p>
      </div>`;
    return;
  }
  migrateFromLocalStorage();
  if (promoteStartedTasks()) save();
  try {
    ui.googleStatus = await fetchGoogleStatus();
  } catch (error) {
    console.error('Google連携状態の取得に失敗しました', error);
  }
  applyHash();
  const params = new URLSearchParams(location.search);
  if (params.has('google')) {
    ui.tab = 'manage';
    history.replaceState(null, '', location.pathname);
  }
  renderAll();
  // データの読み込みに成功した後だけ確認する(読み込み前に足すと空データで上書きしてしまう)
  checkInbox();
  checkNotifications();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkInbox();
  });
}

init();
