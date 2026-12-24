'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function clientScripts() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  return [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((match) => match[1]);
}

function client() {
  const listeners = {};
  const context = vm.createContext({
    console, URL, URLSearchParams, structuredClone,
    setInterval() {},
    window: { addEventListener() {}, matchMedia: () => ({ matches: false }) },
    document: { addEventListener: (event, fn) => { listeners[event] = fn; } },
    confirm: () => true,
    alert: () => {},
    FormData: function(form) { return new Map(Object.entries(form.values)); },
  });
  // ブラウザと同じく、index.htmlの読み込み順にファイルごと別スクリプトとして実行する(読み込み時の参照順の誤りも検出できる)
  for (const file of clientScripts()) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    vm.runInContext(file === 'js/main.js' ? source.replace(/init\(\);\s*$/, '') : source, context, { filename: file });
  }
  vm.runInContext('globalThis.realSave = save; realSyncEntryToGoogle = syncEntryToGoogle; save = () => {}; renderAll = () => {}; syncEntryToGoogle = () => {}; celebrate = () => {};', context);
  return { context, listeners, run: (code) => vm.runInContext(code, context) };
}

test('search includes completed tasks, notes and normalized tags; today appears only once', () => {
  const { run } = client();
  run(`data.tasks = [
    {id:'one', title:'Alpha', status:'done', note:'Design', tags:['ＶＲ']},
    {id:'two', title:'Today task', status:'todo', todayDate:toDateStr(new Date()), repeat:'daily'},
    {id:'three', title:'Future task', status:'todo', plannedStart:'2099-01-01', plannedEnd:'2099-01-01'}
  ]; ui.todoSearch = 'design vr';`);
  assert.equal(run('applyTodoFilters(data.tasks)[0].id'), 'one');
  assert.equal(run('applyTodoFilters(data.tasks).length'), 1);
  run("ui.todoSearch = '';");
  const html = run('renderTodo()');
  assert.equal((html.match(/title="タスク名を変更" aria-label="Today task/g) || []).length, 1);
  assert.ok(html.indexOf('Today task') < html.indexOf('data-layout-column="1"'));
  assert.ok(html.includes('Future task'));
});

test('recurring tasks cannot change status from the todo row, kanban or a timer start', () => {
  const { run, listeners } = client();
  run(`data.tasks = [
    {id:'r1', title:'Routine', status:'todo', repeat:'daily'},
    {id:'n1', title:'Normal', status:'todo'}
  ];`);
  const html = run('renderTodo()');
  assert.ok(!html.includes('data-action="cycle-status" data-id="r1"'));
  assert.ok(html.includes('data-action="toggle-repeat-done" data-id="r1"'));
  assert.ok(html.includes('data-action="cycle-status" data-id="n1"'));
  listeners.click({ target: { closest: () => ({ dataset: { action: 'cycle-status', id: 'r1' } }) } });
  assert.equal(run("taskById('r1').status"), 'todo');
  assert.equal(run("setTaskStatus(taskById('r1'), 'done')"), false);
  assert.equal(run("reorderKanbanTask(taskById('r1'), 'in_progress', null, null)"), false);
  assert.equal(run("reorderKanbanTask(taskById('r1'), 'todo', null, null)"), true);
  run("startTimer('r1'); startTimer('n1');");
  assert.equal(run("taskById('r1').status"), 'todo');
  assert.equal(run("taskById('n1').status"), 'in_progress');
  assert.equal(run('data.tasks.length'), 2);
  assert.ok(run('renderKanban()').includes('aria-readonly="true"'));
  // 読み込み時の「記録があれば作業中」も恒常的なタスクには適用しない
  assert.equal(run('promoteStartedTasks()'), false);
  // 作業中のタスクを恒常的にすると未着手へ戻る
  run("taskById('n1').repeat = 'weekly'; resetLockedStatus(taskById('n1'));");
  assert.equal(run("taskById('n1').status"), 'todo');
});

test('finished recurring tasks can only go back to todo, from the todo row, kanban or the keyboard', () => {
  const { run, listeners } = client();
  run(`data.tasks = [
    {id:'d1', title:'Old routine', status:'done', completedAt:5, repeat:'daily'},
    {id:'d2', title:'Old routine 2', status:'done', completedAt:5, repeat:'weekly'},
    {id:'d3', title:'Old routine 3', status:'done', completedAt:5, repeat:'weekly'}
  ]; var saves = 0; save = () => { saves++; };`);
  // 完了から未着手以外へは動かせない
  assert.equal(run("canChangeStatus(taskById('d1'), 'in_progress')"), false);
  assert.equal(run("canChangeStatus(taskById('d1'), 'todo')"), true);
  assert.equal(run("reorderKanbanTask(taskById('d1'), 'waiting_review', null, null)"), false);
  assert.equal(run("taskById('d1').status"), 'done');
  // Todoの状態ボタンは押せて、未着手へ戻る
  const toggle = run("statusToggle(taskById('d1'), 'done')");
  assert.ok(toggle.includes('data-action="cycle-status" data-id="d1"'));
  assert.ok(!toggle.includes('disabled'));
  listeners.click({ target: { closest: () => ({ dataset: { action: 'cycle-status', id: 'd1' } }) } });
  assert.equal(run("taskById('d1').status"), 'todo');
  assert.equal(run("taskById('d1').completedAt"), null);
  assert.equal(run('saves'), 1);
  // 未着手に戻ったら再びロックされ、押しても保存しない
  listeners.click({ target: { closest: () => ({ dataset: { action: 'cycle-status', id: 'd1' } }) } });
  assert.equal(run("taskById('d1').status"), 'todo');
  assert.equal(run('saves'), 1);
  // カンバンは未着手カラムへのドロップだけ受け付ける
  assert.equal(run("reorderKanbanTask(taskById('d2'), 'todo', null, null)"), true);
  assert.equal(run("taskById('d2').status"), 'todo');
  // キーボードの←は途中の状態を飛ばして未着手へ戻す
  run('document.querySelectorAll = () => [];');
  const card = { dataset: { id: 'd3' } };
  listeners.keydown({ key: 'ArrowLeft', target: { closest: (selector) => (selector === '.kanban-card' ? card : null), tagName: 'DIV' }, preventDefault() {} });
  assert.equal(run("taskById('d3').status"), 'todo');
});

test('kanban arrow keys stop at the column ends and never save a locked task that cannot move', () => {
  const { run, listeners } = client();
  run(`data.tasks = [
    {id:'t1', title:'Normal todo', status:'todo'},
    {id:'t2', title:'Normal done', status:'done', completedAt:5},
    {id:'r1', title:'Routine', status:'todo', repeat:'daily'},
    {id:'d1', title:'Old routine', status:'done', completedAt:5, repeat:'daily'}
  ]; var saves = 0; save = () => { saves++; }; document.querySelectorAll = () => [];`);
  const press = (key, id) => {
    let prevented = false;
    const card = { dataset: { id } };
    listeners.keydown({ key, target: { closest: (selector) => (selector === '.kanban-card' ? card : null), tagName: 'DIV' }, preventDefault() { prevented = true; } });
    return prevented;
  };
  // 両端より外へは動かさず、キー操作も奪わない
  assert.equal(press('ArrowLeft', 't1'), false);
  assert.equal(press('ArrowRight', 't2'), false);
  assert.equal(press('ArrowRight', 'd1'), false);
  assert.equal(press('ArrowLeft', 'r1'), false);
  // 未完了の恒常的なタスクは→でも動かず、保存もしない
  press('ArrowRight', 'r1');
  assert.equal(run("taskById('r1').status"), 'todo');
  assert.equal(run('saves'), 0);
  assert.deepEqual(JSON.parse(run("JSON.stringify(data.tasks.map((task) => task.status))")), ['todo', 'done', 'todo', 'done']);
  // 通常のタスクは1段ずつ動いて保存する
  press('ArrowRight', 't1');
  assert.equal(run("taskById('t1').status"), 'in_progress');
  assert.equal(run('saves'), 1);
});

test('kanban cards describe the arrow key only for finished recurring tasks', () => {
  const { run } = client();
  run(`data.tasks = [
    {id:'d1', title:'Old routine', status:'done', completedAt:5, repeat:'daily'},
    {id:'r1', title:'Routine', status:'todo', repeat:'daily'},
    {id:'n1', title:'Normal', status:'done', completedAt:5}
  ];`);
  assert.equal(run("canRevertToTodo(taskById('d1'))"), true);
  assert.equal(run("canRevertToTodo(taskById('r1'))"), false);
  assert.equal(run("canRevertToTodo(taskById('n1'))"), false);
  const card = (id) => run(`kanbanCard(taskById('${id}'))`);
  assert.ok(card('d1').includes('aria-description="←キーで未着手へ戻せます"'));
  assert.ok(card('d1').includes('aria-keyshortcuts="ArrowLeft"'));
  assert.ok(!card('r1').includes('aria-description'));
  assert.ok(!card('n1').includes('aria-description'));
});

test('dropping a recurring kanban card on a rejected column redraws without saving', () => {
  const { run } = client();
  run(`data.tasks = [
    {id:'r1', title:'Routine', status:'todo', repeat:'daily'},
    {id:'d1', title:'Old routine', status:'done', completedAt:5, repeat:'daily'}
  ]; var saves = 0, renders = 0; save = () => { saves++; }; renderAll = () => { renders++; };
  document.querySelectorAll = () => [];
  kanbanDropPosition = () => ({ before: null, after: null });
  var dropStatus = 'in_progress';
  document.elementFromPoint = () => ({ closest: (selector) => (selector === '.kanban-column' ? { dataset: { status: dropStatus } } : null) });
  function drop(taskId) {
    kanbanDrag = { pointerId: 1, taskId, started: true, overColumn: null,
      element: { classList: { remove() {} }, style: {}, hasPointerCapture: () => false } };
    finishKanbanDrag({ pointerId: 1, clientX: 0, clientY: 0 }, true);
  }`);
  // 未完了の恒常的なタスクを別カラムへ / 完了済みの過去分を未着手以外へ: どちらも拒否して描き直すだけ
  run("drop('r1'); dropStatus = 'waiting_review'; drop('d1');");
  assert.equal(run('saves'), 0);
  assert.equal(run('renders'), 2);
  assert.equal(run("taskById('r1').status"), 'todo');
  assert.equal(run("taskById('d1').status"), 'done');
  // 完了済みの過去分を未着手カラムへ落とすのは受け付ける
  run("dropStatus = 'todo'; drop('d1');");
  assert.equal(run('saves'), 1);
  assert.equal(run("taskById('d1').status"), 'todo');
  assert.equal(run("taskById('d1').completedAt"), null);
});

test('sanitizeData puts unfinished recurring tasks back to todo and keeps finished ones', () => {
  const { sanitizeData } = require(path.join(root, 'store.js'));
  const tasks = sanitizeData({ tasks: [
    { id: 'a', title: 'A', status: 'in_progress', repeat: 'daily' },
    { id: 'b', title: 'B', status: 'done', repeat: 'daily', completedAt: 5 },
    { id: 'c', title: 'C', status: 'waiting_review' },
  ] }).tasks;
  assert.deepEqual(tasks.map((task) => task.status), ['todo', 'done', 'waiting_review']);
});

test('todo group layout can be rearranged by key, saved and reset', () => {
  const { run, listeners } = client();
  const order = (html) => [...html.matchAll(/data-group-key="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(order(run('renderTodo()')), ['today', 'limited', 'upcoming', 'recurring']);
  assert.ok(!run('renderTodo()').includes('reset-todo-layout'));

  // 同じ列の中で前へ、別の列の末尾へ、別の列の先頭へ
  assert.equal(run("moveTodoGroup('limited', 0, 'today')"), true);
  assert.equal(run("moveTodoGroup('today', 1, null)"), true);
  assert.equal(run("moveTodoGroup('recurring', 0, 'limited')"), true);
  assert.equal(run('JSON.stringify(data.todoLayout)'), JSON.stringify([['recurring', 'limited'], ['upcoming', 'today']]));
  // 位置が変わらない移動は保存しない
  assert.equal(run("moveTodoGroup('today', 1, null)"), false);
  assert.equal(run("moveTodoGroup('nope', 0, null)"), false);

  // 片方の列を空にすると、ドロップ先の案内を出す
  run("moveTodoGroup('upcoming', 0, null); moveTodoGroup('today', 0, null);");
  const html = run('renderTodo()');
  assert.deepEqual(order(html), ['recurring', 'limited', 'upcoming', 'today']);
  assert.ok(html.includes('todo-column todo-column-empty" data-layout-column="1"'));
  assert.ok(html.includes('reset-todo-layout'));

  const element = { dataset: { action: 'reset-todo-layout' } };
  listeners.click({ target: { closest: () => element } });
  assert.equal(run('data.todoLayout'), null);
  assert.deepEqual(order(run('renderTodo()')), ['today', 'limited', 'upcoming', 'recurring']);
});

test('normalizeTodoLayout and sanitizeData repair broken layouts', () => {
  const { run } = client();
  assert.equal(run("JSON.stringify(normalizeTodoLayout([['recurring', 'bogus', 'recurring'], 'x', ['today']]))"),
    JSON.stringify([['recurring', 'today', 'limited'], ['upcoming']]));
  assert.equal(run('JSON.stringify(normalizeTodoLayout(null))'), JSON.stringify([['today', 'limited'], ['upcoming', 'recurring']]));
  const { sanitizeData } = require(path.join(root, 'store.js'));
  assert.deepEqual(sanitizeData({ todoLayout: [['upcoming', 'evil"<'], ['today', 'upcoming']] }).todoLayout, [['upcoming'], ['today']]);
  assert.equal(sanitizeData({ todoLayout: 'x' }).todoLayout, null);
  assert.equal(sanitizeData({ todoLayout: [[], [], []] }).todoLayout, null);
  assert.equal(sanitizeData({}).todoLayout, null);
});

test('todo groups can switch between one and two columns', () => {
  const { run, listeners } = client();
  const click = (columns) => listeners.click({ target: { closest: () => ({ dataset: { action: 'set-todo-columns', columns } }) } });
  assert.ok(run('renderTodo()').includes('data-columns="2" aria-pressed="true"'));

  run("moveTodoGroup('recurring', 0, 'limited')");
  click('1');
  assert.equal(run('JSON.stringify(data.todoLayout)'), JSON.stringify([['today', 'recurring', 'limited', 'upcoming']]));
  const html = run('renderTodo()');
  assert.ok(html.includes('todo-columns todo-columns-1'));
  assert.ok(html.includes('data-columns="1" aria-pressed="true"'));
  assert.ok(!html.includes('data-layout-column="1"'));
  // 1列でも並べ替えられ、Alt+→相当の移動(存在しない列)は無視される
  assert.equal(run("moveTodoGroup('upcoming', 0, 'today')"), true);
  assert.equal(run("moveTodoGroup('today', 1, null)"), false);

  click('2');
  assert.equal(run('JSON.stringify(data.todoLayout)'), JSON.stringify([['upcoming', 'today'], ['recurring', 'limited']]));
  click('3');
  assert.equal(run('data.todoLayout.length'), 2);

  // 1列の配置で欠けたキーは唯一の列に足し、保存時も1列のまま残す
  assert.equal(run("JSON.stringify(normalizeTodoLayout([['recurring']]))"), JSON.stringify([['recurring', 'today', 'limited', 'upcoming']]));
  const { sanitizeData } = require(path.join(root, 'store.js'));
  assert.deepEqual(sanitizeData({ todoLayout: [['today', 'limited']] }).todoLayout, [['today', 'limited']]);
});

test('undo restores task and entries without reverting unrelated edits', () => {
  const { run } = client();
  run(`data.tasks = [{id:'a', title:'A'}, {id:'b', title:'B'}];
    data.entries = [{id:'entry', taskId:'a', start:100, end:200}];
    deleteTask('a'); data.tasks[0].title = 'Edited'; undoDeletion();`);
  assert.equal(run("taskById('b').title"), 'Edited');
  assert.equal(run("entryById('entry').taskId"), 'a');
  assert.equal(run('data.tasks.length'), 2);
});

test('stop-at rejects future/before-start times and accepts a past end', () => {
  const { run, listeners } = client();
  run("data.entries = [{id:'r', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:null}];");
  function submit(end) {
    const form = { dataset: { actionSubmit:'stop-at', id:'r' }, values: { end } };
    listeners.submit({ target: { closest: () => form }, preventDefault() {} });
  }
  submit('2099-01-01T12:00');
  assert.equal(run('data.entries[0].end'), null);
  submit('2020-01-01T09:00');
  assert.equal(run('data.entries[0].end'), null);
  submit('2020-01-01T11:00');
  assert.equal(run('data.entries[0].end - data.entries[0].start'), 3600000);
});

test('project estimates compare the same estimated tasks across all time', () => {
  const { run } = client();
  run(`data.tasks = [{id:'a', title:'A', estimateMinutes:60}, {id:'b', title:'B'}];
    data.entries = [{id:'x', taskId:'a', start:0, end:7200000}, {id:'y', taskId:'b', start:0, end:3600000}];`);
  const html = run('renderReport()');
  assert.ok(html.includes('プロジェクト別 見積と実績'));
  assert.ok(html.includes('+1時間'));
});

test('daily backups retain original data and sanitize today/search fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const context = vm.createContext({ require, console, __dirname:root, process:{env:{DATA_DIR:dir}} });
    const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8').replace(/server\.listen\(PORT, HOST,[\s\S]*$/, '');
    vm.runInContext(source, context);
    const run = (code) => vm.runInContext(code, context);
    run('writeData({clients:[],projects:[],tasks:[],entries:[]})');
    run('writeData({clients:[],projects:[],tasks:[{id:"a"}],entries:[]})');
    run('writeData({clients:[],projects:[],tasks:[{id:"b"}],entries:[]})');
    const backups = fs.readdirSync(path.join(dir, 'backups'));
    assert.equal(backups.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0]))).tasks.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'enchanter-data.json'))).tasks[0].id, 'b');
    const { sanitizeData } = require(path.join(root, 'store.js'));
    assert.equal(sanitizeData({tasks:[{todayDate:'bad'}]}).tasks[0].todayDate, null);
    assert.equal(sanitizeData({tasks:[{todayDate:'2026-09-27'}]}).tasks[0].todayDate, '2026-09-27');
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('enchanter-test-'));
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

