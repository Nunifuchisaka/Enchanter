# CLAUDE.md

常に日本語で応答する。コミットメッセージも日本語で書く。

Enchanterはセルフホスト・単一ユーザー向けのタスク管理 + 作業時間計測ツール。ビルド不要・フレームワークなし・依存パッケージなしのバニラJS SPAで、Node標準の`http`だけで書いた`server.js`が全データを1つのJSONファイルに保存する。

## コマンド

- テスト: `npm test`(= `node --test`。`tests/*.test.js`を実行。数秒で終わる)
- 起動: `node server.js` → `http://localhost:8787`(`PORT`/`DATA_DIR`(既定`./data`)/`HOST`(既定`127.0.0.1`。認証がないためループバックのみ)/`BACKUP_KEEP_DAYS`(日次バックアップの保持日数。既定90、0で無期限)で上書き)
- ビルド・バンドラー・リンターはない。`file://`で直接開くと動かない(`js/main.js`の`init()`が検知してブロック)

## タスクの操作(登録・一覧・計測など)

ユーザーに頼まれたタスク操作は`node cli.js <コマンド>`で行う。サーバーの起動は不要で、画面を開いていれば数秒で反映される。コマンド一覧と出力形式は`node cli.js help`(短い)。例: `node cli.js add 請求書を送る -p Webサイト --start tomorrow -i 2`、`node cli.js ls --today`、`node cli.js done <id>`、画像候補の追加は`node cli.js img <id> add <ファイル|フォルダ>`。出力は1件1行で、先頭がid(前方一致で指定可)。

## トークンを節約するための作業ルール

- `data/`配下のファイルは直接読まない(`.claude/settings.json`でdenyしているのは`enchanter-data.json`だけだが、`backups/`やGoogle認証情報も読まない)。データの確認・変更は`cli.js`を使う。コードの動作確認には一時ディレクトリを`DATA_DIR`に指定してサンプルデータを使う
- 変更したい画面・機能から下の「ファイルマップ」で対象ファイルを決め、そのファイルだけを読む。関数を探すときは`Grep`で定義行(`^function 名前`)を見つけてから`Read`の`offset`/`limit`で必要な範囲だけ読む
- `README.md`はエンドユーザー向け。データ構造(スキーマ)を確認するとき以外は読まなくてよい

## ファイルマップ

フロントエンドは通常の`<script>`/`<link>`を`index.html`に並べて読み込む(モジュールではない)。トップレベルの宣言は全ファイルで共有されるので`import`は不要。**ファイルを追加・削除したら`index.html`の読み込みリストも更新する**(`tests/static-assets.test.js`が不一致を検出する)。読み込み時に実行されるコード(トップレベルの`const`の初期化など)は、それより前のファイルで定義されたものしか参照できない。

| 変更したいもの | ファイル |
| --- | --- |
| 定数・表示名(状態・重要度・繰り返し) | `js/constants.js` |
| 日付・時刻の計算/表示 | `js/time.js` |
| `data`/`ui`の定義、保存(`save`)、読み込み、受信箱の取り込み(`checkInbox`)、Google連携のクライアント側、`taskById`などの検索 | `js/state.js` |
| 絞り込み・並び順・タグ解析など純粋なロジック | `js/domain.js` |
| データを変更する操作(タイマー・状態変更・削除/取り消し)、URLハッシュ | `js/mutations.js` |
| 描画の共通部品(`esc`、選択肢、チップ、Todo/カンバン共通の絞り込みUI) | `js/render-common.js` |
| 各タブの描画 | `js/tab-todo.js`(タスク行の⋯メニューも) / `tab-kanban.js` / `tab-timeline.js`(計測バー・日ごとのリスト・週/日カレンダー。カレンダーの部品はガントの1日表示と共用) / `tab-gantt.js`(期間表示の横棒・1日表示。表示設定はlocalStorage`enchanter.gantt`) / `tab-report.js`(推移グラフ・期間の振り返りも) / `tab-manage.js` |
| 画像候補(比較ボード)のデータ操作・アップロード・表示設定 | `js/image-compare.js`(mutationsの直後。CLIも読み込む) |
| 画像候補の描画(タスク行のサムネイル・カンバンの表紙・比較ボード) | `js/view-compare.js` / `css/compare.css` |
| CSV出力・バックアップのインポート・追加インポート | `js/export.js` |
| `renderAll`(画面全体の再描画)・計測中表示・祝福演出(`celebrate`)・スリープ検知の確認 | `js/render-app.js`(全タブより後に読み込む。検知と処理は`mutations.js`の`noteTickGap`/`resolveSleepGap`) |
| デスクトップ通知(止め忘れ・今日締め切り・未済の恒常タスク。設定はlocalStorage) | `js/notify.js` |
| クリック・入力・送信・ドラッグ・キーボードの処理 | `js/events.js` |
| 経過時間の毎秒更新・`init()` | `js/main.js`(最後に読み込む) |
| スタイル | `css/base.css`(トークン・共通部品) / `css/<タブ名>.css` / `css/responsive.css`(最後。全タブを上書き) |
| データの検証(`sanitizeData`)・ファイルの読み書き・バックアップ・リビジョン・画像ファイルの保存と整理 | `store.js`(server.jsとcli.jsが共用) |
| API・静的配信・受信箱(`imports/`)・ローカルファイルを開く処理・Googleカレンダー連携 | `server.js` |
| タスク操作CLI | `cli.js`(`js/`のconstants〜mutationsをvmで読み込んで画面と同じ副作用を再利用する) |
| テスト | `tests/task-improvements.test.js`(画面・ロジック) / `tests/static-assets.test.js`(配信) / `tests/cli.test.js`(CLI・同時編集) |

