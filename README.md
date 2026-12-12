# Claude / Codex Discord Bot

Discord から、自宅やオフィスの PC で動く **Claude Code** と **Codex** に作業を指示する Bot です。
外出先からスマホで指示を出し、結果を受け取れます。

---

> [!WARNING]
> **この Bot は、Discord からのメッセージをそのまま PC 上のコマンド実行につなげます。**
>
> - Claude / Codex は**確認なしでファイルの作成・編集・削除やコマンド実行を行います**（`--permission-mode bypassPermissions` / `--dangerously-bypass-approvals-and-sandbox`）
> - つまり **Discord アカウントを乗っ取られた場合、その PC で任意の操作が行われます**
> - 使う前に必ず [安全について](#安全について) を読み、**Discord の二段階認証を有効にしてください**
> - 仕事用PCや、他人のデータがある PC での利用は慎重に判断してください

---

## できること

| コマンド | 内容 |
|---|---|
| `/claude project:<プロジェクト> prompt:<指示>` | Claude に依頼（専用スレッドが作られます） |
| `/codex project:<プロジェクト> prompt:<指示>` | Codex に依頼 |
| **スレッド内で返信** | 同じ会話の続きとして指示（前の内容を覚えています。改行も使えます） |
| `/set` | スレッドの途中でモデル・工数を変える |
| `/skill skill:<スキル> prompt:<指示>` | スレッドの続きとして、スキルを使って指示（プロジェクトの指定は不要） |
| `/exec command:<コマンド>` | **PC でコマンドを1回実行**（エージェントを通しません） |
| `/stop` | スレッドで実行中の作業を中断 |
| `/projects` | 登録プロジェクトの一覧 |
| `/new name:<名前>` | **新しいフォルダを作ってプロジェクトに登録**（`prompt` を付ければそのまま作業開始） |
| `/upload` | **スマホなどから PC へ大きいファイル（動画など・2GB まで）を送る**リンクを出す（1 時間有効） |
| `/sessions` | **セッションの一覧**をプロジェクトごと・状態つきで表示（自分にだけ見える。`project:` で絞り込み） |

### セッションを追いやすくする

- スレッドを作ったチャンネルに、Bot が **「📋 セッション一覧」** のメッセージを 1 つ置き、スレッドの状態が変わるたびに書き換えます。
  プロジェクトごとに、⏳作業中 / ❓確認待ち / ✅完了 / ❌失敗 と最終更新が並び、名前をタップするとそのスレッドへ飛べます
- 「確認待ち」は、エージェントの回答の最後の段落が質問になっているものです
- Bot にピン留めの権限が無いときは、一覧のメッセージを長押し → **ピン留め** してください（1 回だけ。以後は Bot が中身を書き換えます）
- 一覧のメッセージを消しても、次に状態が変わったときに作り直します
- スレッドは **1 週間**で自動アーカイブされます（以前は 1 日）

実行中は進捗メッセージ（直近の操作と経過時間）が更新され、終わると回答が投稿されます。
長い回答は分割され、さらに長い場合は `result.md` として添付されます。

### モデルと工数を選ぶ

`/claude` `/codex` では、任意で **model**（使うモデル）と **effort**（思考にかける工数）を選べます。
省略すると `.env` の既定、さらに省略すると各 CLI の既定になります。選んだ設定はそのスレッドの返信にも引き継がれます。

| | model | effort |
|---|---|---|
| `/claude` | opus / sonnet / fable / haiku | low / medium / high / xhigh / max |
| `/codex` | gpt-6.2-sol / gpt-6.3-astra / gpt-6.1-terra / gpt-6-luna | low / medium / high / xhigh / max / ultra |

Codex のモデルの目安:

| モデル | 向いている作業 |
|---|---|
| `gpt-6.2-sol` | 最新の主力。ふだんの開発 |
| `gpt-6.3-astra` | 最上位。いちばん難しい作業（Codex CLI 0.177 以降が必要。古いと「ChatGPT アカウントでは使えない」と出ます） |
| `gpt-6.1-terra` | 画像の理解やブラウザ操作が得意 |
| `gpt-6-luna` | 速くて安い。簡単な作業 |

Claude の `opus` / `sonnet` / `fable` / `haiku` は**エイリアス**なので、CLI を更新すれば自動で最新版を指します。
特定の版に固定したいときは `.env` にフル ID を書いてください。

### スキル（デザイン系プラグインなど）を使う

`/claude` の **skill** で、Claude Code に入れてあるスキルを選べます（Claude のみ）。

```
/claude project:my-app skill:design-taste-frontend prompt:カフェのLPを作って。スクショを _send に置いて
```

選択肢には、次のうち **PC に入っているものだけ**が自動で出ます。

| スキル | 用途 |
|---|---|
| `design-taste-frontend` | サイト・LP を作り込む（完了時にブラウザで品質チェック） |
| `frontend-design:frontend-design` | 配色・タイポ・レイアウトの方向づけ |
| `figma:figma-design-to-code` | Figma のデザインをコードにする |
| `figma:figma-generate-design` | Figma にデザインを起こす |
| `figma:figma-implement-motion` | Figma のモーションを実装する |
| `dataviz` | グラフ・ダッシュボード |

- 好きなスキルを出したいときは `.env` の `CLAUDE_SKILLS` にカンマ区切りで書きます（25件まで）
- **スレッドの途中では `/skill`** を使います。プロジェクトやモデルはスレッドから引き継ぐので、スキルと指示だけ選べば済みます
  ```
  /skill skill:design-taste-frontend prompt:ヒーローをもっと大胆に
  ```
- 選択肢に無いスキルも、プロンプトの先頭に `/スキル名` と書けば使えます
- Figma 系は Figma との連携（MCP）の認証が必要です。PC で `claude` を起動して `/mcp` から認証してください

> [!NOTE]
> **使えるモデルは契約プランや CLI のバージョンによって変わります。**
> 上の一覧は既定値です。`.env` の `CLAUDE_MODELS` / `CODEX_MODELS` に好きなモデル名をカンマ区切りで書けば差し替えられます。
> **CLI が古いと新しいモデルを呼べません**。まず各 CLI を更新してください。

### 使えるモデルを調べる

一部のプランや新しいモデルは、人によって使えたり使えなかったりします。実際に1回ずつ動かして確かめられます。

```powershell
npm run models                                    # 既定の候補をまとめて確認
npm run models -- claude                          # claude だけ
npm run models -- claude opus,claude-opus-5-5     # 試したいモデルを指定
```

```
■ Claude（3 件を確認します）
  ✓ opus
  ✓ sonnet
  ✗ claude-opus-5-5   Claude Code 2.1.222 does not support this model; version 2.1.280 or newer...

  .env に書くなら:
  CLAUDE_MODELS=opus,sonnet
```

**使えたものだけを `.env` に書けば、コマンドの選択肢もそれだけになります。**
`/exec command:npm run models` と打てば、**Discord からそのまま確認**できます。

### 会話の途中で変える

スレッドの中で `/set` を使うと、**会話の内容を保ったまま**モデルや工数だけを切り替えられます。
軽いモデルで下調べ → 難しいところだけ重いモデルで、といった使い方ができます。

- `/set model:opus` … 次の指示から opus を使う
- `/set effort:max prompt:さっきの件を詰めて` … 変更して、そのまま指示する
- `/set model:（既定に戻す）` … `.env` の既定に戻す
- `/set`（何も指定しない） … 今の設定を表示する

モデルの選択肢には Claude と Codex の両方が `opus（Claude）` のように並びます。
そのスレッドと違うほうを選んだときは、設定を変えずにエラーを返します。

> [!TIP]
> スラッシュコマンドは、入力欄に `/set` と打った時点で出る**候補から選んで**ください。
> 文字として送信すると、ただのメッセージとしてエージェントに渡ってしまいます。

### ファイルのやりとり

**渡す（Discord → PC）**

- `/claude … file:<ファイル>` で1件、スレッドへの返信に添付すれば一度に10件まで
- 添付だけ送って本文を書かなくても動きます
- `data/uploads/<スレッドID>/` に保存され、その場所がエージェントに伝わります（画像や PDF もそのまま読めます）
- 受け取れなかったものは理由つきで返信します（大きすぎる・件数超過など）

**受け取る（PC → Discord）**

- エージェントが**作業フォルダ直下の `_send` フォルダ**に置いたファイルが、作業の最後に自動で添付されます
- 「このログを Discord に送って」と頼めば、エージェントが `_send` に置きます
- 送信できたものは `_send/_sent/` に移動します（**消えません**）。送れなかったものは `_send` に残ります
- **10MB を超えるもの（動画など。2GB まで）は、1 時間だけ有効なダウンロードリンク**で届きます（下の「大きいファイル」）
- 送ったものは、PC のどこに残したかを Discord に表示し、`data/sent-files.jsonl` にも 1 行ずつ記録します

上限は、渡すほうが **1ファイル 10MB**、受け取るほうが **添付 10MB・リンク 2GB**、どちらも **一度に 10 件**です。

### 大きいファイル（動画など）

10MB を超えるファイルは Cloudflare（R2 + Worker）に上げ、リンクを投稿します。

- リンクは **1 時間で無効**になり、ファイルも **1 時間で消えます**（Worker が 5 分おきに消します。止まったときの保険として R2 の「1 日で消す」ルールもあります）
- 動画はスマホのブラウザでそのまま再生・シークできます
- **期限内は、リンクを知っている人なら誰でも開けます。** 署名つきなので、推測やリンクの書き換えでは開けません
- PC には `_send/_sent/` に残ります（消すのは Cloudflare 側だけ）

**逆向き（スマホなど → PC）は `/upload`** — 10MB を超えて Discord に添付できないものを送れます。

1. 送りたいチャンネルかスレッドで `/upload` を打つ（リンクは**本人にだけ**見える返信で届きます）
2. リンクを開き、ファイルを選んで「送る」（1 回 10 件・1 ファイル 2GB まで。リンクは 1 時間有効）
3. Bot が数秒おきに見に行き、届いたものを PC の `data/uploads/<チャンネルID>/` に保存して、そのチャンネルに場所を知らせます。
   Cloudflare 側からはすぐ消します
4. Bot のスレッドで使った場合は、次の指示のときにエージェントへ保存場所を伝えます

受け取った記録は `data/received-files.jsonl` に残ります。開いているリンクは `data/inbox.json` に残るので、途中で Bot を起動し直しても受け取りを続けます。
**リンクを知っている人は誰でも PC へ送れます。** 人に見せないでください。

**用意する（1 回だけ）** — wrangler で Cloudflare にログインしてある PC で:

```powershell
$env:WRANGLER = "C:\どこかの\node_modules\wrangler\bin\wrangler.js"
node scripts\setup-send-link.js
```

バケット `codex-bot-send` と Worker `codex-bot-send` を作り、接続先と署名の鍵を `data/send-link.json` に保存します（`.env` は使いません）。
最後に実物で上げ下ろしを確かめます。終わったら Bot を起動し直してください。`data/send-link.json` が無ければ、今までどおり 10MB までです。

> Claude デスクトップアプリの中で `wrangler login` した場合、ログイン情報はアプリ専用の場所にあります。
> そのときは `$env:XDG_CONFIG_HOME = "$env:LOCALAPPDATA\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\xdg.config"` を付けて実行してください。

### 新しいプロジェクトを始める

`/new name:my-tool` で新しいフォルダ（既定では `C:\my-tool`）を作り、`git init` して `projects.json` に登録します。
**Bot を起動し直さなくても、すぐ `/claude` `/codex` `/exec` の選択肢に出ます。**

| オプション | 内容 |
|---|---|
| `name`（必須） | プロジェクト名。そのままフォルダ名になります（空白と `< > : " / \ \| ? *` は使えません） |
| `prompt` | 最初の指示。書くとスレッドを作り、作ったフォルダで作業を始めます |
| `agent` | `prompt` を任せるエージェント（未指定なら Claude） |
| `git` | `False` にすると `git init` しません |

- **すでにあるフォルダと、登録済みの名前（大文字小文字だけ違うものも含む）は断ります。** 既存のフォルダには一切触りません
- フォルダを作る場所は `.env` の `PROJECTS_ROOT` で変えられます（未指定なら Bot のフォルダと同じ階層）
- プロジェクトは 25 件までです（Discord の選択肢の上限）。超えるときは `projects.json` から使わないものを外してください

### コマンドを直接実行する

エージェントに頼まず、PC でコマンドをそのまま実行できます。更新作業や状態確認に向いています。

```
/exec command:npm run models
/exec command:claude update
/exec command:git log --oneline -5  project:my-app
```

- `project` を選ぶとそのフォルダで、省略すると Bot のフォルダで実行します
- **5分**を超えると中断します
- 出力は UTF-8 で受け取るので、**日本語も文字化けしません**
- Bot のトークンなどの設定値は渡りません（`src/env.js` で除外）

---

## 必要なもの

| | |
|---|---|
| OS | **Windows 10 / 11**（自動起動スクリプトが PowerShell 製のため。Bot 本体は他 OS でも動く可能性がありますが未検証です） |
| Node.js | **22 以上** |
| Claude Code CLI | `claude` コマンド（[インストール手順](https://docs.claude.com/en/docs/claude-code/overview)） |
| Codex CLI | `codex` コマンド（`npm i -g @openai/codex`） |
| アカウント | Claude と ChatGPT（Codex）の、それぞれ CLI を使えるプラン |

Claude だけ、Codex だけでも使えますが、起動時に両方のパスを確認します（見つからない場合はエラーで止まります）。

---

## セットアップ

### 1. Discord で Bot を作る

1. <https://discord.com/developers/applications> を開き **New Application**（名前は自由）
2. 左メニュー **Bot** → **Reset Token** → 表示されたトークンをコピー
   （あとで `.env` に貼ります。**他人に見せないでください**）
3. 同じ **Bot** 画面の *Privileged Gateway Intents* で **MESSAGE CONTENT INTENT** をオンにして **Save**
   （オフだとスレッドへの返信を読めません）
4. （推奨）同じ画面の **PUBLIC BOT** をオフにして、他人が Bot をサーバーに追加できないようにする
   - オフにできない場合は、左メニュー **Installation** の *Install Link* を **None** にしてから再度オフにします
5. 左メニュー **OAuth2** で **Client ID** をコピーし、下の URL の `<CLIENT_ID>` を置き換えてブラウザで開き、自分のサーバーに追加します

   ```
   https://discord.com/oauth2/authorize?client_id=<CLIENT_ID>&scope=bot%20applications.commands&permissions=309237763072
   ```

   （Bot を起動したときのログにも、同じ招待 URL が表示されます）
6. Discord アプリの **ユーザー設定 → 詳細設定 → 開発者モード** をオンにし、
   - サーバー名を右クリック →「サーバー ID をコピー」
   - 自分のアイコンを右クリック →「ユーザー ID をコピー」

### 2. 取得して組み立てる

好きな場所にクローンしてください（以下は `C:\claude-codex-bot` に置く例です）。

```powershell
git clone https://github.com/<あなたのアカウント>/claude-codex-bot.git C:\claude-codex-bot
cd C:\claude-codex-bot
npm install
```

### 3. `.env` を作る

```powershell
copy env.example .env
notepad .env
```

最低限、次の 3 つを埋めます。

| 項目 | 値 |
|---|---|
| `DISCORD_TOKEN` | 手順 1-2 のトークン |
| `GUILD_ID` | 手順 1-6 のサーバー ID |
| `ALLOWED_USER_IDS` | 手順 1-6 のあなたのユーザー ID（**ここに書いた人以外は Bot を使えません**。カンマ区切りで複数可） |

任意の設定（既定のモデル・工数、実行時間の上限、モデルの選択肢など）は `env.example` のコメントを読んでください。

### 4. プロジェクトを登録する

Bot から操作したいフォルダを `projects.json` に書きます（**最大 25 件**）。

```powershell
copy projects.example.json projects.json
notepad projects.json
```

```json
{
  "my-app": "C:\\path\\to\\my-app",
  "another": "D:\\work\\another"
}
```

左が Discord のコマンドに表示される名前、右が実際のフォルダです。
**存在しないフォルダは起動時に警告を出して除外されます。**
Discord の `/new` で作ったプロジェクトは、ここに自動で追記されます。

### 5. CLI にログインする

**Claude**：Bot は単体の `claude` コマンドを使います。デスクトップアプリとはログインが別です。
寝ている間にログインが切れないよう、長期トークンをおすすめします。

```powershell
claude setup-token
```

表示されたトークンを `.env` の `CLAUDE_CODE_OAUTH_TOKEN=` に貼ります。
（`claude auth login` でも動きますが、ときどきログインし直しが必要です）

**Codex**：`codex login status` で確認できます（未ログインなら `codex login`）。

### 6. 動かしてみる

まず Discord を使わず、エージェントだけを動かして確認できます。

```powershell
npm run try -- codex C:\path\to\my-app "このプロジェクトの概要を3行で"
npm run try -- claude C:\path\to\my-app "このプロジェクトの概要を3行で"
```

問題なければ Bot として起動します（止めるときは Ctrl+C）。

```powershell
npm start
```

ログに「スラッシュコマンドを登録しました」と出たら、Discord で `/claude` を試してください。

### 7. PC 起動時に自動で動かす

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1 -StartNow
```

- スタートアップに登録され、ログオンすると裏で起動します（画面には出ません）
- 落ちても 15 秒後に自動で再起動します（設定ミスのときは再起動せず止まります）
- ログ: `logs\bot.log`
- 止める: `powershell -ExecutionPolicy Bypass -File scripts\stop-bot.ps1`
- 自動起動をやめる: `powershell -ExecutionPolicy Bypass -File scripts\uninstall-startup.ps1`
- **`.env` や `projects.json` を手で変えたら（`/new` で作ったときは不要）、止めてから `install-startup.ps1 -StartNow` で起動し直してください**
- **PC がスリープすると Bot も止まります。** 外から使うなら、Windows の設定 → システム → 電源 でスリープを「なし」にしてください

---

## 安全について

必ず読んでから使ってください。

- Claude / Codex は**確認なしでファイル編集やコマンド実行を行います**
  （取り返しのつかない操作（大量削除、`git push --force` など）は実行せず確認を求めるよう、エージェントには指示しています）
- **`/exec` は打ったコマンドをそのまま実行します**（エージェントの判断を挟みません）。`ALLOWED_USER_IDS` の管理はより重要になります
- Bot を使えるのは `ALLOWED_USER_IDS` に書いた人だけです。ほかの人のコマンドは拒否し、スレッドへの返信は無視します
- **Discord アカウントを乗っ取られると、その PC で何でも実行されてしまいます。二段階認証は必ずオンにしてください**
- Bot トークンが漏れたら、すぐ Developer Portal で **Reset Token** してください
- Bot のトークンなどの設定値は、Claude / Codex には渡していません（`src/env.js` で除外しています）
- Bot の投稿ではメンション（@everyone など）が通知されないようにしています
- 大きいファイルのリンクは、**1 時間のあいだ誰でも開けます**。スレッドを人に見せるときは注意してください。署名の鍵は `data/send-link.json` と Worker の secret にだけあります
- `.env` `projects.json` `data/` `logs/` `_send/` は `.gitignore` 済みです。**フォークして公開する際も、これらをコミットしないよう注意してください**

### 会話の履歴について

会話の内容は Bot ではなく、各 CLI の保存場所に残ります。

| | 保存先 |
|---|---|
| Claude | `~/.claude/projects/<作業フォルダ名>/<セッションID>.jsonl` |
| Codex | `~/.codex/sessions/<年>/<月>/<日>/rollout-*.jsonl.zst` |

Bot 自身が持つのは `data/sessions.json`（スレッド ID とセッション ID の対応表）だけです。
履歴を消したいときは、上記のファイルを直接削除してください。

---

## 困ったとき

| 症状 | 確認すること |
|---|---|
| `/claude` などのコマンドが出てこない | Bot をサーバーに追加したか、`GUILD_ID` が正しいか、`logs\bot.log` |
| スレッドに返信しても反応しない | MESSAGE CONTENT INTENT がオンか、`ALLOWED_USER_IDS` に自分の ID があるか |
| 「ログインが切れている可能性」と出る | PC で `claude setup-token`（または `claude auth login`）、Codex は `codex login` |
| 「まだ前の作業を実行中です」 | 終わるのを待つか `/stop` |
| 30 分で止まる | `.env` の `RUN_TIMEOUT_MINUTES` を増やす |
| モデルを選ぶと `model_not_found` | まず `npm i -g @openai/codex@latest` で CLI を更新（古いと新しいモデルを呼べません）。それでも出るなら契約で使えないモデルなので `.env` の `CODEX_MODELS` から外してください |
| 起動しない | `logs\bot.log` の最後を見てください（設定エラーは内容が日本語で出ます） |

---

## 開発メモ

```
src/
  index.js        起動・終了、二重起動防止
  config.js       .env と projects.json の読み込み・検証
  bot.js          Discord のイベント処理、スレッドごとの実行管理、進捗表示
  commands.js     スラッシュコマンド定義、/set の入力チェック
  runner.js       CLI を子プロセスで起動し、JSON 出力を読む（タイムアウト・中断）
  env.js          子プロセスに渡す環境変数の整理
  sessions.js     スレッドとセッション ID の対応を data/sessions.json に保存
  attachments.js  添付の受け取り（data/uploads）と _send からの送り出し
  format.js       メッセージ分割・進捗表示
  exec.js         /exec のコマンド実行と結果の整形
  skills.js       スキルの検出と、プロンプトへの付け方
  newProject.js   /new のフォルダ作成・git init・projects.json への追記
  sendLink.js     大きいファイルを Worker へ上げて、1 時間だけ有効なリンクにする。/upload の箱の操作
  inbox.js        /upload の箱を見張り、届いたものを PC に取り出す（data/inbox.json で起動し直しても続ける）
  dashboard.js    セッション一覧（状態の判定・表示・チャンネルごとの一覧メッセージの書き換え。data/dashboards.json）
worker/           大きいファイルをやり取りする Cloudflare Worker（署名の確認・Range・アップロード用ページ・1 時間で消す定期実行）
  agents/         claude / codex それぞれの起動引数と出力の読み方
scripts/          自動起動・停止・お試し実行・モデルの確認
tests/            node:test のテスト
```

```powershell
npm test
```

設計: [docs/superpowers/specs/2026-11-08-discord-agent-bot-design.md](docs/superpowers/specs/2026-11-08-discord-agent-bot-design.md)

---

## ライセンス

[MIT](LICENSE)