function loadServerModule(dir, globals = {}) {
  const context = vm.createContext({ require, console, Buffer, URL, __dirname:root, process:{env:{DATA_DIR:dir}}, ...globals });
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8').replace(/server\.listen\(PORT, HOST,[\s\S]*$/, '');
  vm.runInContext(source, context);
  return { context, run: (code) => vm.runInContext(code, context) };
}

test('request body split inside a multibyte character is decoded intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const { context, run } = loadServerModule(dir);
    const text = '{"title":"日本語のタスク"}';
    const bytes = Buffer.from(text, 'utf8');
    const cut = bytes.indexOf(Buffer.from('日')) + 1;
    const req = new EventEmitter();
    req.destroy = () => {};
    const res = { writeHead() {}, end() {} };
    let received = null;
    Object.assign(context, { req, res, onEnd: (body) => { received = body; } });
    run('readBody(req, res, onEnd)');
    req.emit('data', bytes.subarray(0, cut));
    req.emit('data', bytes.subarray(cut));
    req.emit('end');
    assert.equal(received, text);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('request body over the byte limit gets 413 and is not passed on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const { context, run } = loadServerModule(dir);
    const req = new EventEmitter();
    req.destroy = () => {};
    const res = { status: null, writeHead(status) { this.status = status; }, end() {} };
    let called = false;
    Object.assign(context, { req, res, onEnd: () => { called = true; } });
    run('readBody(req, res, onEnd)');
    req.emit('data', Buffer.alloc(run('MAX_BODY') + 1));
    req.emit('end');
    assert.equal(res.status, 413);
    assert.equal(called, false);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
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

function httpRequest(port, { method, path: urlPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitForServer(port) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return await httpRequest(port, { method: 'GET', path: '/api/google/status' });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('server did not start');
}

test('sync-entry answers non-object JSON bodies with 400 and the server keeps running', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir },
    stdio: 'ignore',
  });
  try {
    await waitForServer(port);
    const headers = { 'X-Requested-With': 'enchanter' };
    for (const body of ['null', '[]', '1']) {
      const response = await httpRequest(port, { method: 'POST', path: '/api/calendar/sync-entry', headers, body });
      assert.equal(response.status, 400);
    }
    assert.equal((await httpRequest(port, { method: 'GET', path: '/api/google/status' })).status, 200);
  } finally {
    child.kill();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('todo chips escape planned times instead of inserting them as markup', () => {
  const { run } = client();
  run(`data.tasks = [{id:'p', title:'Planned', status:'todo', plannedStart:'2099-01-01', plannedEnd:'2099-01-01', plannedStartTime:'<img src=x onerror=alert(1)>'}];`);
  const html = run('renderTodo()');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

function ganttClient() {
  const harness = timelineClient();
  harness.run(`data.projects.push({id:'q', name:'動画', color:'#e05a9b', clientId:null});
    data.tasks = [
      {id:'a', title:'デザイン', status:'in_progress', projectId:'p', createdAt:1, plannedStart:'2026-12-21', plannedEnd:'2026-12-24'},
      {id:'b', title:'メール <b>返信</b>', status:'todo', createdAt:2, plannedStart:'2026-12-23', plannedEnd:'2026-12-23', plannedStartTime:'09:00', plannedEndTime:'10:00'},
      {id:'c', title:'終わった件', status:'done', projectId:'q', createdAt:3, plannedStart:'2026-12-14', plannedEnd:'2026-12-22'},
      {id:'d', title:'予定なし', status:'todo', projectId:'q', createdAt:4},
      {id:'e', title:'来月の件', status:'todo', projectId:'q', createdAt:5, plannedStart:'2027-03-01', plannedEnd:'2027-03-02'}
    ];
    ui.tab = 'gantt'; ui.ganttView = 'range'; ui.ganttStart = '2026-12-21'; ui.ganttDays = 14; ui.ganttDate = '2026-12-23';
    ui.ganttCollapsed = []; ui.ganttShowUnplanned = false;`);
  return harness;
}

test('gantt range view groups planned tasks by project and draws named bars with resize handles', () => {
  const { run } = ganttClient();
  const html = run('renderGantt()');
  // プロジェクト名順(Web → 動画)、プロジェクトなしは最後。期間外のタスクは出ない
  assert.ok(html.indexOf('data-key="p"') < html.indexOf('data-key="q"'));
  assert.ok(html.indexOf('data-key="q"') < html.indexOf(`data-key="${run('GANTT_NO_PROJECT_KEY')}"`));
  assert.ok(!html.includes('来月の件'));
  // 横棒にはタスク名と日付が入り、両端のつまみが付く。期間の前から始まる棒は左端を切り、つまみを出さない
  assert.match(html, /<span class="gantt-bar-title">デザイン<\/span><\/span>\s*<span class="gantt-bar-dates">12\/21–12\/24<\/span>/);
  assert.ok(html.includes('data-action-pointer="gantt-resize-start" data-id="a"'));
  assert.ok(html.includes('data-action-pointer="gantt-resize-end" data-id="a"'));
  assert.ok(html.includes('class="gantt-bar done clip-left"'));
  assert.ok(!html.includes('data-action-pointer="gantt-resize-start" data-id="c"'));
  // タスク名はエスケープし、作業中・完了の状態が分かる
  assert.ok(html.includes('メール &lt;b&gt;返信&lt;/b&gt;'));
  assert.ok(html.includes('<span class="gantt-icon" aria-hidden="true">▶</span>'));
  // 予定のないタスクは折りたたんだまとまりに件数だけ出し、開くとドラッグで予定を入れる帯が出る
  assert.ok(html.includes('data-action="gantt-toggle-unplanned" aria-expanded="false"'));
  assert.ok(!html.includes('data-action-pointer="gantt-create"'));
  run('ui.ganttShowUnplanned = true;');
  assert.ok(run('renderGantt()').includes('data-action-pointer="gantt-create" data-id="d"'));
  // 折りたたんだプロジェクトはタスクの行を出さない
  run("ui.ganttCollapsed = ['p'];");
  const collapsed = run('renderGantt()');
  assert.ok(collapsed.includes('data-key="p" aria-expanded="false"'));
  assert.ok(!collapsed.includes('data-id="a"'));
});

test('gantt range view shows the month above the day headings', () => {
  const { run } = ganttClient();
  run("ui.ganttStart = '2099-01-29'; ui.ganttDays = 7;");
  const html = run('renderGantt()');
  assert.ok(html.includes('<span>2099年1月</span>'));
  assert.ok(html.includes('<span>2月</span>'));
  assert.ok(html.indexOf('2099年1月') < html.indexOf('class="gantt-day'));
});

test('gantt rows offer the same start and stop timer buttons as the todo tab', () => {
  const { run } = client();
  run(`data.tasks = [
    {id:'idle', title:'Idle task', status:'todo', plannedStart:'2099-01-10', plannedEnd:'2099-01-10'},
    {id:'busy', title:'Busy task', status:'todo', plannedStart:'2099-01-10', plannedEnd:'2099-01-10'},
    {id:'fin', title:'Finished task', status:'done', plannedStart:'2099-01-10', plannedEnd:'2099-01-10'}
  ];
    data.entries = [{id:'e1', taskId:'busy', start: Date.now() - 60000, end: null}];
    ui.ganttView = 'range'; ui.ganttStart = '2099-01-05'; ui.ganttDays = 28;`);
  const html = run('renderGantt()');
  assert.ok(html.includes('<button class="timer-btn start" data-action="start-timer" data-id="idle">'));
  assert.ok(html.includes('<button class="timer-btn stop" data-action="stop-timer" data-id="e1">'));
  assert.ok(!html.includes('data-action="start-timer" data-id="fin"'));
  assert.ok(!html.includes('data-action="start-timer" data-id="busy"'));
});

test('gantt view switches are validated, remembered and kept in the URL hash', () => {
  const { run, click, listeners } = ganttClient();
  click({ action: 'gantt-view', value: 'day' });
  assert.equal(run('ui.ganttView'), 'day');
  click({ action: 'gantt-view', value: '"><script>' });
  assert.equal(run('ui.ganttView'), 'day');
  assert.ok(run('buildHash()').includes('view=day'));
  click({ action: 'gantt-view', value: 'range' });
  click({ action: 'gantt-days', value: '56' });
  assert.equal(run('ui.ganttDays'), 56);
  click({ action: 'gantt-days', value: '30' });
  assert.equal(run('ui.ganttDays'), 56);
  click({ action: 'gantt-toggle-group', key: 'q' });
  assert.deepEqual(JSON.parse(run('JSON.stringify(ui.ganttCollapsed)')), ['q']);
  click({ action: 'gantt-toggle-group', key: 'q' });
  assert.deepEqual(JSON.parse(run('JSON.stringify(ui.ganttCollapsed)')), []);
  // 日付を選ぶと、その日を含む週から表示する
  listeners.change({ target: { closest: () => ({ dataset: { actionChange: 'gantt-jump' }, value: '2027-01-14' }) } });
  assert.equal(run('ui.ganttStart'), '2027-01-11');
});

test('gantt bars move, resize and get a plan by dragging, and Ctrl+Z undoes the last change', () => {
  const { run, listeners } = ganttClient();
  run('ui.ganttShowUnplanned = true;');
  // 見出し列260px + 14日 × 100px
  const grid = { dataset: { days: '14', start: '2026-12-21' }, getBoundingClientRect: () => ({ left: 0, width: 260 + 1400 }), appendChild() {},
    querySelector: () => ({ getBoundingClientRect: () => ({ width: 260 }) }) };
  const bar = { classList: { add() {}, remove() {} }, style: {}, querySelector: () => null };
  const pointer = (element, clientX) => ({
    target: { closest: (selector) => (selector === '[data-action-pointer]' ? element : null) },
    button: 0, pointerId: 1, clientX, clientY: 0, preventDefault() {},
  });
  const handle = (actionPointer, id) => ({ dataset: { actionPointer, id }, style: { gridRow: '4' },
    closest: (selector) => (selector === '.gantt-grid' ? grid : bar), setPointerCapture() {}, hasPointerCapture: () => false });
  // 棒を2日分右へ動かす
  listeners.pointerdown(pointer(handle('gantt-move', 'a'), 500));
  listeners.pointermove({ pointerId: 1, clientX: 700, clientY: 0 });
  assert.equal(bar.style.gridColumn, '4 / 8');
  listeners.pointerup({ pointerId: 1, clientX: 700, clientY: 0 });
  assert.equal(run("taskById('a').plannedStart + '|' + taskById('a').plannedEnd"), '2026-12-23|2026-12-26');
  // 右端のつまみで終了日を1日延ばす。開始日より前へは縮まない
  listeners.pointerdown(pointer(handle('gantt-resize-end', 'a'), 900));
  listeners.pointermove({ pointerId: 1, clientX: 1000, clientY: 0 });
  listeners.pointerup({ pointerId: 1, clientX: 1000, clientY: 0 });
  assert.equal(run("taskById('a').plannedEnd"), '2026-12-27');
  listeners.pointerdown(pointer(handle('gantt-resize-start', 'b'), 500));
  listeners.pointermove({ pointerId: 1, clientX: 900, clientY: 0 });
  listeners.pointerup({ pointerId: 1, clientX: 900, clientY: 0 });
  assert.equal(run("taskById('b').plannedStart + '|' + taskById('b').plannedEnd"), '2026-12-23|2026-12-23');
  // Ctrl+Zで直前の変更(終了日の延長)を戻す
  run("lastGanttDragUndo = snapshotPlan(taskById('a')); taskById('a').plannedEnd = '2026-12-28';");
  listeners.keydown({ key: 'z', ctrlKey: true, target: { matches: () => false }, preventDefault() {} });
  assert.equal(run("taskById('a').plannedEnd"), '2026-12-27');
  // 予定のないタスクの帯: 12/22〜12/24をドラッグ、クリックだけなら1日
  const track = { dataset: { actionPointer: 'gantt-create', id: 'd' }, style: { gridRow: '9' },
    closest: (selector) => (selector === '.gantt-grid' ? grid : null), setPointerCapture() {}, hasPointerCapture: () => false };
  run("document.createElement = () => ({ classList: { add() {} }, style: {}, querySelector: () => null, remove() {} });");
  listeners.pointerdown(pointer(track, 260 + 150));
  listeners.pointermove({ pointerId: 1, clientX: 260 + 350, clientY: 0 });
  listeners.pointerup({ pointerId: 1, clientX: 260 + 350, clientY: 0 });
  assert.equal(run("taskById('d').plannedStart + '|' + taskById('d').plannedEnd"), '2026-12-22|2026-12-24');
  run("taskById('d').plannedStart = null; taskById('d').plannedEnd = null;");
  listeners.pointerdown(pointer(track, 260 + 1350));
  listeners.pointerup({ pointerId: 1, clientX: 260 + 1350, clientY: 0 });
  assert.equal(run("taskById('d').plannedStart + '|' + taskById('d').plannedEnd"), '2027-01-03|2027-01-03');
});

test('gantt day view shows timed plans on the calendar, edits them and adds a plan from an empty slot', () => {
  const { run, submit, listeners, click, context } = ganttClient();
  run("ui.ganttView = 'day';");
  let html = run('renderGantt()');
  // 時刻つきの予定はカレンダーのブロック、時刻のない予定は終日の帯に出る
  assert.ok(html.includes('class="tlc-block gantt-plan'));
  assert.ok(html.includes('data-action="gantt-plan-edit" data-id="b" data-action-pointer="tlc-move"'));
  assert.match(html, /<div class="gantt-allday">[\s\S]*デザイン[\s\S]*<div class="tlc /);
  // ブロックを押すと時刻の編集パネルが開き、保存で予定の時刻が変わる
  click({ action: 'gantt-plan-edit', id: 'b' });
  html = run('renderGantt()');
  assert.ok(html.includes('data-action-submit="gantt-save-plan" data-id="b"'));
  submit('gantt-save-plan', { date: '2026-12-23', start: '11:00', end: '10:00' }, 'b');
  assert.equal(run("taskById('b').plannedStartTime"), '09:00');
  submit('gantt-save-plan', { date: '2026-12-24', start: '11:00', end: '12:30' }, 'b');
  assert.equal(run("[taskById('b').plannedStart, taskById('b').plannedStartTime, taskById('b').plannedEndTime, ui.ganttDate].join('|')"), '2026-12-24|11:00|12:30|2026-12-24');
  assert.equal(run('ui.ganttEditing'), null);
  // 下端のつまみで終了を12:30から13:07へ: 5分刻みで13:05
  const column = { dataset: { day: '2026-12-24', plan: '1' }, getBoundingClientRect: () => ({ top: 0, height: 1440, left: 0, right: 100 }), appendChild() {} };
  const block = { classList: { add() {}, remove() {} }, style: {}, parentElement: column, querySelector: () => null };
  const pointer = (element, clientY) => ({
    target: { closest: (selector) => (selector === '[data-action-pointer]' ? element : null) },
    button: 0, pointerId: 1, clientX: 50, clientY, preventDefault() {},
  });
  const handle = { dataset: { actionPointer: 'tlc-resize-end', id: 'b' }, closest: (selector) => (selector === '.tlc-col' ? column : block),
    setPointerCapture() {}, hasPointerCapture: () => false };
  listeners.pointerdown(pointer(handle, 750));
  listeners.pointermove({ pointerId: 1, clientX: 50, clientY: 787 });
  listeners.pointerup({ pointerId: 1, clientX: 50, clientY: 787 });
  assert.equal(run("taskById('b').plannedEndTime"), '13:05');
  // 空き時間をクリック: 30分の下書きができ、一覧にない名前なら新しいタスクとして予定を入れる
  const empty = { dataset: { actionPointer: 'tlc-create' }, closest: () => column, setPointerCapture() {}, hasPointerCapture: () => false };
  listeners.pointerdown(pointer(empty, 15 * 60 + 5));
  listeners.pointerup({ pointerId: 1, clientX: 50, clientY: 15 * 60 + 5 });
  assert.equal(run("ui.ganttDraft.start === at('2026-12-24', 15) && ui.ganttDraft.end === at('2026-12-24', 15.5)"), true);
  assert.equal(run('ui.timelineDraft'), null);
  run("ui.ganttDate = '2026-12-24';");
  assert.ok(run('renderGantt()').includes('data-action-submit="gantt-add-plan"'));
  submit('gantt-add-plan', { task: '打ち合わせ', date: '2026-12-24', start: '15:00', end: '15:30' });
  assert.equal(run("data.tasks.filter((task) => task.title === '打ち合わせ').map((task) => [task.plannedStart, task.plannedEnd, task.plannedStartTime, task.plannedEndTime].join('|')).join()"), '2026-12-24|2026-12-24|15:00|15:30');
  assert.equal(run('ui.ganttDraft'), null);
  // 終了時刻のない予定は、動かしても終了時刻を決めないまま開始だけが変わる
  run("taskById('b').plannedStartTime = '20:00'; taskById('b').plannedEndTime = null;");
  context.document.querySelectorAll = (selector) => (selector === '.tlc-col' ? [column] : []);
  const openBlock = { classList: { add() {}, remove() {} }, style: {}, parentElement: column, querySelector: () => null };
  const mover = { dataset: { actionPointer: 'tlc-move', id: 'b' }, closest: (selector) => (selector === '.tlc-col' ? column : openBlock),
    setPointerCapture() {}, hasPointerCapture: () => false };
  listeners.pointerdown(pointer(mover, 20 * 60 + 10));
  listeners.pointermove({ pointerId: 1, clientX: 50, clientY: 21 * 60 + 40 });
  listeners.pointerup({ pointerId: 1, clientX: 50, clientY: 21 * 60 + 40 });
  assert.equal(run("taskById('b').plannedStartTime + '|' + String(taskById('b').plannedEndTime)"), '21:30|null');
  // 「終日にする」で時刻を外す
  click({ action: 'gantt-plan-allday', id: 'b' });
  assert.equal(run("String(taskById('b').plannedStartTime) + '|' + String(taskById('b').plannedEndTime)"), 'null|null');
});

function celebrationClient() {
  const harness = client();
  harness.run(`globalThis.celebrated = [];
    celebrate = (kind, origin, detail) => { celebrated.push({ kind, detail }); };
    document.querySelectorAll = () => [];`);
  harness.kinds = () => JSON.parse(harness.run('JSON.stringify(celebrated.map((item) => item.kind))'));
  harness.details = () => JSON.parse(harness.run('JSON.stringify(celebrated.map((item) => item.detail))'));
  return harness;
}

function elementFor(action, id) {
  return { dataset: { action, id }, getBoundingClientRect: () => ({ left: 10, top: 20, width: 30, height: 40 }) };
}

function clickOn(listeners, action, id) {
  const element = elementFor(action, id);
  listeners.click({ target: { closest: () => element } });
}

test('start-timer celebrates once and stays silent when the task is already running', () => {
  const { run, listeners, kinds } = celebrationClient();
  run(`data.tasks = [{id:'t', title:'T', status:'todo'}]; data.entries = [];`);
  clickOn(listeners, 'start-timer', 't');
  assert.deepEqual(kinds(), ['start']);
  clickOn(listeners, 'start-timer', 't');
  assert.deepEqual(kinds(), ['start']);
});

test('stop-timer celebrates with the elapsed time, and stop-all celebrates once for many timers', () => {
  const { run, listeners, kinds, details } = celebrationClient();
  run(`data.tasks = [{id:'a', title:'A', status:'in_progress'}, {id:'b', title:'B', status:'in_progress'}, {id:'c', title:'C', status:'in_progress'}];
    data.entries = [
      {id:'e1', taskId:'a', start: Date.now() - 60000, end: null},
      {id:'e2', taskId:'b', start: Date.now() - 60000, end: null},
      {id:'e3', taskId:'c', start: Date.now() - 60000, end: null}
    ];`);
  clickOn(listeners, 'stop-timer', 'e1');
  assert.deepEqual(kinds(), ['stop']);
  assert.match(details()[0], /^0:01:/);
  clickOn(listeners, 'stop-timer', 'e1');
  assert.deepEqual(kinds(), ['stop']);
  clickOn(listeners, 'stop-all-timers', null);
  assert.deepEqual(kinds(), ['stop', 'stop']);
  assert.equal(details()[1], '2件');
});

test('completion outranks stop: cycling into done stops the timer with a complete celebration only', () => {
  const { run, listeners, kinds } = celebrationClient();
  run(`data.tasks = [{id:'a', title:'A', status:'waiting_review'}];
    data.entries = [{id:'e', taskId:'a', start: Date.now() - 5000, end: null}];`);
  clickOn(listeners, 'cycle-status', 'a');
  assert.equal(run("taskById('a').status"), 'done');
  assert.notEqual(run("data.entries[0].end"), null);
  assert.deepEqual(kinds(), ['complete']);
});

test('cycling through non-done states and leaving done celebrate nothing', () => {
  const { run, listeners, kinds } = celebrationClient();
  run(`data.tasks = [{id:'a', title:'A', status:'todo'}]; data.entries = [];`);
  clickOn(listeners, 'cycle-status', 'a');
  clickOn(listeners, 'cycle-status', 'a');
  assert.deepEqual(kinds(), []);
  clickOn(listeners, 'cycle-status', 'a');
  assert.deepEqual(kinds(), ['complete']);
  clickOn(listeners, 'cycle-status', 'a');
  assert.equal(run("taskById('a').status"), 'todo');
  assert.deepEqual(kinds(), ['complete']);
});

test('kanban arrow keys celebrate only when moving into done', () => {
  const { run, listeners, kinds } = celebrationClient();
  run(`data.tasks = [{id:'k', title:'K', status:'waiting_review'}]; data.entries = [];`);
  const card = { dataset: { id: 'k' }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
  const press = (key) => listeners.keydown({
    key, preventDefault() {},
    target: { matches: () => false, isContentEditable: false, closest: (selector) => (selector === '.kanban-card' ? card : null) },
  });
  press('ArrowRight');
  assert.deepEqual(kinds(), ['complete']);
  press('ArrowLeft');
  assert.equal(run("taskById('k').status"), 'waiting_review');
  assert.deepEqual(kinds(), ['complete']);
});

test('kanban drop into done celebrates once and dropping within done does not repeat it', () => {
  const { run, kinds } = celebrationClient();
  run(`data.tasks = [{id:'d', title:'D', status:'waiting_review'}]; data.entries = [];`);
  run(`globalThis.doneColumn = { dataset: { status: 'done' }, querySelectorAll: () => [] };
    document.elementFromPoint = () => ({ closest: (selector) => (selector === '.kanban-column' ? doneColumn : null) });`);
  const drag = () => run(`kanbanDrag = { pointerId: 1, taskId: 'd', started: true, overColumn: null,
    element: { classList: { remove() {} }, style: {}, hasPointerCapture: () => false, releasePointerCapture() {} } };`);
  drag();
  run('finishKanbanDrag({ pointerId: 1, clientX: 5, clientY: 6 }, true)');
  assert.equal(run("taskById('d').status"), 'done');
  assert.deepEqual(kinds(), ['complete']);
  drag();
  run('finishKanbanDrag({ pointerId: 1, clientX: 5, clientY: 6 }, true)');
  assert.deepEqual(kinds(), ['complete']);
});

test('stop-at form celebrates stop only when the end time is accepted', () => {
  const { run, listeners, kinds } = celebrationClient();
  run("data.entries = [{id:'r', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:null}];");
  const form = (end) => ({ dataset: { actionSubmit: 'stop-at', id: 'r' }, values: { end },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) });
  listeners.submit({ target: { closest: () => form('2099-01-01T12:00') }, preventDefault() {} });
  assert.deepEqual(kinds(), []);
  listeners.submit({ target: { closest: () => form('2020-01-01T11:00') }, preventDefault() {} });
  assert.deepEqual(kinds(), ['stop']);
});

test('merge import adds only new ids and keeps existing data', () => {
  const { run } = client();
  run(`data.clients = [{id:'c1', name:'既存'}]; data.tasks = [{id:'t1', title:'既存タスク'}];
    applyMerge(planMerge({clients:[{id:'c1', name:'上書きしない'}, {id:'c2', name:'新規'}], tasks:[{id:'t1', title:'X'}, {id:'t2', title:'新規タスク'}]}));`);
  assert.equal(run("data.clients.find(c => c.id === 'c1').name"), '既存');
  assert.equal(run('data.clients.length'), 2);
  assert.equal(run('data.tasks.length'), 2);
  run(`applyMerge(planMerge({tasks:[{id:'t2', title:'again'}]}));`);
  assert.equal(run('data.tasks.length'), 2);
});

test('pasted checklist lines become separate subtasks', () => {
  const { run } = client();
  const lines = run(`parseChecklistLines('- [ ] 一つ目\\n- [x] 二つ目\\n\\n・三つ目\\n1. 四つ目')`);
  assert.deepEqual([...lines], ['一つ目', '二つ目', '三つ目', '四つ目']);
  run(`data.tasks = [{id:'t', title:'T'}]; addSubtasks('t', ['a', 'b']);`);
  assert.equal(run("taskById('t').subtasks.length"), 2);
});

test('inbox endpoints list sanitized files and move them only with the CSRF header', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-inbox-'));
  const inbox = path.join(dir, 'imports');
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'a.json'), JSON.stringify({ tasks: [{ id: 'x', title: 'X', status: 'bogus' }] }));
  fs.writeFileSync(path.join(inbox, 'broken.json'), '{');
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), INBOX_DIR: inbox, BROWSER: 'none', NO_OPEN: '1' },
    stdio: 'ignore',
  });
  try {
    let list;
    for (let i = 0; i < 50 && !list; i++) {
      try { list = await (await fetch(`http://127.0.0.1:${port}/api/inbox`)).json(); } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.equal(list.files.length, 2);
    assert.equal(list.files[0].content.tasks[0].status, 'todo');
    assert.equal(list.files[1].error, 'invalid');
    const noHeader = await fetch(`http://127.0.0.1:${port}/api/inbox/done`, { method: 'POST', body: '{"name":"a.json"}' });
    assert.equal(noHeader.status, 400);
    const bad = await fetch(`http://127.0.0.1:${port}/api/inbox/done`, { method: 'POST', headers: { 'X-Requested-With': 'enchanter' }, body: '{"name":"../a.json"}' });
    assert.equal(bad.status, 400);
    const ok = await fetch(`http://127.0.0.1:${port}/api/inbox/done`, { method: 'POST', headers: { 'X-Requested-With': 'enchanter' }, body: '{"name":"a.json"}' });
    assert.equal((await ok.json()).moved, true);
    assert.ok(fs.existsSync(path.join(inbox, '取り込み済み', 'a.json')));
  } finally {
    child.kill();
  }
});

