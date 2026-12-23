'use strict';

/* ============================================================
 * Enchanter - ローカルサーバー
 * 静的ファイル(index.html・js/・css/)の配信と、データのJSONファイル保存を行う。
 * 依存パッケージなし。`node server.js` で起動。
 * ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { fileURLToPath } = require('url');
// テストはvm上でこのファイルを実行するため、相対パスではなく__dirname基準で読み込む
const { createStore, sanitizeData, safeLinkUrl, readJsonSafe, writeJsonAtomic, IMAGE_TYPES } = require(path.join(__dirname, 'store.js'));

// ---- 設定 ----
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_BODY = 20 * 1024 * 1024;
// 秘書(Claude)が置くタスクの受信箱。直下の*.jsonをアプリが開いたときに追加取り込みし、済んだものは下のフォルダーへ移す
const INBOX_DIR = process.env.INBOX_DIR || path.join(__dirname, 'imports');
const INBOX_DONE_DIR = path.join(INBOX_DIR, '取り込み済み');
const INBOX_NAME_RE = /^[^\\/:*?"<>|]+\.json$/;
const MAX_INBOX_FILE = 2 * 1024 * 1024;
const store = createStore(DATA_DIR);
const { writeData } = store;


const STATIC_ROUTES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
};
// js/・css/直下のファイルだけを配信する。名前を英小文字・数字・ハイフンに限定してパストラバーサルを防ぐ
const ASSET_RE = /^\/(js|css)\/[a-z0-9-]+\.\1$/;
const ASSET_TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };

function staticRouteFor(pathname) {
  if (STATIC_ROUTES[pathname]) return STATIC_ROUTES[pathname];
  const match = ASSET_RE.exec(pathname);
  return match ? { file: pathname.slice(1), type: ASSET_TYPES[match[1]] } : null;
}


// ---- HTTP ヘルパー ----

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function sendInternalError(res, error) {
  console.error('リクエストの処理中にエラーが発生しました', error);
  if (!res.headersSent) sendJson(res, 500, { error: '内部エラーが発生しました' });
  else res.end();
}

function sendNoContent(res) {
  res.writeHead(204);
  res.end();
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function sendMethodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow });
  res.end();
}

// 許可されていないHTTPメソッドには405を返し、falseを返す
function allowMethod(req, res, method) {
  if (req.method === method) return true;
  sendMethodNotAllowed(res, method);
  return false;
}

// カスタムヘッダーの付与を必須にすることで、あらゆるメソッドでCORSプリフライトを
// 発生させる。このサーバーはプリフライト(OPTIONS)に応答しないため、外部サイトから
// ブラウザ経由で状態変更系エンドポイントを叩く(CSRF)ことができなくなる。
const CSRF_HEADER = 'x-requested-with';
const CSRF_VALUE = 'enchanter';

function requireCsrfHeader(req, res) {
  if (req.headers[CSRF_HEADER] !== CSRF_VALUE) {
    sendJson(res, 400, { error: '不正なリクエストです' });
    return false;
  }
  return true;
}

// リクエストボディをバイト列として読み切ってから onEnd に渡す。
// limit(既定 MAX_BODY)を超えた場合は413を返して接続を切り、onEnd は呼ばない。
function readBodyBuffer(req, res, onEnd, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > limit) {
      aborted = true;
      sendJson(res, 413, { error: 'データが大きすぎます' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!aborted) onEnd(Buffer.concat(chunks));
  });
}

// リクエストボディを文字列として読み切ってから onEnd に渡す(limitはreadBodyBufferと同じ)。
function readBody(req, res, onEnd, limit = MAX_BODY) {
  // チャンク境界で多バイト文字が割れるため、バイト列を結合してから文字列にする
  readBodyBuffer(req, res, (buffer) => onEnd(buffer.toString('utf8')), limit);
}

// JSONとして読めて、かつオブジェクトであること(配列やnullは不可)を確認する
function parseJsonObject(text) {
  const value = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('JSONオブジェクトではありません');
  }
  return value;
}

// ---- データAPI ----

// ブラウザは読み込み時のリビジョンをIf-Matchで送る。CLIなど別の場所でファイルが
// 更新されていたら409を返し、ブラウザ側で最新を読み直させる(古い全体データでの上書きを防ぐ)
const REVISION_HEADER = 'X-Data-Revision';

function handleGetData(res) {
  const { data, revision } = store.readDataWithRevision();
  sendJson(res, 200, data, { [REVISION_HEADER]: revision });
}

function handlePutData(req, res) {
  if (!requireCsrfHeader(req, res)) return;
  readBody(req, res, (body) => {
    let payload;
    try {
      payload = parseJsonObject(body);
    } catch {
      sendJson(res, 400, { error: '不正なJSONです' });
      return;
    }
    const expected = req.headers['if-match'];
    const current = store.currentRevision();
    if (expected && expected !== current) {
      sendJson(res, 409, { error: '他の場所でデータが更新されています' }, { [REVISION_HEADER]: current });
      return;
    }
    // readBodyのコールバックは非同期なので、ここで投げた例外はcreateServer側では捕まらずプロセスが落ちる。
    // 形の崩れたペイロード(tasksが配列でない等)はsanitizeDataで例外になるため、必ずここで捕まえる
    let revision;
    try {
      revision = writeData(payload);
    } catch (error) {
      console.error('データの保存に失敗しました', error);
      sendJson(res, 400, { error: '不正なデータです' });
      return;
    }
    res.writeHead(204, { [REVISION_HEADER]: revision });
    res.end();
  });
}

// ---- 画像候補 ----

// 画像の本体をそのまま受け取り、data/images/に保存してファイル名を返す。
// 形式は中身で判定し、表示できる画像(PNG/JPEG/GIF/WebP/AVIF)以外は受け付けない
function handleUploadImage(req, res) {
  readBodyBuffer(req, res, (buffer) => {
    try {
      const file = store.saveImage(buffer);
      if (!file) {
        sendJson(res, 415, { error: 'PNG・JPEG・GIF・WebP・AVIFの画像だけを追加できます' });
        return;
      }
      sendJson(res, 201, { file });
    } catch (error) {
      sendInternalError(res, error);
    }
  });
}

// ファイル名は採番した形式だけを受け付ける。内容を推測して別の形式として扱わせない(nosniff)・
// 画像を直接開いてもスクリプトなどを動かさない(CSP)。同じ名前の中身は変わらないので長くキャッシュさせる
function handleGetImage(file, res) {
  const full = store.imagePath(file);
  if (!full) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  fs.readFile(full, (error, buffer) => {
    if (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(error.code === 'ENOENT' ? 'Not Found' : 'Internal Server Error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': IMAGE_TYPES[file.split('.').pop()],
      'Content-Length': buffer.length,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
    res.end(buffer);
  });
}

// ---- Google カレンダー連携 ----
const GOOGLE_CREDENTIALS_FILE = path.join(DATA_DIR, 'google-credentials.json');
const GOOGLE_TOKEN_FILE = path.join(DATA_DIR, 'google-token.json');
const GOOGLE_SYNC_MAP_FILE = path.join(DATA_DIR, 'google-sync-map.json');
// Googleが更新を拒否して連携が切れたときに残す記録(画面で「連携切れ」を出すため)。連携し直し・解除で消す
const GOOGLE_TOKEN_EXPIRED_FILE = path.join(DATA_DIR, 'google-token-expired.json');
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const OAUTH_REDIRECT_PATH = '/oauth/callback';
const OAUTH_REDIRECT_URI = `http://localhost:${PORT}${OAUTH_REDIRECT_PATH}`;
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
// アクセストークンの期限がこの時間以内に迫ったら、更新してから使う
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
// 認可開始時に発行し、コールバックで一致を確認する(OAuthのstate検証)
let pendingOAuthState = null;
// 連携切れの記録ファイルを書けなかったときの代わり(このプロセスが動いている間だけ「連携切れ」を案内する)
let googleTokenExpiredUnrecorded = false;

function getGoogleCredentials() {
  return readJsonSafe(GOOGLE_CREDENTIALS_FILE, null);
}

function getGoogleToken() {
  return readJsonSafe(GOOGLE_TOKEN_FILE, null);
}

// 連携トークンを削除する(既に無い場合は何もしない)
function deleteGoogleToken() {
  try { fs.unlinkSync(GOOGLE_TOKEN_FILE); } catch { /* 既に未連携なら無視 */ }
}