テストは`index.html`の順にフロントのファイルを`vm`へ読み込み、`save`/`renderAll`をスタブにして`renderTodo()`などの戻り値(HTML文字列)を検証する。

## アーキテクチャ

### 状態と描画サイクル

- `data` — 永続化されるモデル`{ clients, categories, projects, tasks, entries, filters }`。`data/enchanter-data.json`と同じ形(詳細は`README.md`の「データ構造」)。`end: null`の`entries`は計測中で、複数タスクを同時に計測できる
- `ui` — タブ・日付範囲・絞り込み・編集中のidなど一時的な表示状態。永続化しない
- 更新は必ず「`data`/`ui`を直接変更 → `save()` → `renderAll()`」。`save()`は`data`全体を`PUT /api/data`し、`saveChain`で直列化される。CLIなど他の場所での変更を上書きしないよう、読み込み時のリビジョン(ファイル内容のハッシュ)を`If-Match`で送り、食い違えばサーバーが409を返して画面は最新を読み直す。画面は5秒ごとと再表示時に`/api/data/revision`を確認し、編集中でなければ外部の変更を取り込む(`checkExternalChange`)。`renderAll()`はアクティブなタブの`render*()`が返すHTML文字列で`#view`を丸ごと置き換える(仮想DOMなし)。最後に`buildHash()`の結果を`history.replaceState`でURLに反映するので、変更ごとにハッシュを更新する必要はない。`applyHash()`が`init()`と`hashchange`でハッシュを検証して`ui`へ戻す
- `task.status`は`todo`→`in_progress`→`waiting_review`→`done`の順に巡回する(`TASK_STATUS_ORDER`)。`done`になったとき(`setTaskStatus`)だけ計測中タイマーが止まる。タイマー開始で`todo`は`in_progress`になる。恒常的なタスク(`task.repeat`あり)は完了の概念がないため状態を変えられない(`isStatusLocked`。UI・CLIとも`setTaskStatus`で弾き、未完了なら`todo`に固定。サーバーの`sanitizeStatus`も同じ正規化をする)。例外として、以前の仕様で`done`になった過去分は`todo`へ戻すことだけ許す(`canChangeStatus`)。代わりに今回分(今日・今週・今月)の済みを`task.repeatDoneOn`(済みにした日)で持ち、`isRepeatDoneNow`が周期内かで判定する(周期が変われば自然に未済に戻る。UIは🔁ボタン、CLIは`done`/`done --undo`)
- 削除したタスク・作業記録は`data.trash`(ゴミ箱。`rememberDeletion`が入れ、`restoreTrashItem`で戻す)に保存される。30日・50件を超えた分は`store.js`の`sanitizeTrash`が保存時に捨てる。`deletionHistory`はこのページで削除したゴミ箱のidで、「直前の削除を取り消す」(`undoDeletion`)に使う
- カテゴリはマスタ(`data.categories`)を`task.categoryId`で参照する。タグはマスタなしの文字列配列(`allTags()`で導出)

### イベントと編集

