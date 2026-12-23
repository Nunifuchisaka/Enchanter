'use strict';

// Enchanter: 管理タブの描画

/* ----- 管理タブ ----- */

// クライアント・カテゴリの名前編集フォーム(名前だけを編集する)
function renameItemForm(submitAction, id, name) {
  return `
    <li class="manage-item">
      <form class="edit-form" data-action-submit="${submitAction}" data-id="${esc(id)}">
        <input type="text" name="name" value="${esc(name)}" required>
        <button class="btn btn-primary" type="submit">保存</button>
        <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
      </form>
    </li>`;
}

// 一覧行の編集・削除ボタン。keyは data-action の接尾辞(client など)、kindは表示名(クライアント など)
function manageItemButtons(kind, key, id, name) {
  return `
    <button class="btn-icon" data-action="edit-${key}" data-id="${esc(id)}" title="${kind}を編集" aria-label="${esc(name)}を編集">✎</button>
    <button class="btn-icon danger" data-action="del-${key}" data-id="${esc(id)}" title="${kind}を削除" aria-label="${esc(name)}を削除">🗑</button>`;
}

function manageClientItem(client) {
  if (ui.editingClient === client.id) return renameItemForm('save-client', client.id, client.name);
  const projectCount = data.projects.filter((project) => project.clientId === client.id).length;
  return `
    <li class="manage-item">
      <span class="name">${esc(client.name)}</span>
      <span class="sub">${projectCount} プロジェクト</span>
      ${manageItemButtons('クライアント', 'client', client.id, client.name)}
    </li>`;
}

function manageCategoryItem(category) {
  if (ui.editingCategory === category.id) return renameItemForm('save-category', category.id, category.name);
  const taskCount = data.tasks.filter((task) => task.categoryId === category.id).length;
  return `
    <li class="manage-item">
      <span class="name">${esc(category.name)}</span>
      <span class="sub">${taskCount} タスク</span>
      ${manageItemButtons('カテゴリ', 'category', category.id, category.name)}
    </li>`;
}

function manageProjectItem(project) {
  if (ui.editingProject === project.id) {
    return `
      <li class="manage-item">
        <form class="edit-form" data-action-submit="save-project" data-id="${esc(project.id)}">
          <input type="text" name="name" value="${esc(project.name)}" required>
          <input type="text" name="customId" value="${esc(project.customId || '')}" placeholder="ID(任意)">
          <select name="clientId">${clientOptionsInRegistrationOrder(project.clientId)}</select>
          <input type="color" name="color" value="${esc(project.color)}" title="カラー">
          <button class="btn btn-primary" type="submit">保存</button>
          <button class="btn" type="button" data-action="cancel-edit">キャンセル</button>
        </form>
      </li>`;
  }
  const client = clientById(project.clientId);
  const taskCount = data.tasks.filter((task) => task.projectId === project.id).length;
  return `
    <li class="manage-item">
      <span class="chip-dot" style="background:${esc(project.color)}"></span>
      <span class="name">${esc(project.name)}</span>
      ${project.customId ? `<span class="chip">${esc(project.customId)}</span>` : ''}
      <span class="sub">${client ? esc(client.name) : 'クライアントなし'} ・ ${taskCount} タスク</span>
      ${manageItemButtons('プロジェクト', 'project', project.id, project.name)}
    </li>`;
}

function manageGoogleCard() {
  const status = ui.googleStatus;
  let statusHtml;
  let actionHtml;
  let noteHtml = '';
  if (!status.configured) {
    statusHtml = '<span class="sub">data/google-credentials.json が未設定です</span>';
    actionHtml = '';
  } else if (!status.connected && status.expired) {
    statusHtml = '<span class="sub">連携が切れました(Googleの承認の期限切れ)。もう一度「連携する」を押してください。</span>';
    noteHtml = '<p class="sub">OAuth同意画面の公開ステータスが「テスト」のままだと、承認は7日で切れます。Google Cloud コンソールで「本番環境」に切り替えると切れなくなります。</p>';
    actionHtml = '<button class="btn btn-primary" data-action="google-connect">連携する</button>';
  } else if (!status.connected) {
    statusHtml = '<span class="sub">未連携</span>';
    actionHtml = '<button class="btn btn-primary" data-action="google-connect">連携する</button>';
  } else {
    statusHtml = '<span class="sub">連携済み</span>';
    actionHtml = '<button class="btn" data-action="google-disconnect">連携を解除</button>';
  }
  return `
    <div class="card" id="google-card">
      <h2>🗓️ Googleカレンダー連携</h2>
      <p>${statusHtml}</p>
      ${noteHtml}
      ${actionHtml}
      ${manageGoogleSyncFailuresHtml()}
    </div>`;
}

