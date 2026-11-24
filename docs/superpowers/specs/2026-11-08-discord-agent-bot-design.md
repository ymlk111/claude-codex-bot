# Discord から自宅PCの Claude Code / Codex を操作する Bot — 設計

日付: 2026-11-08

## 目的

外出先などから Discord に指示を書くと、自宅PCの Claude Code (`claude`) と Codex (`codex`) が
指定したプロジェクトで作業し、結果を Discord に返す。

## 決定事項

| 項目 | 決定 |
|---|---|
| 置き場所 | `C:\claude-codex-bot`（既存の `C:\discordbot` とは独立） |
| 作業フォルダ | `projects.json` に登録したプロジェクトをコマンドで選ぶ |
| 権限 | 全自動（Claude: `bypassPermissions` / Codex: `--dangerously-bypass-approvals-and-sandbox`） |
| 会話 | Discord スレッド 1 つ = 1 セッション。スレッド内の返信で続きを送る |
| 実装 | Node.js + discord.js。CLI を子プロセスとして起動（ログイン済みの認証をそのまま使う） |

## Discord での操作

- `/claude project:<選択> prompt:<指示>` / `/codex ...` … 返信メッセージからスレッドを作り、作業を開始
- スレッド内の通常メッセージ … 同じエージェント・同じセッションで続きを実行
- `/stop`（スレッド内） … 実行中の作業を中断
- `/projects` … 登録プロジェクトの一覧（本人にだけ見える）

## 構成

```
src/
  index.js        起動・終了処理、二重起動防止（ローカルポートを使ったロック）
  config.js       .env と projects.json の読み込みと検証
  bot.js          Discord のイベント処理、スレッドごとの実行管理、進捗表示
  commands.js     スラッシュコマンド定義
  runner.js       子プロセスの起動・JSON 行の解析・タイムアウト・中断（プロセスツリーごと終了）
  env.js          子プロセスに渡す環境変数（Bot の秘密情報を渡さない）
  sessions.js     スレッドID → {agent, project, sessionId} の保存（data/sessions.json）
  format.js       2000 文字分割（コードブロック考慮）、進捗表示の文面
  agents/
    claude.js     `claude -p --output-format stream-json` の引数組み立てと出力解析
    codex.js      `codex exec --json` の引数組み立てと出力解析
```

各エージェントは同じ形の「正規化イベント」を返す:

- `session` … セッションID（再開に使う）
- `activity` … ツール使用やコマンド実行の一行説明
- `message` … 途中のアシスタント発言
- `warning` … 致命的でない警告
- `final` … 最終回答（`isError` 付き）

## 実行方法

- 指示文は標準入力で渡す（Windows の引数エスケープ問題を避ける）
- Claude: 2 回目以降は `--resume <session_id>`
- Codex: 2 回目以降は `codex exec resume <thread_id> -`（`resume` は `-C` を受け付けないため、子プロセスの cwd をプロジェクトにする）
- Claude Code のセッション内から Bot を起動した場合、親セッション用の環境変数（`CLAUDECODE`, `CLAUDE_CODE_*`, `ANTHROPIC_BASE_URL` など）が子の claude の認証を壊すため除去する

## 進捗と結果

- 実行中は進捗メッセージ 1 つを 5 秒ごとに編集（直近 10 件の操作と経過時間）
- 終了時に状態（完了 / エラー / 中断 / タイムアウト）へ書き換え、最終回答を投稿
- 2000 文字超は分割、6000 文字超は先頭を表示して全文を `result.md` で添付

## 安全対策

- `ALLOWED_USER_IDS` 以外のユーザーは使えない（コマンドには本人にだけ見える拒否メッセージ、スレッド返信は無視）
- コマンドは `GUILD_ID` のサーバーにだけ登録
- Bot の投稿はメンションを一切発火させない（`allowedMentions: { parse: [] }`）
- 同じスレッドでは同時に 1 つしか実行しない
- 1 回の実行は `RUN_TIMEOUT_MINUTES`（既定 30 分）で強制終了
- `DISCORD_TOKEN` などは子プロセスに渡さない。`.env` は git 管理外
- エージェントへの追加指示で「破壊的な操作は実行せず確認を求める」よう伝える

## エラー処理

- 失敗時は終了コード・最終メッセージ・stderr の末尾をスレッドに表示
- 認証エラーらしき出力には再ログインの手順を添える
- 設定エラーは起動時にまとめて表示して終了（終了コード 2）

## 常駐

- `scripts/run-bot.ps1` … Bot を起動し、異常終了時は 15 秒後に再起動。ログは `logs/bot.log`
- `scripts/install-startup.ps1` … スタートアップにショートカットを登録（管理者権限不要）
  - 当初案のタスクスケジューラはログオン時トリガーの登録に管理者権限が要る場合があるため、
    スタートアップフォルダ＋再起動ループに変更した
- `scripts/stop-bot.ps1` … 起動中の Bot を止める

## テスト

- `node --test`：出力解析（実機で取った Codex の出力を含む）、メッセージ分割、セッション保存、設定読み込み、
  偽エージェントを使った runner（成功・失敗・タイムアウト・中断・日本語の受け渡し）
- `npm run try -- <claude|codex> <フォルダ> "<指示>"`：Discord なしで実機の CLI を動かして確認

## 今回やらないこと

画像・添付ファイルの受け渡し、複数人での利用、Web UI、モデルの Discord 上での切り替え
