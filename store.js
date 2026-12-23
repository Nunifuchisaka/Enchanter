'use strict';

/* ============================================================
 * Enchanter - データファイルの検証・読み書き
 * server.js(ブラウザからのAPI)とcli.js(サーバー無しでの操作)の両方が使う。
 * 書き込みは必ずここを通すことで、検証(sanitizeData)・日次バックアップ・
 * アトミック書き込み・リビジョン(同時編集の検出)が共通になる。
 * ============================================================ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EMPTY_DATA = { clients: [], projects: [], tasks: [], entries: [] };
const DEFAULT_COLOR = '#7c5cff';
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const REPEAT_VALUES = new Set(['daily', 'weekly', 'monthly']);
const TASK_STATUSES = new Set(['todo', 'in_progress', 'waiting_review', 'done']);
const FILTER_LEVELS = ['', '0', '1', '2', '3'];
// 画像候補のファイル名(サーバーが採番する32桁の16進数+拡張子)。パストラバーサルを防ぐため形式を固定する
const IMAGE_FILE_RE = /^[0-9a-f]{32}\.(?:png|jpg|gif|webp|avif)$/;
const IMAGE_FILE_GLOBAL_RE = /[0-9a-f]{32}\.(?:png|jpg|gif|webp|avif)/g;
const IMAGE_MARKS = new Set(['good', 'out']);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
// 画像候補の名前・メモの最大文字数(データファイルが際限なく膨らまないように)
const IMAGE_TEXT_MAX = 2000;

// ---- データの検証(読み込み時・保存時の両方で必ず通す) ----

// importance(重要度)/weight(重さ)共通の0-3段階バリデーション(0=指定なし)
function sanitizeLevel(value) {
  return Number.isInteger(value) && value >= 0 && value <= 3 ? value : 0;
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function ensureId(id) {
  return typeof id === 'string' && id ? id : crypto.randomUUID();
}

// タグはトリム済み・空要素なし・重複なしの文字列配列に強制する(表示は常にesc()経由)
function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const sanitized = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    sanitized.push(trimmed);
  }
  return sanitized;
}

// 資料リンクのURLを正規化して返す。使えないものはnull(js/domain.jsのsafeLinkUrlと同じ規則・同じ結果にすること)。
// urlはhref属性に入るのでhttp/httpsとローカルファイル(file:)だけを許可する(javascript:等を防ぐ)。
// Windowsの絶対パスとfile:のURLはfile:///D:/a/b.mp4の形(url.pathToFileURL相当。ドライブ名は大文字。[ ] ~ はエンコードしない)にそろえる
function safeLinkUrl(value) {
  const text = String(value ?? '').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;
  if (/^[A-Za-z]:[\\/]/.test(text)) return localPathToFileUrl(text.replace(/\\/g, '/'));
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
  // ホスト付き(UNC)・クエリ・フラグメント付き・区切り文字をエンコードしたものは受け付けない
  if (url.protocol !== 'file:' || url.host || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) return null;
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(pathname)) return null;
  return localPathToFileUrl(/^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname);
}

// 区切りが/のローカルパス(D:/a/b.mp4 または /home/a.mp4)をfile URLにする。
// ブラウザのURLはドライブ名を大文字にするがNodeはしないので、ここで大文字にそろえる
function localPathToFileUrl(slashPath) {
  const escaped = slashPath.replace(/^\/+/, '').replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase()).replace(/%/g, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F');
  try {
    const url = new URL(`file:///${escaped}`);
    return url.host || url.search || url.hash ? null : url.href;
  } catch {
    return null;
  }
}

// 資料リンクは[{ url, title }]。urlはsafeLinkUrlで正規化し、使えないものは捨てる
function sanitizeLinks(links) {
  if (!Array.isArray(links)) return [];
  const seen = new Set();
  const sanitized = [];
  for (const link of links) {
    if (!link || typeof link.url !== 'string') continue;
    const url = safeLinkUrl(link.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof link.title === 'string' && link.title.trim() ? link.title.trim() : null;
    sanitized.push({ url, title });
  }
  return sanitized;
}

// http/httpsのURLだけを正規化して返す。それ以外はnull
function safeHttpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function optionalText(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, IMAGE_TEXT_MAX) : null;
}

// 画像候補は[{ id, file, url, label, note, mark, addedAt }]。fileはサーバーに保存した画像のファイル名、
// urlは外部画像。どちらもsrc属性に入るので、fileは形式を固定し、urlはhttp/httpsだけを許可する
function sanitizeImages(images) {
  if (!Array.isArray(images)) return [];
  const seenIds = new Set();
  const sanitized = [];
  for (const image of images) {
    if (!image || typeof image !== 'object') continue;
    const file = typeof image.file === 'string' && IMAGE_FILE_RE.test(image.file) ? image.file : null;
    const url = file ? null : safeHttpUrl(image.url);
    if (!file && !url) continue;
    let id = ensureId(image.id);
    if (seenIds.has(id)) id = crypto.randomUUID();
    seenIds.add(id);
    sanitized.push({
      id,
      file,
      url,
      label: optionalText(image.label),
      note: optionalText(image.note),
      mark: IMAGE_MARKS.has(image.mark) ? image.mark : null,
      addedAt: Number.isFinite(image.addedAt) ? image.addedAt : Date.now(),
    });
  }
  return sanitized;
}

// status未設定の旧データ(done: booleanのみ)を新形式へ変換する後方互換マイグレーション
// 恒常的なタスク(繰り返し)は状態を変えられないため、完了済みの過去分以外は未着手にそろえる
// 恒常的なタスク(repeatあり)は状態を変えられない仕様のため、未完了なら読み込み・書き込みのたびにtodoへ正規化する。
// 旧仕様で作業中・確認待ちだった繰り返しタスクはここで黙ってtodoに戻る(意図した移行。README「データの保存先」に明記)。
// completedAtはdone以外では常にnullなので、この正規化で消える完了時刻はない。過去にdoneにした分はそのまま残す
function sanitizeStatus(task) {
  const status = TASK_STATUSES.has(task.status) ? task.status : (task.done === true ? 'done' : 'todo');
  return REPEAT_VALUES.has(task.repeat) && status !== 'done' ? 'todo' : status;
}

function sanitizeSubtasks(subtasks) {
  if (!Array.isArray(subtasks)) return [];
  return subtasks
    .filter((subtask) => subtask && isNonBlankString(subtask.title))
    .map((subtask) => ({ id: ensureId(subtask.id), title: subtask.title, done: subtask.done === true }));
}

// color/repeat/estimateMinutes等はHTML属性に埋め込まれる値があるため、通常UIの入力制限に頼らず
// 保存前にサーバー側でも形式を強制する(不正なAPIペイロードや手編集されたデータファイル対策)
function sanitizeTask(task) {
  const rest = { ...task };
  delete rest.done; // 旧フィールド(done)は保存先から除去する
  const status = sanitizeStatus(task);
  const images = sanitizeImages(task.images);
  return {
    ...rest,
    status,
    todayDate: typeof task.todayDate === 'string' && DATE_RE.test(task.todayDate) ? task.todayDate : null,
    completedAt: status === 'done'
      ? (Number.isFinite(task.completedAt) ? task.completedAt : Date.now())
      : null,
    repeat: REPEAT_VALUES.has(task.repeat) ? task.repeat : null,
    // 恒常的なタスクの今回分を済みにした日。繰り返しでなければ持たない
    repeatDoneOn: REPEAT_VALUES.has(task.repeat) && typeof task.repeatDoneOn === 'string' && DATE_RE.test(task.repeatDoneOn)
      ? task.repeatDoneOn : null,
    // value属性に埋め込まれるため正の整数のみ許可
    estimateMinutes: Number.isFinite(task.estimateMinutes) && task.estimateMinutes > 0
      ? Math.round(task.estimateMinutes)
      : null,
    importance: sanitizeLevel(task.importance),
    weight: sanitizeLevel(task.weight),
    kanbanOrder: Number.isSafeInteger(task.kanbanOrder) && task.kanbanOrder >= 0 ? task.kanbanOrder : null,
    categoryId: typeof task.categoryId === 'string' && task.categoryId ? task.categoryId : null,
    note: typeof task.note === 'string' && task.note !== '' ? task.note : null,
    tags: sanitizeTags(task.tags),
    links: sanitizeLinks(task.links),
    subtasks: sanitizeSubtasks(task.subtasks),
    images,
    // 採用した候補は実在する候補のidだけを残す
    pickedImageId: images.some((image) => image.id === task.pickedImageId) ? task.pickedImageId : null,
  };
}

function sanitizeProject(project) {
  return { ...project, color: COLOR_RE.test(project.color) ? project.color : DEFAULT_COLOR };
}

// カテゴリマスタ。nameが欠落/空の要素は除外する(名前の表示は常にesc()経由)
function sanitizeCategories(categories) {
  if (!Array.isArray(categories)) return [];
  return categories
    .filter((category) => category && isNonBlankString(category.name))
    .map((category) => ({ id: ensureId(category.id), name: category.name }));
}

// 保存済みフィルター。値はselect要素の照合にのみ使う列挙値に強制する
function sanitizeFilters(filters) {
  if (!Array.isArray(filters)) return [];
  return filters
    .filter((filter) => filter && isNonBlankString(filter.name))
    .map((filter) => ({
      id: ensureId(filter.id),
      name: filter.name,
      clientId: typeof filter.clientId === 'string' ? filter.clientId : null,
      projectId: typeof filter.projectId === 'string' ? filter.projectId : null,
      categoryId: typeof filter.categoryId === 'string' ? filter.categoryId : null,
      importance: FILTER_LEVELS.includes(filter.importance) ? filter.importance : '',
      weight: FILTER_LEVELS.includes(filter.weight) ? filter.weight : '',
      month: typeof filter.month === 'string' && MONTH_RE.test(filter.month) ? filter.month : '',
      tag: typeof filter.tag === 'string' ? filter.tag.trim() : '',
      search: typeof filter.search === 'string' ? filter.search : '',
    }));
}

// Todoタブの分類エリアの配置(1〜2列×分類キー)。既知のキーだけを1回ずつ残し、形が違えばnull(既定の配置)にする
const TODO_GROUP_KEYS = new Set(['today', 'limited', 'upcoming', 'recurring']);
function sanitizeTodoLayout(layout) {
  if (!Array.isArray(layout) || layout.length < 1 || layout.length > 2) return null;
  const seen = new Set();
  const columns = layout.map((column) => (Array.isArray(column) ? column : []).filter((key) => {
    if (!TODO_GROUP_KEYS.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
  return seen.size ? columns : null;
}

// ゴミ箱(削除したタスク・作業記録)。30日を過ぎたものと、新しい方から50件を超えた分は保存時に捨てる。
// 画面の表示(js/constants.jsのTRASH_MAX_ITEMS/TRASH_KEEP_DAYS)と同じ値にそろえること
const TRASH_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const TRASH_MAX_ITEMS = 50;
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function sanitizeTrash(trash, now = Date.now()) {
  if (!Array.isArray(trash)) return [];
  return trash
    .filter((item) => isPlainObject(item) && Number.isFinite(item.deletedAt) && now - item.deletedAt < TRASH_KEEP_MS)
    .map((item) => ({
      id: ensureId(item.id),
      deletedAt: item.deletedAt,
      tasks: (Array.isArray(item.tasks) ? item.tasks : []).filter(isPlainObject).map(sanitizeTask),
      entries: (Array.isArray(item.entries) ? item.entries : []).filter(isPlainObject),
    }))
    .filter((item) => item.tasks.length || item.entries.length)
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, TRASH_MAX_ITEMS);
}

function sanitizeData(raw) {
  return {
    clients: raw.clients || [],
    categories: sanitizeCategories(raw.categories),
    projects: (raw.projects || []).map(sanitizeProject),
    tasks: (raw.tasks || []).map(sanitizeTask),
    entries: raw.entries || [],
    filters: sanitizeFilters(raw.filters),
    todoLayout: sanitizeTodoLayout(raw.todoLayout),
    trash: sanitizeTrash(raw.trash),
  };
}

// ---- データファイルの読み書き ----

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// 一時ファイルに書いてからリネームすることで、書き込み中のクラッシュでも既存データが壊れないようにする
function writeTextAtomic(file, text) {
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

// ファイル内容のハッシュ。ブラウザとCLIが互いの変更を上書きしないよう、書き込み前に照合する
function revisionOf(text) {
  return text === null ? 'empty' : crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

// 日次バックアップの保持日数(環境変数BACKUP_KEEP_DAYS、0で無期限)。新しいものから最低この件数は日数にかかわらず残す
const DEFAULT_BACKUP_KEEP_DAYS = 90;
const MIN_BACKUPS_KEPT = 7;
const BACKUP_FILE_RE = /^enchanter-(\d{4}-\d{2}-\d{2})\.json$/;

function backupKeepDaysFromEnv() {
  const value = process.env.BACKUP_KEEP_DAYS;
  if (value === undefined || value.trim() === '') return DEFAULT_BACKUP_KEEP_DAYS;
  const days = Number(value);
  return Number.isInteger(days) && days >= 0 ? days : DEFAULT_BACKUP_KEEP_DAYS;
}

function createStore(dataDir, { backupKeepDays = backupKeepDaysFromEnv() } = {}) {
  const dataFile = path.join(dataDir, 'enchanter-data.json');
  fs.mkdirSync(dataDir, { recursive: true });

  function readText() {
    try {
      return fs.readFileSync(dataFile, 'utf8');
    } catch {
      return null;
    }
  }

  // { data, revision }。ファイルが無い・壊れている場合は空データ
  function readDataWithRevision() {
    const text = readText();
    let data = EMPTY_DATA;
    try {
      if (text !== null) data = sanitizeData(JSON.parse(text));
    } catch { /* 壊れたファイルは空として扱う */ }
    return { data, revision: revisionOf(text) };
  }

  function readData() {
    return readDataWithRevision().data;
  }

  function currentRevision() {
    return revisionOf(readText());
  }

  // 各日の最初の変更前データを backups/enchanter-YYYY-MM-DD.json に残す(認証情報はバックアップしない)
  function backupDataFileOncePerDay() {
    const backupDir = path.join(dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const backupFile = path.join(backupDir, `enchanter-${day}.json`);
    if (fs.existsSync(backupFile)) return;
    const previous = fs.readFileSync(dataFile, 'utf8');
    JSON.parse(previous); // 壊れたデータをバックアップとして残さないため、読めることを確認する
    writeTextAtomic(backupFile, previous);
    pruneOldBackups(backupDir, now);
  }

  // 保持日数を過ぎた日次バックアップを消す(新しい方からMIN_BACKUPS_KEPT件は残す)。消せなくても保存は続ける
  function pruneOldBackups(backupDir, now = new Date()) {
    if (!backupKeepDays) return [];
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - backupKeepDays);
    const pad = (n) => String(n).padStart(2, '0');
    const cutoffDay = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())}`;
    const removed = [];
    try {
      const backups = fs.readdirSync(backupDir)
        .map((file) => ({ file, day: (BACKUP_FILE_RE.exec(file) || [])[1] }))
        .filter((item) => item.day)
        .sort((a, b) => b.day.localeCompare(a.day));
      backups.slice(MIN_BACKUPS_KEPT).filter((item) => item.day < cutoffDay).forEach((item) => {
        fs.unlinkSync(path.join(backupDir, item.file));
        removed.push(item.file);
      });
    } catch (error) {
      console.error('古いバックアップの削除に失敗しました', error);
    }
    return removed;
  }

  // 検証してから書き込み、新しいリビジョンを返す
  function writeData(data) {
    if (fs.existsSync(dataFile)) backupDataFileOncePerDay();
    const text = JSON.stringify(sanitizeData(data), null, 2) + '\n';
    writeTextAtomic(dataFile, text);
    return revisionOf(text);
  }

  // ---- 画像候補のファイル(data/images/) ----
  const imagesDir = path.join(dataDir, 'images');

  // 中身から形式を判定して保存し、ファイル名を返す。対応していない形式(SVGなど)はnull
  function saveImage(buffer) {
    const ext = detectImageType(buffer);
    if (!ext) return null;
    fs.mkdirSync(imagesDir, { recursive: true });
    const file = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    writeTextAtomic(path.join(imagesDir, file), buffer);
    return file;
  }

  // ファイル名の形式を確かめてからパスを返す(不正ならnull)
  function imagePath(file) {
    return typeof file === 'string' && IMAGE_FILE_RE.test(file) ? path.join(imagesDir, file) : null;
  }

  // データにも日次バックアップにも出てこない画像を消す。保存前のアップロード直後の画像を
  // 消さないよう、一定時間より古いものだけを対象にする。消した件数を返す
  function removeUnusedImages(minAgeMs = 24 * 60 * 60 * 1000) {
    let files;
    try {
      files = fs.readdirSync(imagesDir).filter((file) => IMAGE_FILE_RE.test(file));
    } catch {
      return 0;
    }
    if (!files.length) return 0;
    const used = new Set();
    const collect = (file) => {
      try {
        for (const match of fs.readFileSync(file, 'utf8').matchAll(IMAGE_FILE_GLOBAL_RE)) used.add(match[0]);
      } catch { /* 読めないファイルは参照なしとして扱う */ }
    };
    collect(dataFile);
    const backupDir = path.join(dataDir, 'backups');
    try {
      fs.readdirSync(backupDir).filter((file) => file.endsWith('.json')).forEach((file) => collect(path.join(backupDir, file)));
    } catch { /* バックアップがまだ無い */ }
    const threshold = Date.now() - minAgeMs;
    let removed = 0;
    for (const file of files) {
      if (used.has(file)) continue;
      const full = path.join(imagesDir, file);
      try {
        if (fs.statSync(full).mtimeMs > threshold) continue;
        fs.unlinkSync(full);
        removed += 1;
      } catch { /* 消せなければ次回に回す */ }
    }
    return removed;
  }

  return {
    dataDir, dataFile, readData, readDataWithRevision, currentRevision, writeData, pruneOldBackups,
    imagesDir, saveImage, imagePath, removeUnusedImages,
  };
}

// 先頭のバイト列から画像の形式(拡張子)を判定する。表示できる形式だけを受け付け、
// SVG(スクリプトを含められる)やHTMLを画像として保存・配信しない
function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  const ascii = (start, end) => buffer.toString('latin1', start, end);
  if (buffer[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return 'avif';
  return null;
}

module.exports = { createStore, sanitizeData, safeLinkUrl, readJsonSafe, writeJsonAtomic, detectImageType, IMAGE_FILE_RE, IMAGE_TYPES };