// 連携が切れた記録を消す(連携し直し・解除のとき。既に無ければ何もしない)
function clearGoogleTokenExpired() {
  googleTokenExpiredUnrecorded = false;
  try { fs.unlinkSync(GOOGLE_TOKEN_EXPIRED_FILE); } catch { /* 記録が無ければ無視 */ }
}

// トークンが無く、失効の記録が残っている(利用者に連携し直しを促す状態)
function isGoogleTokenExpired() {
  return !getGoogleToken() && (googleTokenExpiredUnrecorded || fs.existsSync(GOOGLE_TOKEN_EXPIRED_FILE));
}

// Googleのトークンエンドポイントへ POST する。失敗時は label 付きのエラーを投げる
async function requestGoogleToken(params, label) {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  if (!response.ok) throw Object.assign(new Error(`${label}: ${response.status}`), { status: response.status });
  return response.json();
}

// アクセストークンが有効ならそのまま返し、期限切れ間近なら refresh_token で更新する。
// 未連携、またはGoogleが更新を拒否した(refresh_tokenの失効など)ときは null(呼び出し側は「未連携」として扱う)。
// 通信エラーなど一時的な失敗ではトークンを消さずに例外を投げる(1回の失敗で以後の同期がすべて止まらないように)。
async function getValidAccessToken() {
  const creds = getGoogleCredentials();
  const token = getGoogleToken();
  if (!creds || !token) return null;
  if (token.expiry - Date.now() > TOKEN_REFRESH_MARGIN_MS) return token.access_token;

  try {
    const tokenResponse = await requestGoogleToken({
      refresh_token: token.refresh_token,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      grant_type: 'refresh_token',
    }, 'refresh failed');
    const updated = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token || token.refresh_token,
      expiry: Date.now() + tokenResponse.expires_in * 1000,
    };
    writeJsonAtomic(GOOGLE_TOKEN_FILE, updated);
    return updated.access_token;
  } catch (error) {
    console.error('Googleアクセストークンの更新に失敗しました', error);
    if (error.status !== 400 && error.status !== 401) throw error;
    deleteGoogleToken();
    // 記録は「連携切れ」の案内用。書き込みに失敗しても同期は502にせず、通常の409(連携切れ)として返す
    try {
      writeJsonAtomic(GOOGLE_TOKEN_EXPIRED_FILE, { expiredAt: Date.now() });
    } catch (writeError) {
      console.error('Google連携切れの記録に失敗しました', writeError);
      googleTokenExpiredUnrecorded = true;
    }
    return null;
  }
}