- イベントは`js/events.js`の**イベント種別ごとに1つの委譲リスナー**で処理する。新しいコントロールは、テンプレートに`data-action="..."`(と`data-id`など)を付け、該当リスナーの`switch`に`case`を足す。要素ごとにリスナーを付けない
- 画像候補の比較ボードだけは全画面で重ねて表示する(`#compare-root`。`ui.compareTaskId`がある間`renderAll()`が描画し、背後の画面は`inert`にする)。キー操作は`handleCompareKey()`が他のショートカットより先に処理する
- タイムラインのカレンダーは、ドラッグ中は再描画せずブロックのDOMを直接動かし、離したときに`setEntryTimes()`で保存する(`events.js`の`startTimelineDrag`/`updateTimelineDrag`/`finishTimelineDrag`。直前の1回は`Ctrl+Z`で戻せる)。空き時間のドラッグは保存前の下書き`ui.timelineDraft`になり、ブロックの横のパネルで追加する。カレンダーの縦スクロール位置は`renderAll()`の前後で`rememberTimelineScroll()`/`afterRenderTimeline()`が引き継ぐ。リスト/カレンダーなどの表示設定はlocalStorage(`loadTimelinePrefs`/`saveTimelinePrefs`)
- ガントの期間表示の横棒は`startGanttDrag`/`updateGanttDrag`/`finishGanttDrag`(移動・両端の伸縮・予定のないタスクの帯から作成)、1日表示はタイムラインのカレンダーのドラッグを`data-plan="1"`の列で予定の時刻に読み替える(下書きは`ui.ganttDraft`)。予定の変更は`changeTaskPlan()`を通し、直前の1回を`Ctrl+Z`で戻せる
- 編集はモーダルではなくインラインフォーム。`ui.editingTask`などにidを入れると該当`render*`が行をフォームに差し替える。`clearEditing()`で全編集状態を戻してから新しい編集に入るので、編集中は常に1つだけ

### 認証なしのセキュリティモデル(必ず維持する)

信頼境界は「ポートに到達できる者すべて」。

- 状態変更系エンドポイント(`PUT /api/data`、`POST /api/images`、`POST /api/google/disconnect`、`POST /api/calendar/sync-entry`、`POST /api/calendar/delete-entries`、`POST /api/inbox/done`、`POST /api/open-local`)は`requireCsrfHeader()`で`X-Requested-With: enchanter`を必須にしている。サーバーは`OPTIONS`に応答せずCORSヘッダーも返さないので、外部サイトからのCSRFを防げる。新しい状態変更系エンドポイントも同じチェックを入れ、クライアントの`fetch()`にも同ヘッダーを付ける
- データファイルへの書き込みは必ず`store.js`の`writeData()`(内部で`sanitizeData()`を通す)を使う。`color`・`estimateMinutes`などクライアントが`esc()`なしでHTML属性に埋め込む値はここで形式を強制している。HTML属性に描画する列挙型の項目を追加するときは、サーバー側で検証するか描画時に`esc()`する
- 静的ファイルは`/`・`/index.html`と、`/js/`・`/css/`直下の英小文字・数字・ハイフン名のファイルだけを配信する(`staticRouteFor()`)
- 画像候補(`POST /api/images`)は中身のバイト列で形式を判定し(`detectImageType`)、PNG/JPEG/GIF/WebP/AVIFだけを`data/images/<32桁16進>.<拡張子>`に保存する。SVGはスクリプトを含められるので受け付けない。配信(`GET /api/images/<file>`)はファイル名の形式を固定し、`nosniff`とCSP(`sandbox`)を付ける

### その他

- `js/state.js`の`migrateFromLocalStorage`は旧localStorage版からの一回限りの移行。サーバー側が空のときだけ動く。利用者がいないか確認せずに削除しない
- Googleカレンダー連携は任意機能で、Googleとの通信はすべて`server.js`(`fetch`でREST APIを直接呼ぶ)。認証情報は`data/google-credentials.json`/`google-token.json`、作業記録とイベントの対応は`google-sync-map.json`。承認の期限切れ(400/401で更新が拒否された)は`google-token-expired.json`に記録し、再連携・解除で消す。クライアントは作業記録の`end`が確定するたびに`syncEntryToGoogle()`でfire-and-forget同期する。作業記録の削除(単体・タスク削除に伴う一括)時は`removeEntriesFromGoogle()`が`POST /api/calendar/delete-entries`で予定を消し、サーバーは`google-sync-map.json`から対応を外す。`undoDeletion()`で戻した記録は再同期され、新しい予定として作り直される。認証情報が無ければ`ui.googleStatus.configured`が`false`になり、どこでも不活性

## Claude Codeの運用指示

- このリポジトリでplan-modeの設計作業をPlan(またはその他の設計系)サブエージェントに委任する場合は、`model: "fable"`を指定して起動すること

### 秘書の受信箱(imports/)

`imports/`直下の`*.json`は`GET /api/inbox`で`sanitizeData()`を通して返され、`js/state.js`の`checkInbox()`が`js/export.js`の`planMerge()`/`applyMerge()`でid単位に追加取り込みし、保存成功後に`POST /api/inbox/done`で`imports/取り込み済み/`へ移す。`data/enchanter-data.json`をAIが読まずにタスクを渡すための仕組みなので、Claudeがタスクを追加するときはここにJSONを置く(idは`vrc-<名前>`のように固定にして重複を防ぐ)