// 同期の結果を受けて、管理タブを表示中なら連携カードだけを描き直す(画面全体を描き直すと入力中のフォームを消してしまうため)
function renderGoogleCard() {
  const card = document.getElementById('google-card');
  if (card) card.outerHTML = manageGoogleCard();
}

// 同期に失敗した作業記録の一覧。連携中なら再試行できる
function manageGoogleSyncFailuresHtml() {
  const failures = ui.googleSyncFailures;
  if (!failures.length) return '';
  const items = failures.map((failure) => {
    const entry = entryById(failure.entryId);
    const task = entry ? taskById(entry.taskId) : null;
    const label = entry ? `${task ? task.title : '(削除済みタスク)'} ${fmtTime(entry.start)}〜${entry.end === null ? '' : fmtTime(entry.end)}` : '(削除済みの記録)';
    return `<li>${esc(label)} <span class="sub">${esc(failure.error)}</span></li>`;
  }).join('');
  return `
      <div class="sync-failures" role="alert">
        <p>⚠ カレンダーへの同期に失敗した作業記録が${failures.length}件あります</p>
        <ul>${items}</ul>
        ${ui.googleStatus.connected ? '<button class="btn" data-action="google-retry-sync">再試行</button>' : ''}
        <button class="btn btn-quiet" data-action="google-dismiss-sync-failures">通知を消す</button>
      </div>`;
}

function manageBackupCard() {
  return `
    <div class="card">
      <h2>💾 バックアップ</h2>
      <p class="backup-note">全データ(クライアント・プロジェクト・カテゴリ・タスク・作業記録)をJSONで書き出し/読み込みできます。「インポート(全置き換え)」は現在のデータを全て置き換えます。「追加インポート」は今のデータを残したまま、ファイル内のまだ無い項目(idで判定)だけを追加します。</p>
      <p class="backup-note">「画像も含めてエクスポート」は、画像候補の画像そのものもファイルに入れます(別のPCへ移すとき用。画像の分だけ大きくなります)。このファイルをインポートすると画像も復元します。</p>
      <p class="backup-note">自動バックアップ：各日の最初の保存前データをサーバーのデータフォルダー内の backups/enchanter-日付.json に保持します。復元はそのファイルをインポートしてください。90日を過ぎたものは自動で削除します(新しい7件は残します。日数は環境変数 BACKUP_KEEP_DAYS で変更、0で無期限)。</p>
      <div class="backup-actions">
        <button class="btn" data-action="export-backup">⬇ エクスポート</button>
        <button class="btn" data-action="export-backup-images">⬇ 画像も含めてエクスポート</button>
        <label class="btn file-btn" role="button" tabindex="0">⬆ インポート(全置き換え)<input type="file" accept=".json,application/json" data-action-change="import-backup" hidden></label>
        <label class="btn file-btn" role="button" tabindex="0">➕ 追加インポート<input type="file" accept=".json,application/json" data-action-change="merge-import" hidden></label>
      </div>
    </div>`;
}

function manageNotifyCard() {
  const state = notificationState();
  const status = {
    unsupported: 'このブラウザは通知に対応していません。',
    denied: 'ブラウザの設定で通知がブロックされています。アドレスバーのサイト情報から通知を許可すると、オンにできます。',
    on: '通知はオンです(このブラウザだけの設定です)。',
    off: '通知はオフです。',
  }[state];
  const buttons = state === 'on'
    ? '<button class="btn" data-action="notify-test">テスト通知</button><button class="btn" data-action="notify-disable">オフにする</button>'
    : state === 'off' ? '<button class="btn btn-primary" data-action="notify-enable">通知をオンにする</button>' : '';
  return `
    <div class="card">
      <h2>🔔 デスクトップ通知</h2>
      <p class="backup-note">画面を開いている間、計測が${LONG_TIMER_WARNING_MS / MS_PER_HOUR}時間を超えたとき(止め忘れ)、${NOTIFY_DUE_HOUR}時を過ぎて今日締め切りのタスクがあるとき、${NOTIFY_REPEAT_HOUR}時を過ぎて今回分(今日・今週・今月)が今日までの恒常タスクが済んでいないときに、デスクトップに通知します(それぞれ1日1回)。</p>
      <p class="backup-note">${status}</p>
      ${buttons ? `<div class="backup-actions">${buttons}</div>` : ''}
    </div>`;
}