test('a failed inbox move answers 500 and leaves the server running', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-inbox-'));
  const inbox = path.join(dir, 'imports');
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'a.json'), '{}');
  fs.writeFileSync(path.join(inbox, '取り込み済み'), 'フォルダーを作れなくする');
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), INBOX_DIR: inbox },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { await fetch(`http://127.0.0.1:${port}/api/inbox`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    const moved = await fetch(`http://127.0.0.1:${port}/api/inbox/done`, { method: 'POST', headers: { 'X-Requested-With': 'enchanter' }, body: '{"name":"a.json"}' });
    assert.equal(moved.status, 500);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/inbox`)).status, 200);
  } finally {
    child.kill();
  }
});

// checkInboxを本物のsave()で動かす。putは1回ごとのPUTの応答ステータス
function inboxClient(putStatuses) {
  const harness = client();
  const log = { puts: 0, moved: [] };
  const respond = (status, value, revision) => ({
    status, ok: status < 300, json: async () => value,
    headers: { get: (name) => (name === 'X-Data-Revision' ? revision : null) },
  });
  harness.context.fetch = async (url, options = {}) => {
    if (url === '/api/inbox') {
      return respond(200, { files: [{ name: 'a.json', content: { tasks: [{ id: 'inbox-task', title: 'X', status: 'todo' }] } }] });
    }
    if (url === '/api/inbox/done') {
      log.moved.push(JSON.parse(options.body).name);
      return respond(200, { moved: true });
    }
    if (options.method === 'PUT') return respond(putStatuses[log.puts++] ?? 204, null, 'next');
    return respond(200, { tasks: [] }, 'next');
  };
  harness.run("save = realSave; dataRevision = 'old';");
  harness.hasTask = () => harness.run("data.tasks.some((task) => task.id === 'inbox-task')");
  return { ...harness, log };
}

test('checkInbox moves the file only after the import has been saved', async () => {
  const { run, log, hasTask } = inboxClient([]);
  await run('checkInbox()');
  assert.equal(log.puts, 1);
  assert.deepEqual(log.moved, ['a.json']);
  assert.ok(hasTask());
  assert.match(run('ui.inboxNotice'), /タスク 1 件/);
});

test('checkInbox keeps the file when a 409 throws the import away, then imports it next time', async () => {
  const { run, log, hasTask } = inboxClient([409]);
  await run('checkInbox()');
  assert.equal(log.puts, 1);
  assert.deepEqual(log.moved, []);
  assert.equal(hasTask(), false);
  await run('checkInbox()');
  assert.deepEqual(log.moved, ['a.json']);
  assert.ok(hasTask());
});

test('checkInbox keeps the file when saving fails and saves again before moving it', async () => {
  const { run, log } = inboxClient([500]);
  await run('checkInbox()');
  assert.deepEqual(log.moved, []);
  await run('checkInbox()');
  assert.equal(log.puts, 2);
  assert.deepEqual(log.moved, ['a.json']);
  assert.equal(run("data.tasks.filter((task) => task.id === 'inbox-task').length"), 1);
});

test('checkInbox waits while the user is editing', async () => {
  const { run, log, hasTask } = inboxClient([]);
  run("ui.editingTask = 'other';");
  await run('checkInbox()');
  assert.equal(log.puts, 0);
  assert.deepEqual(log.moved, []);
  assert.equal(hasTask(), false);
});

test('clicking a tag chip toggles the tag filter', () => {
  const { run, listeners } = client();
  run(`data.tasks = [{id:'t', title:'T', status:'todo', tags:['2人']}];`);
  const el = { dataset: { action: 'filter-by-tag', tag: '2人' } };
  const event = { target: { closest: () => el } };
  listeners.click(event);
  assert.equal(run('ui.todoFilterTag'), '2人');
  listeners.click(event);
  assert.equal(run('ui.todoFilterTag'), '');
  assert.ok(run('tagChips(data.tasks[0])').includes('data-action="filter-by-tag"'));
});

test('checklist progress board lists unfinished checklists first', () => {
  const { run } = client();
  const html = run(`checklistProgressBoard([
    {id:'a', title:'Half', status:'todo', subtasks:[{id:'1', title:'x', done:true}, {id:'2', title:'y', done:false}]},
    {id:'b', title:'None', status:'todo', subtasks:[{id:'3', title:'z', done:false}]},
    {id:'c', title:'NoList', status:'todo'}
  ])`);
  assert.ok(html.indexOf('None') < html.indexOf('Half'));
  assert.ok(!html.includes('NoList'));
  assert.ok(html.includes('1/3'));
});

test('an edit made while an external-change check is running is not dropped silently', async () => {
  const alerts = [];
  const context = vm.createContext({
    console, URL, URLSearchParams, structuredClone, setInterval() {},
    window: { addEventListener() {} },
    document: { addEventListener() {}, hidden: false, activeElement: null },
    alert: (message) => alerts.push(message),
  });
  for (const file of clientScripts()) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    vm.runInContext(file === 'js/main.js' ? source.replace(/init\(\);\s*$/, '') : source, context, { filename: file });
  }
  const json = (status, value, revision) => ({
    status, ok: status < 300, json: async () => value,
    headers: { get: (name) => (name === 'X-Data-Revision' ? revision : null) },
  });
  context.fetch = async (url, options = {}) => {
    if (url === '/api/data/revision') return json(200, { revision: 'cli' });
    if (options.method === 'PUT') return json(options.headers['If-Match'] === 'cli' ? 204 : 409, null, 'cli');
    return json(200, { tasks: [{ id: 'cli-task', title: 'CLI' }] }, 'cli');
  };
  vm.runInContext("renderAll = () => {}; dataRevision = 'browser'; checkExternalChange(); data.tasks.push({id:'local'}); save();", context);
  await vm.runInContext('saveChain', context);
  assert.equal(alerts.length, 1);
  assert.equal(vm.runInContext("data.tasks.map((task) => task.id).join()", context), 'cli-task');
});

test('deleting synced entries deletes their calendar events and forgets the mapping', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const mapFile = path.join(dir, 'google-sync-map.json');
    fs.writeFileSync(mapFile, JSON.stringify({ gone: 'ev-gone', kept: 'ev-kept', other: 'ev-other', failing: 'ev-fail' }));
    const calls = [];
    const fetch = async (url, options) => {
      calls.push(`${options.method} ${url.split('/').pop()}`);
      const status = { 'ev-gone': 410, 'ev-fail': 500 }[url.split('/').pop()] || 204;
      return { ok: status < 300, status };
    };
    const { run } = loadServerModule(dir, { fetch, console: { error() {} } });
    const result = await run("deleteCalendarEvents('token', ['kept', 'gone', 'failing', 'never-synced'])");
    assert.deepEqual(calls, ['DELETE ev-kept', 'DELETE ev-gone', 'DELETE ev-fail']);
    assert.equal(result.deleted, 2);
    assert.equal(result.failed, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(mapFile, 'utf8')), { other: 'ev-other', failing: 'ev-fail' });
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('delete-entries rejects malformed bodies and requires a Google connection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir },
    stdio: 'ignore',
  });
  try {
    await waitForServer(port);
    const request = (body, headers = { 'X-Requested-With': 'enchanter' }) =>
      httpRequest(port, { method: 'POST', path: '/api/calendar/delete-entries', headers, body });
    assert.equal((await request(JSON.stringify({ entryIds: ['a'] }), {})).status, 400);
    for (const body of ['null', '{}', '{"entryIds":"a"}', '{"entryIds":[1]}']) {
      assert.equal((await request(body)).status, 400);
    }
    assert.equal((await request(JSON.stringify({ entryIds: ['a'] }))).status, 409);
  } finally {
    child.kill();
    fs.rmSync(dir, {recursive:true, force:true});
  }
});

test('deleting entries or tasks asks the server to delete calendar events; undo re-syncs them', () => {
  const { run, listeners } = client();
  run(`var requests = []; var synced = [];
    fetch = (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return Promise.resolve(); };
    syncEntryToGoogle = (entry) => synced.push(entry.id);
    ui.googleStatus.connected = true;
    data.tasks = [{id:'a', title:'A'}, {id:'b', title:'B'}];
    data.entries = [
      {id:'a1', taskId:'a', start:100, end:200},
      {id:'b1', taskId:'b', start:100, end:200},
      {id:'b2', taskId:'b', start:300, end:400}
    ];`);
  const button = { dataset: { action: 'del-entry', id: 'a1' } };
  listeners.click({ target: { closest: () => button } });
  run("deleteTask('b');");
  assert.deepEqual(JSON.parse(run('JSON.stringify(requests)')), [
    { url: '/api/calendar/delete-entries', body: { entryIds: ['a1'] } },
    { url: '/api/calendar/delete-entries', body: { entryIds: ['b1', 'b2'] } },
  ]);
  run('undoDeletion();');
  assert.equal(run("synced.join(',')"), 'b1,b2');

  run("requests = []; ui.googleStatus.connected = false; deleteTask('b');");
  assert.equal(run('requests.length'), 0);
});

test('task links: form input is parsed, unsafe URLs are dropped, chips open in a new tab', () => {
  const { run } = client();
  const links = run(`parseLinks('仕様書 https://example.com/spec?a=1&b=2\\nhttps://docs.example.com/x\\njavascript:alert(1)\\nhttps://example.com/spec?a=1&b=2\\nメモだけ')`);
  assert.deepEqual(JSON.parse(JSON.stringify(links)), [
    { url: 'https://example.com/spec?a=1&b=2', title: '仕様書' },
    { url: 'https://docs.example.com/x', title: null },
  ]);
  run(`data.tasks = [{id:'t', title:'T', status:'todo', links:${JSON.stringify(links)}}];`);
  assert.equal(run('linksToText(data.tasks[0].links)'), '仕様書 https://example.com/spec?a=1&b=2\nhttps://docs.example.com/x');
  const html = run('renderTodo()');
  assert.ok(html.includes('href="https://example.com/spec?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"'));
  assert.ok(html.includes('🔗 docs.example.com'));
  run("ui.todoSearch = 'docs.example';");
  assert.equal(run('applyTodoFilters(data.tasks).length'), 1);
  const multi = run(`parseLinks('メモ https://a.example.com https://b.example.com')`);
  assert.deepEqual(JSON.parse(JSON.stringify(multi)), [
    { url: 'https://a.example.com/', title: 'メモ' },
    { url: 'https://b.example.com/', title: null },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(run(`parseLinks(linksToText(parseLinks('メモ https://a.example.com https://b.example.com')))`))), JSON.parse(JSON.stringify(multi)));
  run(`data.tasks[0].links.push({url:'javascript:alert(1)', title:'x'});`);
  assert.ok(!run('renderTodo()').includes('javascript:'));
  run("ui.todoSearch = ''; ui.editingTask = 't';");
  assert.ok(run('renderTodo()').includes('name="links"'));
});

test('sanitizeData keeps only http(s) links with normalized titles', () => {
  const { sanitizeData } = require(path.join(root, 'store.js'));
  const task = sanitizeData({ tasks: [{ id: 'a', links: [
    { url: 'https://example.com', title: '  資料 ' },
    { url: 'javascript:alert(1)', title: 'x' },
    { url: 'not a url' },
    { url: 'https://example.com/', title: 'dup' },
    'https://bare.example.com',
    { url: 'http://b.example.com/a"b', title: '' },
  ] }] }).tasks[0];
  assert.deepEqual(task.links, [
    { url: 'https://example.com/', title: '資料' },
    { url: 'http://b.example.com/a%22b', title: null },
  ]);
  assert.deepEqual(sanitizeData({ tasks: [{ id: 'b' }] }).tasks[0].links, []);
});

const LOCAL_LINK_SAMPLES = [
  'D:\\YouTube\\zundamon-video\\kaihen\\talk-intro\\talk-intro.mp4',
  'D:/a b/日本語 #1?&+,=%.mp4',
  'd:\\x\\..\\y.png',
  'file:///D:/a%20b/c.mp4',
  'file:///D:/a b/日本.mp4',
  'file://localhost/D:/a.mp4',
  'https://example.com/a b',
];

test('sanitizeData accepts Windows paths and file URLs as normalized file URLs and rejects the rest', () => {
  const { sanitizeData, safeLinkUrl } = require(path.join(root, 'store.js'));
  const { pathToFileURL } = require('node:url');
  const task = sanitizeData({ tasks: [{ id: 'a', links: [
    { url: 'D:\\YouTube\\zundamon-video\\kaihen\\talk-intro\\talk-intro.mp4', title: '動画' },
    { url: 'D:/YouTube/zundamon-video/kaihen/talk-intro/talk-intro.mp4', title: '重複' },
    { url: 'file:///D:/%E5%8B%95%E7%94%BB/a%20b.mp4' },
    { url: 'file://server/share/a.mp4' },
    { url: 'file:///D:/a%2Fb.mp4' },
    { url: 'file:///D:/a.mp4#x' },
    { url: 'D:relative.mp4' },
    { url: 'javascript:alert(1)' },
    { url: 'D:\\a\u0000b.mp4' },
    { url: 'e:\\小文字\\x.mp4' },
    { url: 'file:///e:/%E5%B0%8F%E6%96%87%E5%AD%97/x.mp4' },
  ] }] }).tasks[0];
  // ドライブ名はブラウザのURLと同じく大文字にそろえる
  assert.deepEqual(task.links, [
    { url: 'file:///D:/YouTube/zundamon-video/kaihen/talk-intro/talk-intro.mp4', title: '動画' },
    { url: 'file:///D:/%E5%8B%95%E7%94%BB/a%20b.mp4', title: null },
    { url: 'file:///E:/%E5%B0%8F%E6%96%87%E5%AD%97/x.mp4', title: null },
  ]);
  // 空白・日本語・#・?・%などはurl.pathToFileURLと同じ形になる([ ] ^ ~ はNodeだけがエンコードするので対象外)
  for (const sample of ['D:\\a b\\日本語 #1?&+,=%.mp4', 'D:\\YouTube\\talk-intro.mp4', 'C:\\Users\\x\\(1){3}.png']) {
    assert.equal(safeLinkUrl(sample), pathToFileURL(sample, { windows: true }).href, sample);
  }
  const { run } = client();
  for (const sample of LOCAL_LINK_SAMPLES) {
    const once = safeLinkUrl(sample);
    assert.equal(safeLinkUrl(once), once, sample);
    // 画面(js/domain.js)とサーバー(store.js)で結果が一致する
    assert.equal(run(`safeLinkUrl(${JSON.stringify(sample)})`), once, sample);
  }
});

test('local file links: parsed from the form, shown as Windows paths, opened through the server', async () => {
  const { context, listeners, run } = client();
  const links = run(`parseLinks(${JSON.stringify('イントロ D:\\YouTube\\talk intro\\talk-intro.mp4\nD:/動画/a.mp4 https://example.com/x\n"E:\\引用 符\\b.srt"')})`);
  assert.deepEqual(JSON.parse(JSON.stringify(links)), [
    { url: 'file:///D:/YouTube/talk%20intro/talk-intro.mp4', title: 'イントロ' },
    { url: 'https://example.com/x', title: null },
    { url: 'file:///D:/%E5%8B%95%E7%94%BB/a.mp4', title: null },
    { url: 'file:///E:/%E5%BC%95%E7%94%A8%20%E7%AC%A6/b.srt', title: null },
  ]);
  run(`data.tasks = [{id:'t', title:'T', status:'todo', links:${JSON.stringify(links)}}];`);
  const text = run('linksToText(data.tasks[0].links)');
  assert.ok(text.startsWith('イントロ D:\\YouTube\\talk intro\\talk-intro.mp4\n'));
  assert.deepEqual(JSON.parse(JSON.stringify(run(`parseLinks(${JSON.stringify(text)})`))), JSON.parse(JSON.stringify(links)));
  const html = run('renderTodo()');
  assert.ok(html.includes('href="file:///D:/YouTube/talk%20intro/talk-intro.mp4" data-action="open-local-file" title="D:\\YouTube\\talk intro\\talk-intro.mp4">🔗 イントロ</a>'));
  assert.ok(html.includes('title="D:\\動画\\a.mp4">🔗 a.mp4</a>'));
  assert.ok(html.includes('href="https://example.com/x" target="_blank" rel="noopener noreferrer"'));

  const requests = [];
  context.fetch = async (url, options) => { requests.push({ url, options }); return { ok: true }; };
  let prevented = false;
  const element = { dataset: { action: 'open-local-file' }, getAttribute: (name) => (name === 'href' ? links[0].url : null) };
  listeners.click({ target: { closest: () => element }, preventDefault: () => { prevented = true; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(prevented);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/open-local');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers['X-Requested-With'], 'enchanter');
  assert.deepEqual(JSON.parse(requests[0].options.body), { url: links[0].url });

  const alerts = [];
  context.alert = (message) => alerts.push(message);
  context.fetch = async () => ({ ok: false, json: async () => ({ error: 'この種類のファイルは開けません: a.exe' }) });
  listeners.click({ target: { closest: () => element }, preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(alerts, ['この種類のファイルは開けません: a.exe']);
});

test('POST /api/open-local opens only registered files with allowed extensions that exist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  const { pathToFileURL } = require('node:url');
  const { run } = loadServerModule(dir);
  const server = run('server');
  try {
    const video = path.join(dir, '動画 1.mp4');
    const program = path.join(dir, 'tool.exe');
    const folder = path.join(dir, 'folder.mp4');
    fs.writeFileSync(video, '');
    fs.writeFileSync(program, '');
    fs.mkdirSync(folder);
    const unregistered = path.join(dir, 'other.mp4');
    fs.writeFileSync(unregistered, '');
    const linkOf = (file) => ({ url: pathToFileURL(file).href });
    run(`writeData(${JSON.stringify({ tasks: [{ id: 't', links: [linkOf(video), linkOf(program), linkOf(folder), linkOf(path.join(dir, 'missing.mp4'))] }] })})`);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'enchanter-data.json'), 'utf8')).tasks[0].links.map((link) => link.url);
    assert.equal(stored.length, 4);
    run('globalThis.opened = []; openWithDefaultApp = (file) => opened.push(file);');
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const headers = { 'X-Requested-With': 'enchanter', 'Content-Type': 'application/json' };
    const open = (url, extra = {}) => httpRequest(port, { method: 'POST', path: '/api/open-local', headers: { ...headers, ...extra }, body: JSON.stringify({ url }) });

    assert.equal((await httpRequest(port, { method: 'POST', path: '/api/open-local', body: JSON.stringify({ url: stored[0] }) })).status, 400);
    assert.equal((await httpRequest(port, { method: 'GET', path: '/api/open-local' })).status, 405);
    assert.equal((await open(pathToFileURL(unregistered).href)).status, 403);
    assert.equal((await open('https://example.com/')).status, 400);
    assert.equal((await open(stored[1])).status, 403);
    assert.equal((await open(stored[2])).status, 404);
    assert.equal((await open(stored[3])).status, 404);
    // 上限を超えた本文は413を返して接続を切る(応答より先に切断が届くこともある)
    const oversized = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/open-local', headers, agent: false }, (res) => {
        res.on('error', () => {});
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', (error) => resolve(error.code));
      req.end('x'.repeat(run('MAX_OPEN_LOCAL_BODY') + 1));
    });
    assert.ok(oversized === 413 || oversized === 'ECONNRESET' || oversized === 'EPIPE', String(oversized));
    assert.deepEqual(JSON.parse(JSON.stringify(run('opened'))), []);

    assert.equal((await open(stored[0])).status, 204);
    assert.deepEqual(JSON.parse(JSON.stringify(run('opened'))), [fs.realpathSync(video)]);
    // 表記の違うURL(エンコードなし・ドライブ名が小文字)でも、正規化して登録済みのリンクと照合する
    const otherSpelling = decodeURI(stored[0]).replace(/^file:\/\/\/([A-Z]):/, (_, drive) => `file:///${drive.toLowerCase()}:`);
    assert.notEqual(otherSpelling, stored[0]);
    assert.equal((await open(otherSpelling)).status, 204);
    assert.equal(run('opened.length'), 2);
    assert.equal(run("isOpenableLocalFile('C:\\\\a.exe:x.mp4')"), false);
    assert.equal(run("isOpenableLocalFile('C:\\\\a\\\\b.MP4')"), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 画像候補の比較 ---------- */

const IMG_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';
const IMG_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg';

test('sanitizeData keeps image candidates with a stored file or http(s) URL and a valid pick', () => {
  const { sanitizeData } = require(path.join(root, 'store.js'));
  const task = sanitizeData({ tasks: [{ id: 't', images: [
    { id: 'a', file: IMG_A, url: 'https://ignored.example.com/a.png', label: '  A案 ', mark: 'good', addedAt: 5 },
    { id: 'b', url: 'https://example.com/b.png', mark: 'bogus', note: ' ' },
    { id: 'c', file: '../server.js' },
    { id: 'd', url: 'javascript:alert(1)' },
    { id: 'a', file: IMG_B },
    null,
  ], pickedImageId: 'c' }] }).tasks[0];
  assert.deepEqual(task.images.slice(0, 2).map(({ addedAt, ...image }) => image), [
    { id: 'a', file: IMG_A, url: null, label: 'A案', note: null, mark: 'good' },
    { id: 'b', file: null, url: 'https://example.com/b.png', label: null, note: null, mark: null },
  ]);
  assert.equal(task.images.length, 3);
  assert.notEqual(task.images[2].id, 'a'); // 重複したidは振り直す
  assert.equal(task.pickedImageId, null); // 捨てた候補は採用として残さない
  assert.equal(sanitizeData({ tasks: [{ id: 'u', images: [{ id: 'x', file: IMG_A }], pickedImageId: 'x' }] }).tasks[0].pickedImageId, 'x');
  assert.deepEqual(sanitizeData({ tasks: [{ id: 'v' }] }).tasks[0].images, []);
});

test('image candidates: marks, a single pick, moving and removing', () => {
  const { run } = client();
  run(`data.tasks = [{id:'t', title:'サムネイルを選ぶ', status:'todo'}];
    addTaskImages(taskById('t'), [{file:'${IMG_A}', label:'A'}, {url:'https://example.com/b.png'}, {url:'https://example.com/b.png'}, {url:'javascript:alert(1)'}, {file:'../x.png'}]);`);
  assert.equal(run('data.tasks[0].images.length'), 2);
  const [a, b] = JSON.parse(run('JSON.stringify(data.tasks[0].images.map((image) => image.id))'));
  run(`togglePickImage(taskById('t'), '${a}');`);
  assert.equal(run('data.tasks[0].pickedImageId'), a);
  run(`togglePickImage(taskById('t'), '${b}');`);
  assert.equal(run('data.tasks[0].pickedImageId'), b); // 採用は1件だけ
  run(`toggleImageMark(taskById('t'), '${b}', 'out');`);
  assert.equal(run('data.tasks[0].pickedImageId'), null); // 外したら採用も外れる
  run(`toggleImageMark(taskById('t'), '${a}', 'good'); ui.compareFilter = 'good';`);
  assert.deepEqual(JSON.parse(run(`JSON.stringify(visibleCompareImages(taskById('t')).map((image) => image.id))`)), [a]);
  run(`ui.compareFilter = 'hide-out'; togglePickImage(taskById('t'), '${b}');`);
  assert.equal(run(`taskById('t').images[1].mark`), null); // 採用すると「外す」は解除
  assert.equal(run(`moveTaskImage(taskById('t'), '${b}', -1)`), true);
  assert.equal(run('data.tasks[0].images[0].id'), b);
  assert.equal(run(`moveTaskImage(taskById('t'), '${b}', -1)`), false);
  run(`removeTaskImage(taskById('t'), '${b}');`);
  assert.equal(run('data.tasks[0].images.length'), 1);
  assert.equal(run('data.tasks[0].pickedImageId'), null);
});

test('image candidates accept only http(s) URLs even though task links also accept local files', () => {
  const { run } = client();
  run(`data.tasks = [{id:'t', title:'T', status:'todo', links:[{url:'file:///D:/a.png', title:'ローカル'}, {url:'https://example.com/b.png', title:'B'}]}];`);
  // 資料リンクのローカル画像は比較ボードの取り込み候補に出さない(サーバーのsanitizeImagesが捨てるため)
  assert.deepEqual(JSON.parse(run(`JSON.stringify(linkImageCandidates(taskById('t')).map((link) => link.url))`)), ['https://example.com/b.png']);
  assert.equal(run(`addTaskImages(taskById('t'), [{url:'file:///D:/a.png'}, {url:'D:\\c.png'}]).length`), 0);
  assert.equal(run(`imageSrc({ url: 'file:///D:/a.png' })`), null);
  assert.equal(run(`imageSrc({ url: 'https://example.com/b.png' })`), 'https://example.com/b.png');
});

test('todo rows and the compare board render escaped candidates, and the board opens from the hash', () => {
  const { run } = client();
  run(`data.tasks = [{id:'t', title:'<b>サムネ</b>', status:'todo', links:[{url:'https://example.com/c.webp?x=1', title:'C案'}, {url:'https://example.com/doc', title:null}],
    images:[{id:'i1', file:'${IMG_A}', url:null, label:'"><img src=x onerror=alert(1)>', note:'<script>', mark:'good'},
            {id:'i2', file:null, url:'https://example.com/b.png?a=1&b=2', label:null, note:null, mark:'out'}],
    pickedImageId:'i1'}, {id:'empty', title:'画像なし', status:'todo'}];`);
  const row = run('renderTodo()');
  assert.ok(row.includes(`src="/api/images/${IMG_A}"`));
  assert.ok(row.includes('src="https://example.com/b.png?a=1&amp;b=2"'));
  assert.ok(row.includes('referrerpolicy="no-referrer"'));
  assert.ok(row.includes('🏆 採用: &quot;&gt;&lt;img'));
  assert.ok(!row.includes('<img src=x'));
  assert.ok(row.includes('🖼 画像候補を追加')); // 候補が無いタスクにも(行のメニューに)追加の入口がある
  assert.equal(run('renderCompareOverlay()'), '');

  run(`location = { hash: '#kanban?compare=t', pathname: '/', search: '' };`);
  run('applyHash();');
  assert.equal(run('ui.compareTaskId'), 't');
  assert.ok(run('buildHash()').includes('compare=t'));
  const board = run('renderCompareOverlay()');
  assert.ok(board.includes('&lt;b&gt;サムネ&lt;/b&gt;'));
  assert.ok(board.includes('&lt;script&gt;'));
  assert.ok(!board.includes('<script>'));
  assert.ok(board.includes('🔗 資料リンクの画像 1件を候補に追加'));
  assert.ok(board.includes('に決めて完了'));
  assert.ok(board.includes('data-action-change="image-files"'));
  run(`ui.compareFocusId = 'i2';`);
  assert.ok(run('renderCompareOverlay()').includes('compare-focus'));
  run(`location = { hash: '#kanban', pathname: '/', search: '' }; applyHash();`);
  assert.equal(run('ui.compareTaskId'), null);
  run(`openCompare('missing');`);
  assert.equal(run('ui.compareTaskId'), null);
});

test('compare board clicks change marks and completing with a pick closes the board', () => {
  const { run, listeners } = client();
  run(`data.tasks = [{id:'t', title:'T', status:'todo', links:[{url:'https://example.com/c.png', title:'C案'}],
    images:[{id:'i1', file:'${IMG_A}', url:null, label:null, note:null, mark:null}], pickedImageId:null}];`);
  const click = (dataset) => {
    const element = { dataset };
    listeners.click({ target: { closest: (selector) => (selector === '[data-action]' ? element : null) } });
  };
  click({ action: 'compare-open', id: 't' });
  assert.equal(run('ui.compareTaskId'), 't');
  click({ action: 'image-mark', id: 'i1', mark: 'good' });
  assert.equal(run('data.tasks[0].images[0].mark'), 'good');
  click({ action: 'image-from-links', id: 't' });
  assert.equal(run('data.tasks[0].images[1].label'), 'C案');
  click({ action: 'image-delete', id: 'i1' });
  assert.equal(run('data.tasks[0].images.length'), 2); // 1回目は確認状態
  click({ action: 'image-pick', id: 'i1' });
  assert.equal(run('data.tasks[0].pickedImageId'), 'i1');
  click({ action: 'compare-complete', id: 't' });
  assert.equal(run('data.tasks[0].status'), 'done');
  assert.equal(run('ui.compareTaskId'), null);
});

test('unused image files are removed only when no data or backup refers to them', () => {
  const { createStore } = require(path.join(root, 'store.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const store = createStore(dir);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const [used, backedUp, unused, fresh] = [png, png, png, png].map((buffer) => store.saveImage(buffer));
    assert.match(used, /^[0-9a-f]{32}\.png$/);
    assert.equal(store.saveImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    store.writeData({ tasks: [{ id: 't', title: 'T', images: [{ id: 'i', file: used }] }] });
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'backups', 'enchanter-2026-01-01.json'), JSON.stringify({ tasks: [{ images: [{ file: backedUp }] }] }));
    const old = Date.now() / 1000 - 3 * 24 * 3600;
    [used, backedUp, unused].forEach((file) => fs.utimesSync(store.imagePath(file), old, old));
    assert.equal(store.removeUnusedImages(), 1);
    assert.deepEqual(fs.readdirSync(store.imagesDir).sort(), [used, backedUp, fresh].sort());
    assert.equal(store.imagePath('../enchanter-data.json'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('todo rows offer starting from the end of the last entry finished today, and it starts there', () => {
  const { run } = client();
  run(`data.tasks = [
    {id:'prev', title:'Prev task', status:'in_progress'},
    {id:'next', title:'Next task', status:'todo'}
  ];
    const now = Date.now();
    // 0時直後に実行しても今日の範囲に収まるようにする
    __lastEnd = Math.max(now - 5 * 60000, new Date(now).setHours(0, 0, 0, 0));
    data.entries = [
      {id:'old', taskId:'prev', start: now - 3 * 86400000, end: now - 3 * 86400000 + 60000},
      {id:'e1', taskId:'prev', start: __lastEnd - 60000, end: __lastEnd}
    ];`);
  const html = run('renderTodo()');
  assert.ok(html.includes('data-action="start-timer-from-last" data-id="next"'));
  // 基準にした記録のタスク名をツールチップに出す
  assert.ok(html.includes('title="直前の計測(Prev task)が終わった'));
  assert.equal(run('startTimerFromLastEnd("next")'), true);
  const entry = run('runningEntryForTask("next")');
  assert.equal(entry.start, run('__lastEnd'));
  assert.equal(run('taskById("next").status'), 'in_progress');
  // 完了済みのタスクは内部関数から呼んでも計測を始めない
  run(`data.tasks.push({id:'fin', title:'Finished', status:'done'})`);
  assert.equal(run('startTimerFromLastEnd("fin")'), false);
  assert.equal(run('runningEntryForTask("fin")'), null);
});

test('the resume button is hidden when nothing has finished today', () => {
  const { run } = client();
  run(`data.tasks = [{id:'next', title:'Next task', status:'todo'}];
    data.entries = [{id:'old', taskId:'next', start: Date.now() - 3 * 86400000, end: Date.now() - 3 * 86400000 + 60000}];`);
  assert.ok(!run('renderTodo()').includes('start-timer-from-last'));
  assert.equal(run('startTimerFromLastEnd("next")'), false);
  assert.equal(run('runningEntryForTask("next")'), null);
  // lastEndedを渡さずに呼んでも例外にならずボタンを出さない
  const controls = run('todoTimerControls(taskById("next"), null, Date.now())');
  assert.ok(!controls.includes('start-timer-from-last'));
});

test('a form submit starts the calendar sync even if rendering throws', () => {
  const { run, listeners } = client();
  run(`data.entries = [{id:'r', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:null}];
    synced = []; syncEntryToGoogle = (entry) => synced.push(entry.id);
    renderAll = () => { throw new Error('render failed'); };`);
  const form = { dataset: { actionSubmit: 'stop-at', id: 'r' }, values: { end: '2020-01-01T11:00' } };
  assert.throws(() => listeners.submit({ target: { closest: () => form }, preventDefault() {} }), /render failed/);
  assert.equal(run('synced.join()'), 'r');
});

test('calendar sync failures are kept, shown in the header and manage tab, and cleared by a retry', async () => {
  const { context, run } = client();
  let respond;
  context.fetch = async () => respond();
  run(`syncEntryToGoogle = realSyncEntryToGoogle; boxRenders = 0; renderRunningBox = () => { boxRenders += 1; }; renderGoogleCard = () => {};
    ui.googleStatus = { configured: true, connected: true };
    data.tasks = [{id:'a', title:'<Alpha>', status:'todo'}];
    data.entries = [
      {id:'e1', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:new Date('2020-01-01T11:00').getTime()},
      {id:'e2', taskId:'a', start:new Date('2020-01-01T12:00').getTime(), end:new Date('2020-01-01T13:00').getTime()},
    ];`);
  const ok = () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

  // 成功して失敗も無ければヘッダーは描き直さない
  respond = ok;
  await run('syncEntryToGoogle(data.entries[0])');
  assert.equal(run('ui.googleSyncFailures.length'), 0);
  assert.equal(run('boxRenders'), 0);
  assert.equal(run('googleSyncWarningHtml()'), '');

  // サーバーのエラー応答と通信エラーはどちらも失敗として残す
  respond = () => ({ ok: false, status: 502, json: async () => ({ error: '同期に失敗しました' }) });
  await run('syncEntryToGoogle(data.entries[0])');
  respond = () => { throw new TypeError('Failed to fetch'); };
  await run('syncEntryToGoogle(data.entries[1])');
  assert.deepEqual(JSON.parse(run('JSON.stringify(ui.googleSyncFailures.map((f) => [f.entryId, f.error]))')), [
    ['e1', '同期に失敗しました(HTTP 502)'],
    ['e2', 'サーバーに接続できませんでした'],
  ]);
  assert.equal(run('boxRenders'), 2);
  assert.ok(run('googleSyncWarningHtml()').includes('カレンダー同期失敗 2件'));
  const card = run('manageGoogleCard()');
  assert.ok(card.includes('&lt;Alpha&gt; 10:00〜11:00'));
  assert.ok(card.includes('data-action="google-retry-sync"'));

  // 同じ記録の再失敗は1件のまま、再試行で成功すれば消える
  await run('syncEntryToGoogle(data.entries[1])');
  assert.equal(run('ui.googleSyncFailures.length'), 2);
  respond = ok;
  await run('retryGoogleSync()');
  assert.equal(run('ui.googleSyncFailures.length'), 0);
  assert.equal(run('googleSyncWarningHtml()'), '');

  // 連携が切れていたら(409)未連携に切り替え、再試行ボタンの代わりに連携し直しを促す
  respond = () => ({ ok: false, status: 409, json: async () => ({ error: 'Google未連携です' }) });
  await run('syncEntryToGoogle(data.entries[0])');
  assert.equal(run('ui.googleStatus.connected'), false);
  assert.match(run('ui.googleSyncFailures[0].error'), /連携し直してください/);
  const disconnectedCard = run('manageGoogleCard()');
  assert.ok(disconnectedCard.includes('data-action="google-connect"'));
  assert.ok(!disconnectedCard.includes('google-retry-sync'));
});

test('a 409 sync result redraws the manage tab card right away so it no longer says connected', async () => {
  const { context, run } = client();
  const card = { outerHTML: '' };
  context.document.getElementById = (id) => (id === 'google-card' ? card : null);
  context.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'Google未連携です' }) });
  run(`syncEntryToGoogle = realSyncEntryToGoogle; renderRunningBox = () => {};
    ui.googleStatus = { configured: true, connected: true };
    data.entries = [{id:'e1', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:new Date('2020-01-01T11:00').getTime()}];`);
  card.outerHTML = run('manageGoogleCard()');
  assert.ok(card.outerHTML.includes('連携済み'));
  await run('syncEntryToGoogle(data.entries[0])');
  assert.ok(card.outerHTML.includes('id="google-card"'));
  assert.ok(!card.outerHTML.includes('連携済み'));
  assert.ok(card.outerHTML.includes('data-action="google-connect"'));
  assert.ok(card.outerHTML.includes('同期に失敗した作業記録が1件'));
});

test('retrying while disconnected keeps the failure list instead of silently dropping it', async () => {
  const { context, run } = client();
  let fetches = 0;
  context.fetch = async () => { fetches += 1; return { ok: true, status: 200, json: async () => ({}) }; };
  run(`syncEntryToGoogle = realSyncEntryToGoogle; renderRunningBox = () => {}; renderGoogleCard = () => {};
    ui.googleStatus = { configured: true, connected: false };
    data.entries = [{id:'e1', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:new Date('2020-01-01T11:00').getTime()}];
    ui.googleSyncFailures = [{ entryId: 'e1', error: 'Google連携が切れています', at: 0 }, { entryId: 'gone', error: 'x', at: 0 }];`);
  await run('retryGoogleSync()');
  assert.equal(fetches, 0);
  assert.equal(run('ui.googleSyncFailures.length'), 2);

  // 連携中なら送り直し、削除済みの記録は一覧から外す
  run('ui.googleStatus = { configured: true, connected: true };');
  await run('retryGoogleSync()');
  assert.equal(fetches, 1);
  assert.equal(run('ui.googleSyncFailures.length'), 0);
});

test('an exception while redrawing after a retry is caught and leaves the sync state intact', async () => {
  const { context, run, listeners } = client();
  const logged = [];
  context.console = { ...console, warn() {}, error: (...args) => logged.push(args) };
  context.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: '同期に失敗しました' }) });
  run(`syncEntryToGoogle = realSyncEntryToGoogle; renderRunningBox = () => {}; renderGoogleCard = () => {};
    ui.googleStatus = { configured: true, connected: true };
    data.entries = [{id:'e1', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:new Date('2020-01-01T11:00').getTime()}];
    ui.googleSyncFailures = [{ entryId: 'e1', error: 'old', at: 0 }];
    renders = 0; renderAll = () => { renders += 1; if (renders > 1) throw new Error('render failed'); };`);
  // 1回目はクリック直後の同期的な描画、2回目が再試行後の描画(ここで例外)
  const element = { dataset: { action: 'google-retry-sync' } };
  listeners.click({ target: { closest: () => element } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run('renders'), 2);
  assert.equal(logged.length, 1);
  assert.match(String(logged[0][1]), /render failed/);
  assert.equal(run('ui.googleSyncFailures.length'), 1);
  assert.equal(run('ui.googleSyncFailures[0].error'), '同期に失敗しました(HTTP 502)');
  assert.equal(run('ui.googleStatus.connected'), true);
});

test('an expired Google authorization shows a reconnect warning in the header until reconnected', () => {
  const { run } = client();
  run('ui.googleSyncFailures = []; ui.googleStatus = { configured: true, connected: false, expired: true };');
  assert.ok(run('googleSyncWarningHtml()').includes('カレンダー連携切れ'));
  run('ui.googleStatus = { configured: true, connected: false, expired: false };');
  assert.ok(!run('googleSyncWarningHtml()').includes('カレンダー連携切れ'));
});

test('a 409 sync result that reports an expired authorization redraws the header right away', async () => {
  const { context, run } = client();
  context.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'Google未連携です', expired: true }) });
  run(`syncEntryToGoogle = realSyncEntryToGoogle; var headers = []; renderGoogleCard = () => {};
    renderRunningBox = () => { headers.push(googleSyncWarningHtml()); };
    ui.googleSyncFailures = []; ui.googleStatus = { configured: true, connected: true, expired: false };
    data.entries = [{id:'e1', taskId:'a', start:new Date('2020-01-01T10:00').getTime(), end:new Date('2020-01-01T11:00').getTime()}];`);
  await run('syncEntryToGoogle(data.entries[0])');
  assert.equal(run('headers.length'), 1);
  assert.ok(run('headers[0]').includes('カレンダー連携切れ'));
  // 失敗の一覧が空でも、連携状態が変わったら描き直す
  run('headers = []; ui.googleSyncFailures = [];');
  run("noteGoogleSyncResult('e2', null, true)");
  assert.equal(run('headers.length'), 1);
  run("noteGoogleSyncResult('e3', null)");
  assert.equal(run('headers.length'), 1);
});