// エントリ1件をGoogleカレンダーの予定として作成、または既存の予定を更新する。
// entryId→googleイベントIDの対応はGOOGLE_SYNC_MAP_FILEに保持し、再同期時の重複作成を防ぐ。
async function upsertCalendarEvent(accessToken, { entryId, title, project, start, end }) {
  const syncMap = readJsonSafe(GOOGLE_SYNC_MAP_FILE, {});
  const event = {
    summary: title,
    description: project ? `プロジェクト: ${project}` : undefined,
    start: { dateTime: new Date(start).toISOString(), timeZone: TIMEZONE },
    end: { dateTime: new Date(end).toISOString(), timeZone: TIMEZONE },
  };
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  const existingEventId = Object.hasOwn(syncMap, entryId) ? syncMap[entryId] : null;
  if (existingEventId) {
    const response = await fetch(`${GOOGLE_EVENTS_URL}/${existingEventId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(event),
    });
    if (response.ok) {
      const updatedEvent = await response.json();
      return updatedEvent.id;
    }
    // カレンダー側で予定が削除済み(404/410)の場合は下の新規作成にフォールバックする
    if (response.status !== 404 && response.status !== 410) {
      throw new Error(`calendar update failed: ${response.status}`);
    }
  }

  const response = await fetch(GOOGLE_EVENTS_URL, { method: 'POST', headers, body: JSON.stringify(event) });
  if (!response.ok) throw new Error(`calendar create failed: ${response.status}`);
  const createdEvent = await response.json();
  // 通信の間に他の操作が対応表を書き換えていても消さないよう、書く直前に読み直して1件だけ足す
  const latestMap = readJsonSafe(GOOGLE_SYNC_MAP_FILE, {});
  latestMap[entryId] = createdEvent.id;
  writeJsonAtomic(GOOGLE_SYNC_MAP_FILE, latestMap);
  return createdEvent.id;
}

// 削除された作業記録に対応するGoogleカレンダーの予定を削除し、対応表からも外す。
// 対応表に無いエントリ(未同期・計測中)は無視する。カレンダー側で削除済み(404/410)なら成功扱い。
// 対応表から外しておくことで、取り消し(undo)で戻した記録の再同期は新規作成になる
async function deleteCalendarEvents(accessToken, entryIds) {
  const syncMap = readJsonSafe(GOOGLE_SYNC_MAP_FILE, {});
  let deleted = 0;
  let failed = 0;
  const removed = new Map();
  for (const entryId of entryIds) {
    const eventId = Object.hasOwn(syncMap, entryId) ? syncMap[entryId] : null;
    if (!eventId) continue;
    const response = await fetch(`${GOOGLE_EVENTS_URL}/${eventId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (response.ok || response.status === 404 || response.status === 410) {
      removed.set(entryId, eventId);
      deleted++;
    } else {
      console.error(`Googleカレンダーの予定削除に失敗しました: ${response.status}`);
      failed++;
    }
  }
  if (removed.size > 0) {
    // 書く直前に読み直し、消した予定を指したままの対応だけを外す(その間に作り直された対応は残す)
    const latestMap = readJsonSafe(GOOGLE_SYNC_MAP_FILE, {});
    removed.forEach((eventId, entryId) => {
      if (Object.hasOwn(latestMap, entryId) && latestMap[entryId] === eventId) delete latestMap[entryId];
    });
    writeJsonAtomic(GOOGLE_SYNC_MAP_FILE, latestMap);
  }
  return { deleted, failed };
}

async function handleOAuthCallback(url, res) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const creds = getGoogleCredentials();
  if (!code || !state || !creds || state !== pendingOAuthState) {
    redirect(res, '/?google=error');
    return;
  }
  pendingOAuthState = null;
  try {
    const tokenResponse = await requestGoogleToken({
      code,
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      redirect_uri: OAUTH_REDIRECT_URI,
      grant_type: 'authorization_code',
    }, 'token exchange failed');
    const existing = getGoogleToken();
    writeJsonAtomic(GOOGLE_TOKEN_FILE, {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token || (existing && existing.refresh_token),
      expiry: Date.now() + tokenResponse.expires_in * 1000,
    });
    clearGoogleTokenExpired();
    redirect(res, '/?google=connected');
  } catch (error) {
    console.error('Google OAuth トークン取得に失敗しました', error);
    redirect(res, '/?google=error');
  }
}

// カレンダーへの操作(作成・更新・削除)は届いた順に1つずつ行う。削除の直後に取り消して再同期しても、
// 削除と対応表の更新が終わってから作り直すので、予定が消えたり二重にできたりしない
let calendarQueue = Promise.resolve();
function enqueueCalendarTask(task) {
  const run = calendarQueue.then(task, task);
  calendarQueue = run.catch(() => {});
  return run;
}

async function handleSyncEntry(payload, res) {
  const { entryId, title, project, start, end } = payload;
  if (!entryId || !title || !Number.isFinite(start) || !Number.isFinite(end)) {
    sendJson(res, 400, { error: '不正なリクエストです' });
    return;
  }
  try {
    const accessToken = await getValidAccessToken();
    if (!accessToken) {
      sendJson(res, 409, { error: 'Google未連携です', expired: isGoogleTokenExpired() });
      return;
    }
    const eventId = await enqueueCalendarTask(() => upsertCalendarEvent(accessToken, { entryId, title, project, start, end }));
    sendJson(res, 200, { ok: true, eventId });
  } catch (error) {
    console.error('Googleカレンダー同期に失敗しました', error);
    sendJson(res, 502, { error: '同期に失敗しました' });
  }
}

async function handleDeleteEntries(payload, res) {
  const { entryIds } = payload;
  if (!Array.isArray(entryIds) || !entryIds.every((id) => typeof id === 'string' && id !== '')) {
    sendJson(res, 400, { error: '不正なリクエストです' });
    return;
  }
  try {
    const accessToken = await getValidAccessToken();
    if (!accessToken) {
      sendJson(res, 409, { error: 'Google未連携です' });
      return;
    }
    const result = await enqueueCalendarTask(() => deleteCalendarEvents(accessToken, entryIds));
    sendJson(res, result.failed > 0 ? 502 : 200, { ok: result.failed === 0, ...result });
  } catch (error) {
    console.error('Googleカレンダーの予定削除に失敗しました', error);
    sendJson(res, 502, { error: '予定の削除に失敗しました' });
  }
}

function handleGoogleStatus(res) {
  sendJson(res, 200, { configured: !!getGoogleCredentials(), connected: !!getGoogleToken(), expired: isGoogleTokenExpired() });
}

function handleGoogleAuthUrl(res) {
  const creds = getGoogleCredentials();
  if (!creds) {
    sendJson(res, 400, { error: 'data/google-credentials.json が見つかりません' });
    return;
  }
  pendingOAuthState = crypto.randomBytes(16).toString('hex');
  const params = new URLSearchParams({
    client_id: creds.client_id,
    redirect_uri: OAUTH_REDIRECT_URI,
    response_type: 'code',
    scope: GOOGLE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state: pendingOAuthState,
  });
  sendJson(res, 200, { url: `${GOOGLE_AUTH_URL}?${params}` });
}

function handleGoogleDisconnect(res) {
  deleteGoogleToken();
  clearGoogleTokenExpired();
  sendNoContent(res);
}

// JSONオブジェクトの本文を読み、handler(payload, res) に渡す(不正なJSONなら400)
function handleJsonRequest(req, res, handler) {
  readBody(req, res, (body) => {
    let payload;
    try {
      payload = parseJsonObject(body);
    } catch {
      sendJson(res, 400, { error: '不正なJSONです' });
      return;
    }
    handler(payload, res).catch((error) => sendInternalError(res, error));
  });
}

// ---- 受信箱(imports/) ----

function isInboxName(name) {
  return typeof name === 'string' && INBOX_NAME_RE.test(name) && path.basename(name) === name;
}

// idのない項目に、中身から決まるidを付ける。取り込みに失敗して読み直しても同じidになり、二重に追加されない
const INBOX_ID_KEYS = ['clients', 'categories', 'projects', 'tasks', 'entries', 'filters'];
function withStableIds(parsed) {
  const result = { ...parsed };
  for (const key of INBOX_ID_KEYS) {
    if (!Array.isArray(parsed[key])) continue;
    result[key] = parsed[key].map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || (typeof item.id === 'string' && item.id)) return item;
      const hash = crypto.createHash('sha256').update(`${key}\n${JSON.stringify(item)}`).digest('hex').slice(0, 16);
      return { ...item, id: `inbox-${hash}` };
    });
  }
  return result;
}