function manageShortcutCard() {
  return `
    <div class="card">
      <h2>⌨️ キーボードショートカット</h2>
      <ul class="shortcut-list">
        <li><kbd>1</kbd>〜<kbd>6</kbd> タブ切替(Todo / カンバン / タイムライン / ガント / 集計 / 管理)</li>
        <li><kbd>N</kbd> 新しいタスクを追加(Todoタブのタスク名入力へ)</li>
        <li><kbd>Esc</kbd> 編集をキャンセル</li>
      </ul>
    </div>`;
}

// ゴミ箱。削除したタスク・作業記録を新しい順に並べ、1件ずつ戻せる
function manageTrashCard() {
  const items = data.trash || [];
  const rows = items.map((item) => {
    const when = `${fmtShortDate(toDateStr(new Date(item.deletedAt)))} ${fmtTime(item.deletedAt)}`;
    const entryTask = (entry) => taskById(entry.taskId) || item.tasks.find((task) => task.id === entry.taskId);
    const label = item.tasks.length
      ? item.tasks.map((task) => task.title).join('、')
      : `作業記録(${[...new Set(item.entries.map((entry) => (entryTask(entry) || {}).title || '削除済みタスク'))].join('、')})`;
    const detail = item.entries.length ? `作業記録 ${item.entries.length} 件` : '';
    return `<li class="trash-item">
        <span class="trash-when">${esc(when)}</span>
        <span class="trash-label">${esc(label)}${detail ? ` <small>${esc(detail)}</small>` : ''}</span>
        <button class="btn" data-action="restore-trash" data-id="${esc(item.id)}">戻す</button>
      </li>`;
  }).join('');
  return `
      <div class="card">
        <h2>🗑 ゴミ箱</h2>
        <p class="task-meta">削除したタスク・作業記録は${TRASH_KEEP_DAYS}日間(最大${TRASH_MAX_ITEMS}件)ここに残り、ページを開き直しても戻せます。</p>
        <ul class="manage-list trash-list">${rows || '<li class="empty">ゴミ箱は空です</li>'}</ul>
      </div>`;
}

function renderManage() {
  return `
    <div class="manage-grid">
      <div class="card">
        <h2>👤 クライアント</h2>
        <form class="add-form" data-action-submit="add-client" style="margin-bottom:12px">
          <input type="text" name="name" placeholder="クライアント名..." required autocomplete="off">
          <button class="btn btn-primary" type="submit">追加</button>
        </form>
        <ul class="manage-list">
          ${data.clients.length ? data.clients.map(manageClientItem).join('') : '<li class="empty">クライアントがありません</li>'}
        </ul>
      </div>
      <div class="card">
        <h2>📁 プロジェクト</h2>
        <form class="add-form" data-action-submit="add-project" style="margin-bottom:12px">
          <input type="text" name="name" placeholder="プロジェクト名..." required autocomplete="off">
          <input type="text" name="customId" placeholder="ID(任意)" autocomplete="off">
          <select name="clientId">${clientOptionsInRegistrationOrder('')}</select>
          <button class="btn btn-primary" type="submit">追加</button>
        </form>
        <ul class="manage-list">
          ${data.projects.length ? data.projects.map(manageProjectItem).join('') : '<li class="empty">プロジェクトがありません</li>'}
        </ul>
      </div>
      <div class="card">
        <h2>📂 カテゴリ</h2>
        <form class="add-form" data-action-submit="add-category" style="margin-bottom:12px">
          <input type="text" name="name" placeholder="カテゴリ名..." required autocomplete="off">
          <button class="btn btn-primary" type="submit">追加</button>
        </form>
        <ul class="manage-list">
          ${data.categories.length ? data.categories.map(manageCategoryItem).join('') : '<li class="empty">カテゴリがありません</li>'}
        </ul>
      </div>
      ${manageGoogleCard()}
      ${manageBackupCard()}
      ${manageTrashCard()}
      ${manageNotifyCard()}
      ${manageShortcutCard()}
    </div>`;
}