test('a rejected refresh answers 409 (expired) even if the expired marker cannot be written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'google-credentials.json'), JSON.stringify({ client_id: 'x', client_secret: 'y' }));
    fs.writeFileSync(path.join(dir, 'google-token.json'), JSON.stringify({ access_token: 'a', refresh_token: 'r', expiry: 0 }));
    const store = require(path.join(root, 'store.js'));
    const failingRequire = (id) => (id === path.join(root, 'store.js')
      ? { ...store, writeJsonAtomic: (file, value) => {
        if (file.endsWith('google-token-expired.json')) throw new Error('disk full');
        return store.writeJsonAtomic(file, value);
      } }
      : require(id));
    const context = vm.createContext({ require: failingRequire, console: { ...console, error() {} }, Buffer, URLSearchParams, __dirname: root, process: { env: { DATA_DIR: dir } },
      fetch: async () => ({ ok: false, status: 400 }) });
    vm.runInContext(fs.readFileSync(path.join(root, 'server.js'), 'utf8').replace(/server\.listen\(PORT, HOST,[\s\S]*$/, ''), context);
    const res = { status: null, body: null, writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    context.res = res;
    await vm.runInContext("handleSyncEntry({ entryId: 'e1', title: 'T', start: 1, end: 2 }, res)", context);
    assert.equal(res.status, 409);
    assert.equal(res.body.expired, true);
    assert.equal(fs.existsSync(path.join(dir, 'google-token.json')), false);
    vm.runInContext('handleGoogleStatus(res)', context);
    assert.deepEqual(res.body, { configured: true, connected: false, expired: true });
    // 連携を解除すると「連携切れ」の案内も消える
    vm.runInContext('handleGoogleDisconnect({ writeHead() {}, end() {} })', context);
    vm.runInContext('handleGoogleStatus(res)', context);
    assert.equal(res.body.expired, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the manage card explains an expired authorization and how to stop it from expiring', () => {
  const { run } = client();
  run('ui.googleStatus = { configured: true, connected: false, expired: true };');
  const card = run('manageGoogleCard()');
  assert.ok(card.includes('期限切れ'));
  assert.ok(card.includes('本番環境'));
  assert.ok(card.includes('data-action="google-connect"'));
});

test('google status reports expired only while the marker exists and no token is stored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'google-credentials.json'), JSON.stringify({ client_id: 'x', client_secret: 'y' }));
  fs.writeFileSync(path.join(dir, 'google-token-expired.json'), JSON.stringify({ expiredAt: Date.now() }));
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir },
    stdio: 'ignore',
  });
  try {
    await waitForServer(port);
    const status = async () => JSON.parse((await httpRequest(port, { method: 'GET', path: '/api/google/status' })).body);
    assert.equal((await status()).expired, true);
    const disconnect = await httpRequest(port, { method: 'POST', path: '/api/google/disconnect', headers: { 'X-Requested-With': 'enchanter' } });
    assert.equal(disconnect.status, 204);
    assert.equal((await status()).expired, false);
    assert.equal(fs.existsSync(path.join(dir, 'google-token-expired.json')), false);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 改善案(恒常的なタスクの今回分・タブ名・絞り込み欄・集計グラフ・振り返り・行のメニュー) ---------- */

test('recurring tasks: the current period can be checked off, sinks to the bottom and resets next period', () => {
  const { run, listeners } = client();
  // 2026-12-23は水曜日。今週は12/21(月)から
  assert.equal(run("repeatPeriodStart('weekly', '2026-12-23')"), '2026-12-21');
  assert.equal(run("repeatPeriodStart('monthly', '2026-12-23')"), '2026-12-01');
  assert.equal(run("repeatPeriodStart('daily', '2026-12-23')"), '2026-12-23');
  assert.equal(run("isRepeatDoneNow({repeat:'weekly', repeatDoneOn:'2026-12-21'}, '2026-12-27')"), true);
  assert.equal(run("isRepeatDoneNow({repeat:'weekly', repeatDoneOn:'2026-12-27'}, '2026-12-28')"), false);
  assert.equal(run("isRepeatDoneNow({repeat:'daily', repeatDoneOn:'2026-12-22'}, '2026-12-23')"), false);
  assert.equal(run("isRepeatDoneNow({repeat:null, repeatDoneOn:'2026-12-23'}, '2026-12-23')"), false);

  run(`data.tasks = [
    {id:'r1', title:'Daily A', status:'todo', repeat:'daily', createdAt:1},
    {id:'r2', title:'Daily B', status:'todo', repeat:'daily', createdAt:2}
  ];
  data.entries = [{id:'e1', taskId:'r1', start:Date.now() - 60000, end:null}];`);
  listeners.click({ target: { closest: () => ({ dataset: { action: 'toggle-repeat-done', id: 'r1' } }) } });
  assert.equal(run("taskById('r1').repeatDoneOn"), run('todayStr()'));
  assert.equal(run("taskById('r1').status"), 'todo');
  assert.notEqual(run("data.entries[0].end"), null, '済みにすると計測も止まる');
  const html = run('renderTodo()');
  const recurring = html.slice(html.indexOf('task-group-recurring'));
  assert.ok(recurring.indexOf('Daily B') < recurring.indexOf('Daily A'), '済んだものは下に回る');
  assert.ok(html.includes('今日は済み'));
  assert.ok(html.includes('status-repeat-done'));
  assert.ok(html.includes('aria-pressed="true"'));
  listeners.click({ target: { closest: () => ({ dataset: { action: 'toggle-repeat-done', id: 'r1' } }) } });
  assert.equal(run("taskById('r1').repeatDoneOn"), null);
  // 繰り返しでないタスクには付かない
  assert.equal(run("setRepeatDone({id:'x', status:'todo'}, true)"), false);
});

test('sanitizeData keeps repeatDoneOn only as a date on recurring tasks', () => {
  const { sanitizeData } = require(path.join(root, 'store.js'));
  const tasks = sanitizeData({ tasks: [
    { id: 'a', repeat: 'weekly', repeatDoneOn: '2026-12-21' },
    { id: 'b', repeat: 'weekly', repeatDoneOn: '"><img>' },
    { id: 'c', repeat: null, repeatDoneOn: '2026-12-21' },
  ] }).tasks;
  assert.deepEqual(tasks.map((task) => task.repeatDoneOn), ['2026-12-21', null, null]);
});

test('the browser tab title shows the longest running timer and warns after 8 hours', () => {
  const { run } = client();
  assert.equal(run('runningDocumentTitle(1000)'), 'Enchanter - タスク管理');
  run(`data.tasks = [{id:'a', title:'請求書', status:'in_progress'}, {id:'b', title:'メール', status:'in_progress'}];
    data.entries = [{id:'e1', taskId:'a', start:0, end:null}];`);
  assert.equal(run('runningDocumentTitle((42 * 60 + 5) * 1000)'), '▶ 0:42 請求書 - Enchanter');
  run("data.entries.push({id:'e2', taskId:'b', start:60000, end:null});");
  assert.equal(run('runningDocumentTitle(2 * 3600 * 1000)'), '▶ 2:00 請求書 ほか1件 - Enchanter');
  assert.equal(run('runningDocumentTitle(9 * 3600 * 1000)'), '⚠ ▶ 9:00 請求書 ほか1件 - Enchanter');
  run('updateDocumentTitle(9 * 3600 * 1000)');
  assert.equal(run('document.title'), '⚠ ▶ 9:00 請求書 ほか1件 - Enchanter');
});

test('the filter panel remembers whether it was last opened or closed', () => {
  const { run, listeners, context } = client();
  const store = new Map();
  context.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) };
  run("ui.tab = 'todo';");
  assert.ok(/class="filter-panel" data-details-key="todo-filters" data-remember-open open/.test(run('renderTodo()')));
  // 開いている絞り込み欄の見出しをクリックすると「閉じた」と記憶する
  const details = { dataset: { detailsKey: 'todo-filters', rememberOpen: '' }, open: true };
  listeners.click({ target: { closest: (selector) => (selector === 'summary' ? { parentElement: details } : null) } });
  assert.equal(run("rememberedDetailsOpen('todo-filters')"), false);
  assert.ok(/class="filter-panel" data-details-key="todo-filters" data-remember-open>/.test(run('renderTodo()')));
  // 絞り込み中は記憶にかかわらず開く
  run("ui.todoFilterTag = 'x';");
  assert.ok(/data-remember-open open/.test(run('renderTodo()')));
  // localStorageが使えなくても描画は止まらない
  context.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  run("ui.todoFilterTag = ''; rememberDetailsOpen('todo-filters', true);");
  assert.equal(run("rememberedDetailsOpen('todo-filters')"), null);
});