// 受信箱のファイルを読み、表示・取り込みに使う前にsanitizeDataで整える。読めないファイルはerrorとして返す
function listInbox() {
  if (!fs.existsSync(INBOX_DIR)) return [];
  return fs.readdirSync(INBOX_DIR, { withFileTypes: true })
    .filter((dirent) => dirent.isFile() && isInboxName(dirent.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name }) => {
      const file = path.join(INBOX_DIR, name);
      try {
        if (fs.statSync(file).size > MAX_INBOX_FILE) return { name, error: 'too_large' };
        const parsed = parseJsonObject(fs.readFileSync(file, 'utf8'));
        return { name, content: sanitizeData(withStableIds(parsed)) };
      } catch {
        return { name, error: 'invalid' };
      }
    });
}

// 取り込み済みのファイルを 取り込み済み/ へ移す。同名があれば時刻を付けて残す
function markInboxDone(name) {
  const source = path.join(INBOX_DIR, name);
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(INBOX_DONE_DIR, { recursive: true });
  let target = path.join(INBOX_DONE_DIR, name);
  if (fs.existsSync(target)) target = path.join(INBOX_DONE_DIR, name.replace(/\.json$/, `-${Date.now()}.json`));
  fs.renameSync(source, target);
  return true;
}

function handleInboxDoneRequest(req, res) {
  readBody(req, res, (body) => {
    let payload;
    try {
      payload = parseJsonObject(body);
    } catch {
      sendJson(res, 400, { error: '不正なJSONです' });
      return;
    }
    if (!isInboxName(payload.name)) {
      sendJson(res, 400, { error: '不正なファイル名です' });
      return;
    }
    // readBodyのコールバックは非同期なので、ファイル移動の例外をここで捕まえないとプロセスが落ちる
    try {
      sendJson(res, 200, { moved: markInboxDone(payload.name) });
    } catch (error) {
      sendInternalError(res, error);
    }
  });
}

