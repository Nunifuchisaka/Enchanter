'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function tempDataDir(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  if (data) fs.writeFileSync(path.join(dir, 'enchanter-data.json'), JSON.stringify(data));
  return dir;
}

function cli(dir, ...args) {
  const result = spawnSync(process.execPath, [path.join(root, 'cli.js'), ...args], {
    env: { ...process.env, DATA_DIR: dir, PORT: '1' },
    encoding: 'utf8',
  });
  return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
}

const localToday = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const readFile = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8'));

const SAMPLE = {
  clients: [{ id: 'c1', name: '顧客' }],
  categories: [{ id: 'k1', name: '開発' }],
  projects: [{ id: 'p1', name: 'Webサイト', clientId: 'c1', color: '#3987e5' }],
  tasks: [{ id: 'aaa111', title: '既存', status: 'todo', createdAt: 1 }, { id: 'aaa222', title: '既存2', status: 'todo', createdAt: 2 }],
  entries: [],
};

test('add works without a server and stores sanitized fields; ls prints one line per task', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    const added = cli(dir, 'add', '請求書', '送付', '-p', 'web', '-c', '開発', '-i', '3', '-e', '90', '-t', 'a, b,a', '--start', '2099-01-02', '--end', '2099-01-01');
    assert.equal(added.code, 0, added.err);
    const task = readFile(dir).tasks.find((item) => item.title === '請求書 送付');
    assert.equal(task.projectId, 'p1');
    assert.equal(task.categoryId, 'k1');
    assert.deepEqual(task.tags, ['a', 'b']);
    assert.equal(task.estimateMinutes, 90);
    assert.equal(task.plannedStart, '2099-01-01'); // 逆順は画面と同じく入れ替える
    assert.equal(added.out, `added ${task.id} todo !3 請求書 送付 @Webサイト #a #b 2099/1/1〜2099/1/2 0m/1h30m`);
    assert.equal(cli(dir, 'ls').out.split('\n')[0], `${task.id} todo !3 請求書 送付 @Webサイト #a #b 2099/1/1〜2099/1/2 0m/1h30m`);
    assert.equal(fs.existsSync(path.join(dir, 'backups')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('done stops the timer like the UI does', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    assert.match(cli(dir, 'start', 'aaa111').out, /in_progress .*▶$/);
    const done = cli(dir, 'done', 'aaa111');
    assert.equal(done.code, 0, done.err);
    const data = readFile(dir);
    assert.equal(data.entries.length, 1);
    assert.notEqual(data.entries[0].end, null);
    assert.equal(data.tasks.find((task) => task.id === 'aaa111').status, 'done');
    assert.equal(data.tasks.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recurring tasks keep their status: status/done fail, start and log do not advance it', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    assert.equal(cli(dir, 'status', 'aaa111', 'wip').code, 0);
    // 恒常的なタスクにすると、未完了の状態は未着手に戻る
    assert.match(cli(dir, 'edit', 'aaa111', '-r', 'weekly').out, /^aaa111 todo /);
    // doneは状態を変えず、今週の分を済みにする。--undoで取り消せる
    assert.match(cli(dir, 'done', 'aaa111').out, /^aaa111 todo .*🔁weekly✓/);
    assert.equal(readFile(dir).tasks.find((task) => task.id === 'aaa111').repeatDoneOn, localToday());
    assert.match(cli(dir, 'done', 'aaa111', '--undo').out, /^aaa111 todo .*🔁weekly( |$)/);
    assert.equal(readFile(dir).tasks.find((task) => task.id === 'aaa111').repeatDoneOn, null);
    assert.equal(cli(dir, 'done', 'aaa222', '--undo').code, 1);
    const before = fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8');
    // すでに未着手なら、恒常的なタスクでも要求どおりなので正常終了する
    assert.equal(cli(dir, 'status', 'aaa111', 'todo').code, 0);
    assert.equal(cli(dir, 'status', 'aaa111', 'review').code, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8'), before);
    assert.match(cli(dir, 'start', 'aaa111').out, /^aaa111 todo .*▶$/);
    assert.equal(cli(dir, 'log', 'aaa111', '00:00', '00:01').code, 0);
    const data = readFile(dir);
    assert.equal(data.tasks.find((task) => task.id === 'aaa111').status, 'todo');
    assert.equal(data.tasks.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('finished recurring tasks: done again is a no-op, and they can only go back to todo', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    assert.equal(cli(dir, 'done', 'aaa111').code, 0);
    // 完了済みのまま恒常的なタスクにすると、完了は残る
    assert.match(cli(dir, 'edit', 'aaa111', '-r', 'weekly').out, /^aaa111 done /);
    const before = fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8');
    // すでに同じ状態ならロックのエラーにせず、何も書き込まずに正常終了する
    const again = cli(dir, 'done', 'aaa111');
    assert.equal(again.code, 0, again.err);
    assert.equal(fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8'), before);
    const wip = cli(dir, 'status', 'aaa111', 'wip');
    assert.equal(wip.code, 1);
    assert.match(wip.err, /完了から未着手へ戻すことだけできます/);
    assert.match(cli(dir, 'status', 'aaa111', 'todo').out, /^aaa111 todo /);
    const task = readFile(dir).tasks.find((item) => item.id === 'aaa111');
    assert.equal(task.status, 'todo');
    assert.equal(task.completedAt, null);
    // 未着手へ戻したあとは、doneは状態を変えず今回分の済みになる
    assert.match(cli(dir, 'done', 'aaa111').out, /^aaa111 todo .*🔁weekly✓/);
    assert.equal(readFile(dir).tasks.find((item) => item.id === 'aaa111').status, 'todo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ambiguous ids and unknown options fail without writing', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    const before = fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8');
    const ambiguous = cli(dir, 'done', 'aaa');
    assert.equal(ambiguous.code, 1);
    assert.match(ambiguous.err, /曖昧/);
    assert.equal(cli(dir, 'add', 'x', '--bogus', '1').code, 1);
    assert.equal(cli(dir, 'add', 'x', '-i', '9').code, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8'), before);
    assert.equal(cli(dir, 'done', '222').code, 0); // 後方一致でも一意なら可
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('log records a past entry and sum totals it', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    const logged = cli(dir, 'log', 'aaa111', 'yesterday', '-1T10:00', '-1T11:30');
    assert.equal(logged.code, 1); // 日付だけの開始は不可
    assert.equal(cli(dir, 'log', 'aaa111', '-1T10:00', '-1T11:30').code, 0);
    assert.match(cli(dir, 'sum', '--from', '-1').out, /合計 1h30m\n1h30m 既存$/);
    assert.equal(readFile(dir).tasks.find((task) => task.id === 'aaa111').status, 'in_progress');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function request(port, { method = 'GET', urlPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a browser save based on stale data is rejected after the CLI writes', async () => {
  const dir = tempDataDir(SAMPLE);
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir },
    stdio: 'ignore',
  });
  try {
    let loaded;
    for (let attempt = 0; attempt < 50 && !loaded; attempt++) {
      try { loaded = await request(port, { urlPath: '/api/data' }); } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    const revision = loaded.headers['x-data-revision'];
    const headers = { 'X-Requested-With': 'enchanter', 'If-Match': revision };
    const saved = await request(port, { method: 'PUT', urlPath: '/api/data', headers, body: loaded.body });
    assert.equal(saved.status, 204);
    const next = saved.headers['x-data-revision'];
    assert.equal(JSON.parse((await request(port, { urlPath: '/api/data/revision' })).body).revision, next);

    // 形の崩れたペイロードは400で拒否し、サーバーは落ちない
    for (const body of ['{"tasks":[null]}', '{"tasks":"x"}']) {
      assert.equal((await request(port, { method: 'PUT', urlPath: '/api/data', headers: { 'X-Requested-With': 'enchanter' }, body })).status, 400);
    }
    assert.equal(JSON.parse((await request(port, { urlPath: '/api/data/revision' })).body).revision, next);

    assert.equal(cli(dir, 'add', 'CLIの変更').code, 0);
    const stale = await request(port, { method: 'PUT', urlPath: '/api/data', headers: { ...headers, 'If-Match': next }, body: loaded.body });
    assert.equal(stale.status, 409);
    assert.ok(readFile(dir).tasks.some((task) => task.title === 'CLIの変更'));
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('links can be added, appended, removed and cleared from the CLI', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    const added = cli(dir, 'add', '資料付き', '-l', '仕様書 https://example.com/spec', '-l', 'https://example.com/b');
    assert.equal(added.code, 0, added.err);
    assert.ok(added.out.endsWith('資料付き 🔗2'));
    const id = readFile(dir).tasks.find((task) => task.title === '資料付き').id;
    assert.equal(cli(dir, 'edit', id, '--link', 'https://example.com/c').code, 0);
    assert.deepEqual(readFile(dir).tasks.find((task) => task.id === id).links.map((link) => link.url),
      ['https://example.com/spec', 'https://example.com/b', 'https://example.com/c']);
    assert.ok(cli(dir, 'show', id).out.includes('link 1: 仕様書 https://example.com/spec'));
    assert.equal(cli(dir, 'edit', id, '--unlink', '2').code, 0);
    assert.equal(readFile(dir).tasks.find((task) => task.id === id).links.length, 2);
    const bad = cli(dir, 'edit', id, '-l', 'javascript:alert(1)');
    assert.notEqual(bad.code, 0);
    assert.equal(cli(dir, 'edit', id, '-l', '-').code, 0);
    assert.deepEqual(readFile(dir).tasks.find((task) => task.id === id).links, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('-l with a Windows path stores a normalized file URL', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    const added = cli(dir, 'add', '動画の確認', '-l', 'イントロ D:\\YouTube\\zundamon-video\\kaihen\\talk-intro\\talk-intro.mp4', '-l', 'D:/動画/仮 版.mp4');
    assert.equal(added.code, 0, added.err);
    assert.deepEqual(readFile(dir).tasks.find((task) => task.title === '動画の確認').links, [
      { url: 'file:///D:/YouTube/zundamon-video/kaihen/talk-intro/talk-intro.mp4', title: 'イントロ' },
      { url: 'file:///D:/%E5%8B%95%E7%94%BB/%E4%BB%AE%20%E7%89%88.mp4', title: null },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('img adds image files from a folder, marks and picks candidates, and rejects non-images', () => {
  const dir = tempDataDir(SAMPLE);
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-img-'));
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    fs.writeFileSync(path.join(source, 'A案.png'), png);
    fs.writeFileSync(path.join(source, 'B案.png'), png);
    fs.writeFileSync(path.join(source, 'メモ.txt'), 'x');
    fs.writeFileSync(path.join(source, 'C案.svg'), '<svg/>');
    const added = cli(dir, 'img', 'aaa111', 'add', source, 'https://example.com/d.png');
    assert.equal(added.code, 0, added.err);
    assert.match(added.out, /^1 A案 [0-9a-f]{32}\.png\n2 B案 [0-9a-f]{32}\.png\n3 候補 3 https:\/\/example\.com\/d\.png$/);
    assert.equal(cli(dir, 'img', 'aaa111', 'good', '2').code, 0);
    assert.equal(cli(dir, 'img', 'aaa111', 'pick', '2').code, 0);
    assert.equal(cli(dir, 'img', 'aaa111', 'note', '1', '文字が', '小さい').code, 0);
    assert.match(cli(dir, 'img', 'aaa111').out, /^1 A案 \S+ — 文字が 小さい\n2 🏆 B案 /);
    assert.match(cli(dir, 'ls').out, /既存 🏆3/);
    const task = readFile(dir).tasks.find((item) => item.id === 'aaa111');
    assert.equal(task.pickedImageId, task.images[1].id);
    assert.equal(fs.readdirSync(path.join(dir, 'images')).length, 2);
    const bad = cli(dir, 'img', 'aaa111', 'add', path.join(source, 'C案.svg'));
    assert.equal(bad.code, 1);
    assert.match(bad.err, /対応していない形式/);
    assert.match(cli(dir, 'img', 'aaa111', 'rm', '9').err, /番号が不正/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
});

test('start --last starts from the end of the last entry finished today', () => {
  const end = Math.max(Date.now() - 15 * 60000, new Date().setHours(0, 0, 0, 0)); // 0時直後でも今日に収める
  const dir = tempDataDir({ ...SAMPLE, entries: [{ id: 'e1', taskId: 'aaa111', start: end - 60000, end }] });
  try {
    const started = cli(dir, 'start', 'aaa222', '--last');
    assert.equal(started.code, 0, started.err);
    const running = readFile(dir).entries.find((entry) => entry.end === null);
    assert.equal(running.taskId, 'aaa222');
    assert.equal(running.start, end);
    const empty = tempDataDir(SAMPLE);
    try {
      assert.notEqual(cli(empty, 'start', 'aaa222', '--last').code, 0);
      assert.equal(readFile(empty).entries.length, 0);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('project/client/category add create masters; add -p then finds the new project', () => {
  const dir = tempDataDir(SAMPLE);
  try {
    assert.match(cli(dir, 'add', 'x', '-p', '新規').err, /project add <名前> で作成/);
    assert.match(cli(dir, 'client', 'add', '新しい', '顧客').out, /^added client \S+ 新しい 顧客$/);
    const project = cli(dir, 'project', 'add', '新規', '--client', '新しい', '--id', 'N-1', '--color', '#123abc');
    assert.match(project.out, /^added project \S+ 新規 \(新しい 顧客\) \[N-1\]$/);
    assert.equal(cli(dir, 'project', 'add', '新規', '--client', '新しい').code, 1);
    assert.equal(cli(dir, 'project', 'add', '色', '--color', 'red').code, 1);
    assert.match(cli(dir, 'category', 'add', 'デザイン').out, /^added category /);
    assert.equal(cli(dir, 'category', 'add', 'デザイン').code, 1);
    assert.equal(cli(dir, 'project', 'list').code, 1);
    assert.match(cli(dir, 'add', 'y', '-p', '新規').out, /@新規/);
    const data = readFile(dir);
    const created = data.projects.find((item) => item.name === '新規');
    assert.equal(created.color, '#123abc');
    assert.equal(created.customId, 'N-1');
    assert.equal(created.clientId, data.clients.find((item) => item.name === '新しい 顧客').id);
    assert.ok(data.categories.some((item) => item.name === 'デザイン'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daily backups older than the keep period are pruned, keeping at least the newest 7', () => {
  const { createStore } = require(path.join(root, 'store.js'));
  const dir = tempDataDir(SAMPLE);
  try {
    const backupDir = path.join(dir, 'backups');
    fs.mkdirSync(backupDir);
    const days = ['2026-01-01', '2026-01-02', '2026-09-01', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
    days.forEach((day) => fs.writeFileSync(path.join(backupDir, `enchanter-${day}.json`), '{}'));
    fs.writeFileSync(path.join(backupDir, 'memo.json'), '{}');
    const store = createStore(dir, { backupKeepDays: 90 });
    // 2026-12-23の90日前(9/24)より古い3件が対象。ただし新しい方から7件は残すので、消えるのは1/1と1/2だけ
    assert.deepEqual(store.pruneOldBackups(backupDir, new Date(2026, 11, 23)).sort(), ['enchanter-2026-01-01.json', 'enchanter-2026-01-02.json']);
    assert.ok(fs.existsSync(path.join(backupDir, 'enchanter-2026-09-01.json')));
    assert.ok(fs.existsSync(path.join(backupDir, 'memo.json')));
    // 0は無期限
    assert.deepEqual(createStore(dir, { backupKeepDays: 0 }).pruneOldBackups(backupDir, new Date(2030, 0, 1)), []);
    // 書き込みのついでに古いものが消える
    fs.writeFileSync(path.join(backupDir, 'enchanter-2000-01-01.json'), '{}');
    store.writeData(SAMPLE);
    assert.equal(fs.existsSync(path.join(backupDir, 'enchanter-2000-01-01.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rm asks the running server to delete the calendar events of the removed entries', async () => {
  const dir = tempDataDir({ ...SAMPLE, entries: [
    { id: 'e1', taskId: 'aaa111', start: 1000, end: 2000 },
    { id: 'e2', taskId: 'aaa111', start: 3000, end: 4000 },
    { id: 'e3', taskId: 'aaa222', start: 5000, end: 6000 },
  ] });
  fs.writeFileSync(path.join(dir, 'google-token.json'), '{}');
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, csrf: req.headers['x-requested-with'], body: JSON.parse(body) });
      res.writeHead(200).end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn(process.execPath, [path.join(root, 'cli.js'), 'rm', 'aaa111'], {
      env: { ...process.env, DATA_DIR: dir, PORT: String(server.address().port) },
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0);
    assert.match(out, /removed aaa111/);
    assert.ok(!out.includes('未削除'));
    assert.deepEqual(requests, [{ url: '/api/calendar/delete-entries', csrf: 'enchanter', body: { entryIds: ['e1', 'e2'] } }]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rm puts the task into the trash, and restore brings it back with its entries', () => {
  const dir = tempDataDir({ ...SAMPLE, entries: [{ id: 'e1', taskId: 'aaa111', start: 1000, end: 2000 }] });
  try {
    assert.match(cli(dir, 'rm', 'aaa111').out, /trash で戻せます/);
    const trash = cli(dir, 'trash').out;
    assert.match(trash, /^1 \S+ .* 既存 作業記録1件$/);
    assert.equal(readFile(dir).trash.length, 1);
    assert.match(cli(dir, 'restore', '1').out, /^restored aaa111 /);
    const data = readFile(dir);
    assert.ok(data.tasks.some((task) => task.id === 'aaa111'));
    assert.ok(data.entries.some((entry) => entry.id === 'e1'));
    assert.deepEqual(data.trash, []);
    assert.equal(cli(dir, 'restore', '1').code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