test('the trend chart has an hour axis with grid lines and value labels on the bars', () => {
  const { run } = client();
  assert.deepEqual(JSON.parse(run('JSON.stringify(trendAxis(45 * 60000))')), { stepMs: 15 * 60000, axisMaxMs: 45 * 60000, tickCount: 3 });
  assert.deepEqual(JSON.parse(run('JSON.stringify(trendAxis(5.5 * 3600000))')), { stepMs: 2 * 3600000, axisMaxMs: 6 * 3600000, tickCount: 3 });
  run(`data.tasks = [{id:'a', title:'A', status:'todo'}];
    const day = fromDateStr('2026-12-22').getTime();
    data.entries = [{id:'e1', taskId:'a', start:day + 9 * 3600000, end:day + 10.5 * 3600000}];`);
  const html = run("renderTrendChart('2026-12-21', '2026-12-23')");
  assert.ok(html.includes('<span class="chart-col-value">1.5h</span>'));
  assert.equal((html.match(/class="chart-grid-line"/g) || []).length, 3);
  assert.ok(html.includes('>30分</span>') && html.includes('>1.5h</span>'));
  // 本数が多い(31本超)ときは棒の上の値を省く
  assert.ok(!run("renderTrendChart('2026-10-01', '2026-11-30')").includes('chart-col-value'));
});