// ---- 資料リンクのローカルファイルを開く ----

// 本文は{ url }だけなので小さく制限する
const MAX_OPEN_LOCAL_BODY = 16 * 1024;
// 既定のアプリで開いてよいのは動画・音声・画像・文書だけ。実行できる形式(exe・bat・lnk・html等)は開かない
const OPEN_LOCAL_EXTENSIONS = new Set(['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'wav', 'mp3', 'm4a', 'flac', 'ogg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'txt', 'srt', 'md']);

function isOpenableLocalFile(filePath) {
  // Windowsの代替データストリーム(a.exe:x.mp4)で拡張子の確認をすり抜けないよう、ドライブ以降の「:」を拒否する
  if (filePath.replace(/^[A-Za-z]:/, '').includes(':')) return false;
  return OPEN_LOCAL_EXTENSIONS.has(path.extname(filePath).slice(1).toLowerCase());
}

function isRegisteredLocalLink(url) {
  return store.readData().tasks.some((task) => (task.links || []).some((link) => link.url === url));
}

// OSの既定のアプリで開く。シェルを通さず引数で渡す(テストでは差し替える)。
// explorer.exeは成功しても終了コード1を返すので、終了コードは見ない
let openWithDefaultApp = (filePath) => {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [filePath], { detached: true, stdio: 'ignore' });
  child.on('error', (error) => console.error('ファイルを開くアプリを起動できませんでした', error));
  child.unref();
};

function handleOpenLocalRequest(req, res) {
  readBody(req, res, (body) => {
    // readBodyのコールバックは非同期なので、ここで投げた例外を捕まえないとプロセスが落ちる
    try {
      let payload;
      try {
        payload = parseJsonObject(body);
      } catch {
        sendJson(res, 400, { error: '不正なJSONです' });
        return;
      }
      // 画面側(ブラウザのURL)で正規化し直したURLが届くので、保存時と同じ規則でそろえてから照合する
      const url = typeof payload.url === 'string' ? safeLinkUrl(payload.url) : null;
      if (!url || !/^file:/i.test(url)) {
        sendJson(res, 400, { error: 'ローカルファイルのURLではありません' });
        return;
      }
      // 画面に表示しているリンク以外(任意のパス)は開かない
      if (!isRegisteredLocalLink(url)) {
        sendJson(res, 403, { error: 'タスクの資料リンクに登録されていないファイルです' });
        return;
      }
      let filePath;
      try {
        filePath = fileURLToPath(url);
      } catch {
        sendJson(res, 400, { error: 'ローカルファイルのURLとして読めません' });
        return;
      }
      if (!isOpenableLocalFile(filePath)) {
        sendJson(res, 403, { error: `この種類のファイルは開けません: ${path.basename(filePath)}` });
        return;
      }
      let realPath;
      try {
        realPath = fs.realpathSync(filePath);
        if (!fs.statSync(realPath).isFile()) throw new Error('通常のファイルではありません');
      } catch {
        sendJson(res, 404, { error: `ファイルが見つかりません: ${filePath}` });
        return;
      }
      // シンボリックリンクの先が実行ファイルなどでないことも確かめる
      if (!isOpenableLocalFile(realPath)) {
        sendJson(res, 403, { error: `この種類のファイルは開けません: ${path.basename(realPath)}` });
        return;
      }
      openWithDefaultApp(realPath);
      sendNoContent(res);
    } catch (error) {
      sendInternalError(res, error);
    }
  }, MAX_OPEN_LOCAL_BODY);
}