test('task rows keep timer and today in front and move resume, images, edit and delete into the row menu', () => {
  const { run } = client();
  run(`data.tasks = [{id:'a', title:'A', status:'todo', todayDate: todayStr()}, {id:'b', title:'B', status:'done', completedAt: 1}];
    data.entries = [{id:'e', taskId:'a', start: Date.now() - 120000, end: Date.now() - 60000}];`);
  const row = run("todoTaskRow(taskById('a'), Date.now(), lastEndedEntryToday())");
  const front = row.slice(row.indexOf('task-actions'), row.indexOf('row-menu'));
  assert.ok(front.includes('data-action="start-timer"'));
  assert.ok(front.includes('data-action="toggle-today"') && front.includes('aria-pressed="true"') && front.includes('★'));
  assert.ok(!front.includes('del-task') && !front.includes('start-timer-from-last'));
  const menu = row.slice(row.indexOf('row-menu'));
  assert.ok(menu.includes('data-action="start-timer-from-last"'));
  assert.ok(menu.includes('data-action="edit-task"'));
  assert.ok(menu.includes('data-action="del-task"') && menu.includes('もう一度押すと削除'));
  assert.ok(!/<details class="row-menu" open/.test(row));
  // 削除の確認中は再描画されてもメニューを開いたままにする
  run("armedDeleteTaskId = 'a';");
  assert.ok(/<details class="row-menu" open/.test(run("todoTaskRow(taskById('a'), Date.now(), null)")));
  // 完了済みは今日やる・計測し忘れの開始を出さない
  const done = run("todoTaskRow(taskById('b'), Date.now(), lastEndedEntryToday())");
  assert.ok(!done.includes('toggle-today') && !done.includes('start-timer-from-last'));
});

test('the review card lists tasks finished in the range with estimate gaps and weekdays without records', () => {
  const { run, listeners } = client();
  run(`const at = (day, hour) => fromDateStr(day).getTime() + hour * 3600000;
    data.projects = [{id:'p', name:'<Web>', color:'#123456'}];
    data.tasks = [
      {id:'a', title:'<b>請求</b>', status:'done', completedAt: at('2026-12-15', 18), estimateMinutes: 60, projectId:'p'},
      {id:'b', title:'メモ', status:'done', completedAt: at('2026-12-14', 9)},
      {id:'c', title:'先月', status:'done', completedAt: at('2026-11-30', 9)},
      {id:'d', title:'未完了', status:'todo'}
    ];
    data.entries = [
      {id:'e1', taskId:'a', start: at('2026-12-15', 9), end: at('2026-12-15', 10.5)},
      {id:'e2', taskId:'d', start: at('2026-12-17', 9), end: at('2026-12-17', 10)}
    ];`);
  const rows = JSON.parse(run("JSON.stringify(reviewCompletedTasks('2026-12-14', '2026-12-20').map((row) => [row.task.id, row.actualMs, row.diffMs]))"));
  assert.deepEqual(rows, [['b', 0, null], ['a', 5400000, 1800000]]);
  // 12/14〜12/20の平日のうち、記録があるのは15日と17日だけ
  assert.deepEqual(JSON.parse(run("JSON.stringify(reviewUnrecordedWeekdays('2026-12-14', '2026-12-20'))")), ['2026-12-14', '2026-12-16', '2026-12-18']);
  // 未来の日は候補にしない
  assert.deepEqual(JSON.parse(run("JSON.stringify(reviewUnrecordedWeekdays(addDays(todayStr(), 1), addDays(todayStr(), 7)))")), []);
  const html = run("renderReviewCard('2026-12-14', '2026-12-20')");
  assert.ok(html.includes('完了 <strong>2</strong>件'));
  assert.ok(html.includes('+30分'));
  assert.ok(html.includes('&lt;b&gt;請求&lt;/b&gt;') && html.includes('&lt;Web&gt;'));
  assert.ok(html.includes('data-action="review-open-day" data-day="2026-12-16"'));
  assert.ok(run("ui.reportFrom = '2026-12-14'; ui.reportTo = '2026-12-20'; renderReport()").includes('期間の振り返り'));
  listeners.click({ target: { closest: () => ({ dataset: { action: 'review-open-day', day: '2026-12-16' } }) } });
  assert.equal(run('ui.tab'), 'timeline');
  assert.equal(run('ui.timelineDate'), '2026-12-16');
});

test('calendar deletes keep mappings written meanwhile and calendar tasks run one at a time', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const mapFile = path.join(dir, 'google-sync-map.json');
    fs.writeFileSync(mapFile, JSON.stringify({ a: 'ev-a', b: 'ev-b' }));
    const fetch = async (url) => {
      // 削除の通信中に、別の操作がaを新しい予定へ付け替え、cを足したとする
      fs.writeFileSync(mapFile, JSON.stringify({ a: 'ev-a2', b: 'ev-b', c: 'ev-c' }));
      return { ok: true, status: 204, url };
    };
    const { run } = loadServerModule(dir, { fetch, console: { error() {} }, setTimeout });
    const result = await run("deleteCalendarEvents('token', ['a', 'b', '__proto__', 'constructor'])");
    assert.equal(result.deleted, 2);
    // 付け替えられたaとcは残し、消したbだけを外す
    assert.deepEqual(JSON.parse(fs.readFileSync(mapFile, 'utf8')), { a: 'ev-a2', c: 'ev-c' });

    const order = await run(`(async () => {
      const order = [];
      const slow = enqueueCalendarTask(() => new Promise((resolve) => setTimeout(() => { order.push('delete'); resolve(); }, 30)));
      const fast = enqueueCalendarTask(async () => { order.push('sync'); });
      const failing = enqueueCalendarTask(async () => { throw new Error('x'); });
      const after = enqueueCalendarTask(async () => { order.push('after'); });
      await Promise.all([slow, fast, failing.catch(() => {}), after]);
      return order.join();
    })()`);
    assert.equal(order, 'delete,sync,after');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('items without an id get the same id on every import, so importing twice adds them once', () => {
  const { run } = client();
  run(`data.tasks = []; data.categories = [];
    var file = { tasks: [{ title: 'IDなし', status: 'todo' }], categories: [{ name: 'X' }] };
    applyMerge(planMerge(file));`);
  assert.equal(run('data.tasks.length'), 1);
  assert.match(run('data.tasks[0].id'), /^imp-[0-9a-f]{16}$/);
  const second = JSON.parse(run('JSON.stringify(planMerge(file))'));
  assert.equal(second.tasks.added.length, 0);
  assert.equal(second.categories.added.length, 0);
  run('applyMerge(planMerge(file));');
  assert.equal(run('data.tasks.length'), 1);
  // 中身が違えば別のid
  assert.notEqual(run("stableImportId('tasks', {title:'a'})"), run("stableImportId('tasks', {title:'b'})"));
});

test('the server gives inbox items without an id a stable id before sanitizing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enchanter-test-'));
  try {
    const { run } = loadServerModule(dir);
    const first = JSON.parse(run("JSON.stringify(withStableIds({ tasks: [{ title: 'A' }, { id: 'keep', title: 'B' }], categories: [{ name: 'C' }], notes: 'x' }))"));
    const again = JSON.parse(run("JSON.stringify(withStableIds({ tasks: [{ title: 'A' }], categories: [{ name: 'C' }] }))"));
    assert.match(first.tasks[0].id, /^inbox-[0-9a-f]{16}$/);
    assert.equal(first.tasks[0].id, again.tasks[0].id);
    assert.equal(first.categories[0].id, again.categories[0].id);
    assert.equal(first.tasks[1].id, 'keep');
    assert.equal(first.notes, 'x');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable inbox file is reported once per page, not on every check', async () => {
  const harness = client();
  harness.context.fetch = async (url) => ({
    status: 200, ok: true, headers: { get: () => null },
    json: async () => (url === '/api/inbox' ? { files: [{ name: 'broken.json', error: 'invalid' }] } : {}),
  });
  await harness.run('checkInbox()');
  assert.match(harness.run('ui.inboxNotice'), /broken\.json/);
  harness.run("ui.inboxNotice = '';");
  await harness.run('checkInbox()');
  assert.equal(harness.run('ui.inboxNotice'), '');
});

test('deleted tasks go to a saved trash that can be restored after reloading, and old items expire', () => {
  const { run, listeners } = client();
  run(`data.tasks = [{id:'a', title:'<A>', status:'todo'}, {id:'b', title:'B', status:'todo'}];
    data.entries = [{id:'e1', taskId:'a', start:1, end:2}, {id:'e2', taskId:'b', start:3, end:4}];
    deleteTask('a');`);
  assert.equal(run('data.trash.length'), 1);
  assert.equal(run('data.trash[0].tasks[0].id'), 'a');
  // 開き直したとき(このページでの削除履歴がない)も、管理タブのゴミ箱から戻せる
  run('deletionHistory.length = 0;');
  const card = run('manageTrashCard()');
  assert.ok(card.includes('&lt;A&gt;') && card.includes('作業記録 1 件'));
  const trashId = run('data.trash[0].id');
  listeners.click({ target: { closest: () => ({ dataset: { action: 'restore-trash', id: trashId } }) } });
  assert.ok(run("Boolean(taskById('a')) && Boolean(entryById('e1'))"));
  assert.equal(run('data.trash.length'), 0);
  // 直前の削除の取り消しはこのページで消したものだけ
  run("deleteTask('b');");
  assert.equal(run('undoDeletion()'), true);
  assert.ok(run("Boolean(taskById('b'))"));
  assert.equal(run('undoDeletion()'), false);

  const { sanitizeData } = require(path.join(root, 'store.js'));
  const now = Date.now();
  const trash = sanitizeData({ trash: [
    { id: 'new', deletedAt: now - 1000, tasks: [{ id: 't', title: 'T', status: 'bogus' }], entries: [] },
    { id: 'old', deletedAt: now - 31 * 86400000, tasks: [{ id: 'o', title: 'O' }], entries: [] },
    { id: 'empty', deletedAt: now, tasks: [], entries: [] },
    'junk',
  ] }).trash;
  assert.deepEqual(trash.map((item) => item.id), ['new']);
  assert.equal(trash[0].tasks[0].status, 'todo');
});

test('a backup with images re-uploads the referenced images and renames the references', async () => {
  const { run } = client();
  const A = 'a'.repeat(32) + '.png';
  const B = 'b'.repeat(32) + '.jpg';
  run(`var uploads = 0;
    fetch = async (url) => ({ blob: async () => ({ type: 'image/png', url }) });
    uploadImageFile = async (blob) => { uploads++; if (blob.url.includes('FAIL')) throw new Error('x'); return 'c'.repeat(32) + '.png'; };
    var parsed = {
      tasks: [{ id: 't', images: [{ id: 'i1', file: '${A}' }, { id: 'i2', file: '${B}' }, { id: 'i3', url: 'https://example.com/x.png' }] }],
      trash: [{ id: 'x', deletedAt: 1, tasks: [{ id: 'u', images: [{ id: 'i4', file: '${A}' }] }], entries: [] }],
      imageFiles: { '${A}': 'data:image/png;base64,AAAA', '${B}': 'data:image/jpeg;base64,FAIL', 'unused.png': 'data:image/png;base64,AAAA' }
    };`);
  assert.deepEqual(JSON.parse(run('JSON.stringify(referencedImageFiles(parsed))')).sort(), [A, B].sort());
  const result = JSON.parse(await run('restoreBackupImages(parsed).then((r) => JSON.stringify(r))'));
  assert.deepEqual(result, { restored: 1, failed: 1 });
  assert.equal(run('parsed.tasks[0].images[0].file'), 'c'.repeat(32) + '.png');
  assert.equal(run('parsed.tasks[0].images[1].file'), B, '保存できなかった画像は元の名前のまま');
  assert.equal(run('parsed.trash[0].tasks[0].images[0].file'), 'c'.repeat(32) + '.png');
  assert.equal(run('uploads'), 2);
  // imageFilesが無いバックアップは何もしない
  assert.deepEqual(JSON.parse(await run('restoreBackupImages({ tasks: [] }).then((r) => JSON.stringify(r))')), { restored: 0, failed: 0 });
});

test('a long pause of the ticker while timing asks how to treat the gap', () => {
  const { run } = client();
  const from = Date.now() - 2 * 3600000;
  const to = Date.now() - 60000;
  run(`data.tasks.push({ id: 't1', title: 'A', status: 'in_progress' }, { id: 't2', title: 'B', status: 'in_progress' });
    data.entries.push({ id: 'e1', taskId: 't1', start: ${from} - 3600000, end: null }, { id: 'e2', taskId: 't2', start: ${to} + 1000, end: null });`);
  assert.equal(run(`noteTickGap(${from}, ${from} + 60000)`), false, '短い間隔は無視する');
  assert.equal(run(`noteTickGap(${from}, ${to}, true)`), false, 'タブの凍結はスリープとみなさない');
  assert.equal(run(`noteTickGap(${from}, ${to})`), true);
  assert.equal(run('ui.sleepGap.from'), from);
  // 止まった時刻で終える: 止まる前から計測していた記録だけを終える
  assert.equal(run(`resolveSleepGap('stop')`), 1);
  assert.equal(run(`entryById('e1').end`), from);
  assert.equal(run(`entryById('e2').end`), null);
  assert.equal(run('ui.sleepGap'), null);
  // 止まっていた間を除いて続ける: 止まった時刻で終え、戻った時刻から計測し直す
  run(`entryById('e1').end = null; noteTickGap(${from}, ${to});`);
  assert.equal(run(`resolveSleepGap('split')`), 1);
  assert.equal(run(`entryById('e1').end`), from);
  assert.equal(run(`data.entries.filter((e) => e.taskId === 't1' && e.end === null).map((e) => e.start).join()`), String(to));
  // そのまま続けるなら何も変えない
  run(`noteTickGap(${from}, ${to});`);
  assert.equal(run(`resolveSleepGap('keep')`), 0);
  // 計測していなければ尋ねない
  run(`data.entries.forEach((e) => { e.end = e.end || ${to}; }); ui.sleepGap = null;`);
  assert.equal(run(`noteTickGap(${from}, ${to})`), false);
});

test('desktop notifications pick long timers, tasks due today and unfinished repeat tasks once', () => {
  const { run } = client();
  const at = (hour) => new Date(2026, 11, 23, hour, 0).getTime(); // 2026-12-23(水)
  run(`data.tasks.push(
      { id: 'a', title: '締め切り', status: 'todo', plannedEnd: '2026-12-23' },
      { id: 'b', title: '完了済み', status: 'done', plannedEnd: '2026-12-23' },
      { id: 'c', title: '日報', status: 'todo', repeat: 'daily', repeatDoneOn: null },
      { id: 'd', title: '週報', status: 'todo', repeat: 'weekly', repeatDoneOn: null },
      { id: 'e', title: '済み', status: 'todo', repeat: 'daily', repeatDoneOn: '2026-12-23' });
    data.entries.push({ id: 'x', taskId: 'a', start: ${at(2)}, end: null });`);
  const keys = (hour, sent = '{}') => JSON.parse(run(`JSON.stringify(pendingNotifications(${at(hour)}, ${sent}).map((n) => n.key + '|' + n.body))`));
  assert.deepEqual(keys(8).map((k) => k.split('|')[0]), []);
  const noon = keys(12);
  assert.deepEqual(noon.map((k) => k.split('|')[0]), ['long:x', 'due:2026-12-23']);
  assert.match(noon[1], /締め切り/);
  assert.doesNotMatch(noon[1], /完了済み/);
  const evening = keys(18, `{ 'long:x': '2026-12-23', 'due:2026-12-23': '2026-12-23' }`);
  assert.deepEqual(evening.map((k) => k.split('|')[0]), ['repeat:2026-12-23']);
  assert.match(evening[0], /日報/);
  assert.doesNotMatch(evening[0], /週報|済み/, '週の途中の毎週タスクと済んだものは含めない');
  assert.equal(run(`repeatPeriodEndsToday('weekly', '2026-12-27')`), true);
  assert.equal(run(`repeatPeriodEndsToday('monthly', '2026-12-31')`), true);
  assert.equal(run(`repeatPeriodEndsToday('monthly', '2026-12-30')`), false);
  // 通知がオフ(またはブラウザが非対応)なら何も出さない
  assert.equal(run('checkNotifications()'), 0);
});

test('a stale sleep gap whose timers were stopped elsewhere does not hide a new one', () => {
  const { run } = client();
  const t0 = Date.now() - 5 * 3600000;
  run(`data.tasks.push({ id: 't1', title: 'A', status: 'in_progress' });
    data.entries.push({ id: 'e1', taskId: 't1', start: ${t0}, end: null });`);
  assert.equal(run(`noteTickGap(${t0} + 3600000, ${t0} + 7200000)`), true);
  // CLIなどで止められ、後で新しく始めた計測中に再びスリープした
  run(`entryById('e1').end = ${t0} + 7300000;
    data.entries.push({ id: 'e2', taskId: 't1', start: ${t0} + 8000000, end: null });`);
  assert.equal(run(`noteTickGap(${t0} + 9000000, ${t0} + 12000000)`), true);
  assert.equal(run('ui.sleepGap.from'), t0 + 9000000);
  assert.match(run('sleepBannerHtml()'), /計測中の1件/);
});

test('merge import does not upload images only referenced from the trash', async () => {
  const { run } = client();
  const A = 'a'.repeat(32) + '.png';
  const B = 'b'.repeat(32) + '.png';
  run(`var uploads = 0;
    fetch = async () => ({ blob: async () => ({ type: 'image/png' }) });
    uploadImageFile = async () => { uploads++; return 'c'.repeat(32) + '.png'; };
    var parsed = {
      tasks: [{ id: 't', images: [{ id: 'i1', file: '${A}' }] }],
      trash: [{ id: 'x', deletedAt: 1, tasks: [{ id: 'u', images: [{ id: 'i2', file: '${B}' }] }], entries: [] }],
      imageFiles: { '${A}': 'data:image/png;base64,AAAA', '${B}': 'data:image/png;base64,AAAA' }
    };`);
  assert.deepEqual(JSON.parse(await run('restoreBackupImages(parsed, false).then((r) => JSON.stringify(r))')), { restored: 1, failed: 0 });
  assert.equal(run('uploads'), 1);
  assert.equal(run('parsed.trash[0].tasks[0].images[0].file'), B);
});

/* ----- タイムライン(計測バー・リスト・カレンダー) ----- */

// 2026-12-23(水)を表示した状態のクライアント。at(日, 時)でその日の時刻(ms)を作れる
function timelineClient() {
  const harness = client();
  harness.run(`var at = (day, hour) => fromDateStr(day).getTime() + Math.round(hour * 3600000);
    var alerts = []; alert = (message) => { alerts.push(message); };
    data.projects = [{id:'p', name:'Web', color:'#4f7cf7', clientId:null}];
    data.tasks = [
      {id:'a', title:'デザイン', status:'in_progress', projectId:'p', createdAt:1},
      {id:'b', title:'メール <b>返信</b>', status:'todo', createdAt:2},
      {id:'c', title:'終わった件', status:'done', createdAt:3}
    ];
    data.entries = [];
    ui.tab = 'timeline'; ui.timelineDate = '2026-12-23'; ui.timelineView = 'list';`);
  harness.submit = (actionSubmit, values, id) => {
    const form = { dataset: { actionSubmit, id }, values, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) };
    harness.listeners.submit({ target: { closest: () => form }, preventDefault() {} });
  };
  harness.click = (dataset) => harness.listeners.click({ target: { closest: () => ({ dataset }) } });
  return harness;
}