// ---- 静的ファイル ----

function serveStatic(res, { file, type }) {
  fs.readFile(path.join(__dirname, file), (error, buffer) => {
    if (error) {
      const missing = error.code === 'ENOENT';
      res.writeHead(missing ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(missing ? 'Not Found' : 'Internal Server Error');
      return;
    }
    res.writeHead(200, { 'Content-Type': type });
    res.end(buffer);
  });
}

// ---- ルーティング ----

function routeRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // ---- API ----
  if (url.pathname === '/api/data') {
    if (req.method === 'GET') {
      handleGetData(res);
    } else if (req.method === 'PUT') {
      handlePutData(req, res);
    } else {
      sendMethodNotAllowed(res, 'GET, PUT');
    }
    return;
  }

  // 画面を開いたまま他の場所(CLI)で変更されたかを確かめるための軽い問い合わせ
  if (url.pathname === '/api/data/revision') {
    if (allowMethod(req, res, 'GET')) sendJson(res, 200, { revision: store.currentRevision() });
    return;
  }

  // ---- 画像候補 ----
  if (url.pathname === '/api/images') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleUploadImage(req, res);
    return;
  }

  if (url.pathname.startsWith('/api/images/')) {
    if (allowMethod(req, res, 'GET')) handleGetImage(url.pathname.slice('/api/images/'.length), res);
    return;
  }

  // ---- Google カレンダー連携 ----
  if (url.pathname === '/api/google/status') {
    if (allowMethod(req, res, 'GET')) handleGoogleStatus(res);
    return;
  }

  if (url.pathname === '/api/google/auth-url') {
    if (allowMethod(req, res, 'GET')) handleGoogleAuthUrl(res);
    return;
  }

  if (url.pathname === OAUTH_REDIRECT_PATH) {
    if (allowMethod(req, res, 'GET')) handleOAuthCallback(url, res).catch((error) => sendInternalError(res, error));
    return;
  }

  if (url.pathname === '/api/inbox') {
    if (allowMethod(req, res, 'GET')) sendJson(res, 200, { files: listInbox() });
    return;
  }

  if (url.pathname === '/api/inbox/done') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleInboxDoneRequest(req, res);
    return;
  }

  if (url.pathname === '/api/open-local') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleOpenLocalRequest(req, res);
    return;
  }

  if (url.pathname === '/api/google/disconnect') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleGoogleDisconnect(res);
    return;
  }

  if (url.pathname === '/api/calendar/sync-entry') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleJsonRequest(req, res, handleSyncEntry);
    return;
  }

  if (url.pathname === '/api/calendar/delete-entries') {
    if (allowMethod(req, res, 'POST') && requireCsrfHeader(req, res)) handleJsonRequest(req, res, handleDeleteEntries);
    return;
  }

  // ---- 静的ファイル ----
  const route = staticRouteFor(url.pathname);
  if (req.method === 'GET' && route) {
    serveStatic(res, route);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

const server = http.createServer((req, res) => {
  try {
    routeRequest(req, res);
  } catch (error) {
    sendInternalError(res, error);
  }
});

// 削除済みの候補の画像ファイルを起動時に片付ける(データにもバックアップにも残っていないものだけ)
try {
  const removed = store.removeUnusedImages();
  if (removed) console.log(`使われていない画像を${removed}件削除しました`);
} catch (error) {
  console.warn('使われていない画像の整理に失敗しました', error);
}

server.listen(PORT, HOST, () => {
  console.log(`Enchanter が起動しました: http://localhost:${PORT} (bind: ${HOST})`);
  console.log(`データ保存先: ${store.dataFile}`);
});