test('timeline list groups a task per day, splits overnight records and shows the week total', () => {
  const { run } = timelineClient();
  run(`data.entries = [
    {id:'e1', taskId:'a', start: at('2026-12-23', 9), end: at('2026-12-23', 10)},
    {id:'e2', taskId:'a', start: at('2026-12-23', 13), end: at('2026-12-23', 14.5)},
    {id:'e3', taskId:'b', start: at('2026-12-22', 22.5), end: at('2026-12-23', 0.5)},
    {id:'e4', taskId:'c', start: at('2026-12-15', 9), end: at('2026-12-15', 10)}
  ];`);
  const html = run('renderTimeline()');
  // 12/23: デザイン2件は1行にまとまり(件数つき)、合計は 2:30:00 + 日をまたいだ分0:30:00
  assert.ok(html.includes('data-action="tl-toggle-group" data-key="2026-12-23|a" aria-expanded="false"'));
  assert.ok(!html.includes('data-action="edit-entry" data-id="e1"'));
  assert.match(html, /12月23日\(水\)<\/span><\/h3>\s*<span class="tt-clock tt-day-total">3:00:00<\/span>/);
  // 日をまたぐ記録は両方の日に出て、もう一方の日の時刻には日付が付く
  assert.equal((html.match(/data-action="edit-entry" data-id="e3"/g) || []).length, 2);
  assert.ok(html.includes('<span class="tt-other-day">12/22</span> 22:30 – 00:30'));
  assert.ok(html.includes('22:30 – <span class="tt-other-day">12/23</span> 00:30'));
  // 週の合計は表示中の週(12/21〜27)だけ。前の週の記録は出ない
  assert.match(html, /の合計<\/span><span class="tt-clock">4:30:00<\/span>/);
  assert.ok(!html.includes('data-id="e4"'));
  // タスク名はエスケープされ、完了済みのタスクには計測ボタンを出さない
  assert.ok(html.includes('メール &lt;b&gt;返信&lt;/b&gt;') && !html.includes('<b>返信</b>'));
  assert.ok(html.includes('data-action="start-timer" data-id="a"'));
  // まとまりを開くと1件ずつの行が出る
  run("ui.timelineExpanded = ['2026-12-23|a'];");
  const expanded = run('renderTimeline()');
  assert.ok(expanded.includes('data-action="edit-entry" data-id="e1"') && expanded.includes('data-action="edit-entry" data-id="e2"'));
  // 記録のない選択中の日も、追加できるように見出しだけ出す
  run("ui.timelineDate = '2026-12-25'; ui.timelineExpanded = [];");
  assert.ok(run('renderTimeline()').includes('この日の作業記録はまだありません'));
});

test('timeline shows running records with a stop button and live totals', () => {
  const { run } = timelineClient();
  run(`ui.timelineDate = todayStr();
    data.entries = [
      {id:'r1', taskId:'a', start: Date.now() - 600000, end: null},
      {id:'r2', taskId:'b', start: Date.now() - 300000, end: null}
    ];`);
  const html = run('renderTimeline()');
  assert.ok(html.includes('data-action="stop-timer" data-id="r1"') && html.includes('data-action="stop-timer" data-id="r2"'));
  assert.ok(!html.includes('data-action="start-timer"'));
  assert.ok(html.includes('– 計測中'));
  // 2件が同時に進む合計には倍率が付く(毎秒の更新が (現在 - since) × 2 で進める)
  assert.match(html, /data-live-since="\d+" data-live-scale="2">0:15:0\d</);
  // カレンダーでは計測中のブロックに、伸ばすための開始時刻が付く
  run("ui.timelineView = 'calendar';");
  const calendar = run('renderTimeline()');
  assert.match(calendar, /class="tlc-block running[^"]*" data-action="edit-entry" data-id="r1"\s+data-running-start="\d+"/);
  assert.ok(calendar.includes('class="tlc-now"'));
});

test('timer bar starts an existing task by its label or creates a new task', () => {
  const { run, submit } = timelineClient();
  const bar = run('renderTimeline()');
  assert.ok(bar.includes('data-action-submit="tl-start"'));
  // 候補には未完了のタスクが「タイトル — プロジェクト」で出る。記録のない完了済みは出さない
  assert.ok(bar.includes('<option value="デザイン — Web"></option>'));
  assert.ok(!bar.includes('終わった件（完了）'));
  submit('tl-start', { task: 'デザイン — Web' });
  assert.equal(run("runningEntryForTask('a') !== null"), true);
  assert.equal(run('data.tasks.length'), 3);
  // 同じタスクは二重に計測しない
  submit('tl-start', { task: 'デザイン' });
  assert.equal(run('data.entries.length'), 1);
  assert.equal(run('alerts.length'), 1);
  // 一覧にない名前は新しいタスクを作って計測を始める
  submit('tl-start', { task: '  新しい作業  ' });
  assert.equal(run('data.tasks.length'), 4);
  assert.equal(run("data.tasks[3].title + '|' + data.tasks[3].status + '|' + data.tasks[3].projectId"), '新しい作業|in_progress|null');
  assert.equal(run("runningEntryForTask(data.tasks[3].id) !== null"), true);
  // 完了済みのタスクは計測を始めない。空欄も何もしない
  submit('tl-start', { task: '終わった件（完了）' });
  submit('tl-start', { task: '   ' });
  assert.equal(run('data.entries.length'), 2);
  assert.equal(run('data.tasks.length'), 4);
});

test('manual add puts the record on the chosen day and rolls a reversed end to the next day', () => {
  const { run, submit, click } = timelineClient();
  click({ action: 'tl-mode', mode: 'manual' });
  assert.ok(run('renderTimeline()').includes('data-action-submit="add-entry"'));
  submit('add-entry', { task: 'デザイン — Web', date: '2026-12-20', start: '23:00', end: '01:30' });
  assert.equal(run('data.entries.length'), 1);
  assert.equal(run("data.entries[0].taskId"), 'a');
  assert.equal(run("data.entries[0].start === at('2026-12-20', 23)"), true);
  assert.equal(run("data.entries[0].end === at('2026-12-21', 1.5)"), true);
  // 追加した日が見えるように表示を移し、開いていた下書きは閉じる
  assert.equal(run('ui.timelineDate'), '2026-12-20');
  // 日付を省くと表示中の日に入る(以前のフォームと同じ)。知らない名前は新しいタスクになる
  submit('add-entry', { task: '打ち合わせ', start: '10:00', end: '11:00' });
  assert.equal(run("data.entries[1].start === at('2026-12-20', 10)"), true);
  assert.equal(run("taskById(data.entries[1].taskId).title"), '打ち合わせ');
  // 不正な時刻は追加しない
  submit('add-entry', { task: 'デザイン', date: '2026-12-20', start: '', end: '11:00' });
  assert.equal(run('data.entries.length'), 2);
});

test('editing a record keeps seconds when untouched, moves the task and rejects a zero-length range', () => {
  const { run, submit, click } = timelineClient();
  run(`data.entries = [{id:'e1', taskId:'a', start: at('2026-12-23', 9) + 42000, end: at('2026-12-23', 10) + 7000}];
    var synced = []; syncEntryToGoogle = (entry) => { synced.push(entry.id); };`);
  click({ action: 'edit-entry', id: 'e1' });
  const form = run('renderTimeline()');
  assert.ok(form.includes('data-action-submit="save-entry" data-id="e1"'));
  assert.ok(form.includes('name="startTime" step="60" value="09:00"') && form.includes('name="endTime" step="60" value="10:00"'));
  assert.ok(form.includes('value="デザイン — Web"'));
  // 時刻を変えずにタスクだけ付け替える: 秒は落とさない
  submit('save-entry', { task: 'メール <b>返信</b>', date: '2026-12-23', startTime: '09:00', endTime: '10:00' }, 'e1');
  assert.equal(run("data.entries[0].taskId"), 'b');
  assert.equal(run("data.entries[0].start === at('2026-12-23', 9) + 42000 && data.entries[0].end === at('2026-12-23', 10) + 7000"), true);
  assert.equal(run('ui.editingEntry'), null);
  assert.deepEqual(JSON.parse(run('JSON.stringify(synced)')), ['e1']);
  // 終了だけ変える。開始より前の時刻は翌日になる
  submit('save-entry', { task: '', date: '2026-12-23', startTime: '09:00', endTime: '08:30' }, 'e1');
  assert.equal(run("data.entries[0].end === at('2026-12-24', 8.5)"), true);
  assert.equal(run("data.entries[0].taskId"), 'b');
  // 24時間以上の記録は日時の入力欄になり、日時で保存できる
  run("data.entries.push({id:'long', taskId:'a', start: at('2026-12-21', 9), end: at('2026-12-23', 9)}); ui.editingEntry = 'long';");
  assert.ok(run('renderTimeline()').includes('type="datetime-local" name="end"'));
  submit('save-entry', { task: '', start: '2026-12-21T09:00', end: '2026-12-22T18:00' }, 'long');
  assert.equal(run("entryById('long').end === at('2026-12-22', 18)"), true);
  run("data.entries.pop();");
  // 開始と同じ分の終了・知らないタスク名は保存しない
  submit('save-entry', { task: '', date: '2026-12-23', startTime: '09:00', endTime: '09:00' }, 'e1');
  submit('save-entry', { task: '存在しないタスク', date: '2026-12-23', startTime: '09:00', endTime: '12:00' }, 'e1');
  assert.equal(run("data.entries[0].end === at('2026-12-24', 8.5)"), true);
  assert.equal(run('alerts.length'), 2);
  // 計測中の記録は開始だけ変えられ、未来にはできない
  run("data.entries = [{id:'r', taskId:'a', start: Date.now() - 3600000, end: null}];");
  submit('save-entry', { task: '', date: '2099-01-01', startTime: '09:00' }, 'r');
  assert.equal(run('data.entries[0].start < Date.now()'), true);
  submit('save-entry', { task: '', date: '2020-01-01', startTime: '09:00' }, 'r');
  assert.equal(run("data.entries[0].start === at('2020-01-01', 9) && data.entries[0].end === null"), true);
});

test('calendar lays overlapping records side by side and keeps separate clusters full width', () => {
  const { run } = timelineClient();
  const lanes = JSON.parse(run(`JSON.stringify(layoutCalendarItems([
    {id:'x', clipStart: 0, clipEnd: 100},
    {id:'y', clipStart: 50, clipEnd: 150},
    {id:'z', clipStart: 120, clipEnd: 200},
    {id:'w', clipStart: 300, clipEnd: 301}
  ], 20).map((item) => [item.id, item.lane, item.laneCount]))`));
  assert.deepEqual(lanes, [['x', 0, 2], ['y', 1, 2], ['z', 0, 2], ['w', 0, 1]]);
  run(`ui.timelineView = 'calendar';
    data.entries = [
      {id:'e1', taskId:'a', start: at('2026-12-23', 9), end: at('2026-12-23', 11)},
      {id:'e2', taskId:'b', start: at('2026-12-23', 10), end: at('2026-12-23', 10.5)},
      {id:'e3', taskId:'a', start: at('2026-12-22', 23), end: at('2026-12-23', 1)}
    ];`);
  const html = run('renderTimeline()');
  assert.equal((html.match(/class="tlc-col/g) || []).length, 7);
  assert.match(html, /data-id="e1"\s+data-action-pointer="tlc-move"\s+style="top:37\.500%;height:8\.333%;left:calc\(0\.000% \+ 1px\);width:calc\(50\.000% - 3px\)/);
  assert.match(html, /data-id="e2"\s+data-action-pointer="tlc-move"\s+style="top:41\.667%;height:2\.083%;left:calc\(50\.000% \+ 1px\)/);
  // 日をまたぐ記録は、始まる日には開始のつまみ、終わる日には終了のつまみだけが付く
  assert.equal((html.match(/data-action-pointer="tlc-resize-start" data-id="e3"/g) || []).length, 1);
  assert.equal((html.match(/data-action-pointer="tlc-resize-end" data-id="e3"/g) || []).length, 1);
  // 1日表示は列が1つ。編集パネルは記録が見えている最初の列に1つだけ出す
  run("ui.editingEntry = 'e3';");
  assert.equal((run('renderTimeline()').match(/class="tlc-popover /g) || []).length, 1);
  run("ui.editingEntry = null; ui.timelineSpan = 'day';");
  assert.equal((run('renderTimeline()').match(/class="tlc-col/g) || []).length, 1);
});

test('calendar pointer drags create a draft and resize a record, and Ctrl+Z undoes the resize', () => {
  const { run, submit, listeners } = timelineClient();
  run(`ui.timelineView = 'calendar';
    data.entries = [{id:'e1', taskId:'a', start: at('2026-12-23', 9), end: at('2026-12-23', 10)}];
    var synced = []; syncEntryToGoogle = (entry) => { synced.push(entry.id); };`);
  // 列の高さ1440px = 1分1px
  const column = { dataset: { day: '2026-12-23' }, getBoundingClientRect: () => ({ top: 0, height: 1440, left: 0, right: 100 }), appendChild() {} };
  const pointer = (element, target) => ({
    target: { closest: (selector) => (selector === '[data-action-pointer]' ? element : target || null) },
    button: 0, pointerId: 1, clientX: 50, clientY: 0, preventDefault() {},
  });
  // 空き時間をクリックしただけ(14:10付近): 15分刻みにそろえた30分の下書きができる
  const empty = { dataset: { actionPointer: 'tlc-create' }, closest: () => column, setPointerCapture() {}, hasPointerCapture: () => false };
  listeners.pointerdown({ ...pointer(empty), clientY: 14 * 60 + 10 });
  listeners.pointerup({ pointerId: 1, clientX: 50, clientY: 14 * 60 + 10 });
  assert.equal(run("ui.timelineDraft.start === at('2026-12-23', 14) && ui.timelineDraft.end === at('2026-12-23', 14.5)"), true);
  const draft = run('renderTimeline()');
  assert.ok(draft.includes('class="tlc-block tlc-draft"'));
  assert.ok(draft.includes('name="start" step="60" value="14:00"') && draft.includes('name="end" step="60" value="14:30"'));
  submit('add-entry', { task: 'デザイン — Web', date: '2026-12-23', start: '14:00', end: '14:30' });
  assert.equal(run('ui.timelineDraft'), null);
  assert.equal(run('data.entries.length'), 2);
  // 下端のつまみを10:00から10:47へ: 5分刻みで10:45になり、カレンダーへ同期される
  const block = { classList: { add() {}, remove() {} }, style: {}, parentElement: column, querySelector: () => null };
  const handle = { dataset: { actionPointer: 'tlc-resize-end', id: 'e1' }, closest: (selector) => (selector === '.tlc-col' ? column : block),
    setPointerCapture() {}, hasPointerCapture: () => false };
  run('synced = [];');
  listeners.pointerdown({ ...pointer(handle), clientY: 600 });
  listeners.pointermove({ pointerId: 1, clientX: 50, clientY: 647 });
  assert.ok(Math.abs(parseFloat(block.style.height) - (105 / 1440) * 100) < 1e-9);
  listeners.pointerup({ pointerId: 1, clientX: 50, clientY: 647 });
  assert.equal(run("entryById('e1').end === at('2026-12-23', 10.75)"), true);
  assert.deepEqual(JSON.parse(run('JSON.stringify(synced)')), ['e1']);
  // ドラッグ直後のクリックでは編集を開かない
  listeners.click({ target: { closest: () => ({ dataset: { action: 'edit-entry', id: 'e1' } }) } });
  assert.equal(run('ui.editingEntry'), null);
  // Ctrl+Zで元の時刻へ戻る
  let prevented = false;
  listeners.keydown({ key: 'z', ctrlKey: true, target: { matches: () => false }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(run("entryById('e1').end === at('2026-12-23', 10)"), true);
});

test('timeline view switches are validated and week navigation moves by the shown span', () => {
  const { run, click } = timelineClient();
  click({ action: 'tl-view', value: 'calendar' });
  assert.equal(run('ui.timelineView'), 'calendar');
  click({ action: 'tl-view', value: '"><script>' });
  assert.equal(run('ui.timelineView'), 'calendar');
  click({ action: 'tl-zoom', delta: '1' });
  click({ action: 'tl-zoom', delta: '1' });
  assert.equal(run('ui.timelineZoom'), 2);
  // 週表示は7日ずつ、1日表示は1日ずつ動く
  assert.ok(run('renderTimeline()').includes('data-action="tl-shift" data-days="-7"'));
  click({ action: 'tl-shift', days: '-7' });
  assert.equal(run('ui.timelineDate'), '2026-12-16');
  click({ action: 'tl-open-day', day: '2026-12-18' });
  assert.equal(run("ui.timelineDate + '|' + ui.timelineSpan"), '2026-12-18|day');
  assert.ok(run('renderTimeline()').includes('data-action="tl-shift" data-days="1"'));
  // 日の見出しの「＋」は、その日を選んで手入力に切り替える
  click({ action: 'tl-view', value: 'list' });
  click({ action: 'tl-add-on', day: '2026-12-15' });
  assert.equal(run("ui.timelineDate + '|' + ui.timelineMode"), '2026-12-15|manual');
  assert.ok(run('renderTimeline()').includes('name="date" value="2026-12-15"'));
});
