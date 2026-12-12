// Discord 側の処理: コマンド受付、スレッドごとの実行管理、進捗と結果の投稿。
import {
  AttachmentBuilder,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ThreadAutoArchiveDuration,
} from 'discord.js';
import path from 'node:path';
import { AGENTS } from './agents/index.js';
import { collectOutgoing, markSent, recordSent, saveAttachments, withAttachmentNote } from './attachments.js';
import { LINK_MAX_BYTES } from './sendLink.js';
import { createInboxWatcher } from './inbox.js';
import { createDashboards, renderSessions, sessionsEmbed, statusFromResult, titleFromThreadName } from './dashboard.js';
import { buildCommands, parseSetOptions } from './commands.js';
import { withRunOptions } from './config.js';
import { EXEC_TIMEOUT_MS, formatResult, runCommand } from './exec.js';
import { renderProgress, splitMessage, threadName, truncate, oneLine } from './format.js';
import { createProject, ProjectError } from './newProject.js';
import { runAgent as defaultRunAgent } from './runner.js';
import { withSkill } from './skills.js';

const PROGRESS_INTERVAL_MS = 5000;
const ATTACH_THRESHOLD = 6000;
const MAX_KEPT_ACTIVITIES = 50;
/** 表示・添付・スレッド作成・履歴の閲覧などに必要な権限（招待URL用） */
const INVITE_PERMISSIONS = '309237763072';

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

/** 選ばれたモデル・工数を「opus / high」のように表す（どちらも未指定なら空文字） */
const describeOptions = ({ model, effort }) => [model, effort].filter(Boolean).join(' / ');

function looksLikeAuthError(text) {
  return /authenticat|not logged in|log ?in|oauth|401|unauthorized|api key/i.test(text);
}

/**
 * @param {object} p
 * @param {ReturnType<import('./config.js').loadConfig>} p.config
 * @param {import('./sessions.js').SessionStore} p.sessions
 * @param {typeof defaultRunAgent} [p.runAgent]
 * @param {Pick<Console, 'info' | 'warn' | 'error'>} [p.log]
 * @param {ReturnType<import('./sendLink.js').createLinkClient> | null} [p.links] 大きいファイルをリンクにする（未設定なら null）
 */
export function createBot({ config, sessions, runAgent = defaultRunAgent, log = console, links = null, inboxOptions = {} }) {
  const sentLogFile = path.join(config.dataDir, 'sent-files.jsonl');
  const receivedLogFile = path.join(config.dataDir, 'received-files.jsonl');

  /** 利用者 → PC の受け取り箱（/upload）。届いたら PC に保存し、チャンネルに知らせる */
  const inbox = links
    ? createInboxWatcher({
        links,
        stateFile: path.join(config.dataDir, 'inbox.json'),
        log,
        ...inboxOptions,
        onReceived: async (watch, file) => {
          await recordSent(receivedLogFile, [
            { at: new Date().toISOString(), channelId: watch.channelId, name: file.name, size: file.size, path: file.path, via: 'upload-link' },
          ]).catch((err) => log.warn(`受け取りの記録に失敗: ${err.message}`));
          // Bot のスレッドなら、次の指示のときにエージェントへ場所を伝える
          const record = sessions.get(watch.channelId);
          if (record) await sessions.set(watch.channelId, { pendingFiles: [...(record.pendingFiles ?? []), file] });
          const size = `${(file.size / 1024 / 1024).toFixed(1)}MB`;
          const note = record ? '\n次の指示のときに、エージェントへこの場所を伝えます。' : '';
          await notify(watch.channelId, `📥 受け取りました: \`${file.name}\`（${size}）\nPC: \`${file.path}\`${note}`);
        },
        onFailed: (watch, name, reason) =>
          notify(watch.channelId, `⚠️ \`${name}\` を PC に取り出せませんでした（Cloudflare 側は 1 時間で消えます）: ${truncate(reason, 300)}`),
      })
    : null;

  async function notify(channelId, content) {
    try {
      const channel = await client.channels.fetch(channelId);
      await channel.send(content);
    } catch (err) {
      log.warn(`チャンネル ${channelId} に投稿できませんでした: ${err.message}`);
    }
  }
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    // エージェントの出力に @everyone などが含まれても通知を飛ばさない
    allowedMentions: { parse: [] },
  });

  /** スレッドID → 実行中ジョブ */
  const running = new Map();
  const isAllowed = (userId) => config.allowedUserIds.has(userId);

  /** チャンネルごとのセッション一覧（スレッドの状態が変わるたびに書き換える） */
  const dashboards = createDashboards({
    client,
    sessions: { get data() { return sessions.data ?? {}; } },
    guildId: config.guildId,
    storeFile: path.join(config.dataDir, 'dashboards.json'),
    log,
  });

  /** スレッドの状態を記録して、一覧を書き換える */
  async function markStatus(thread, status) {
    const channelId = thread.parentId ?? sessions.get(thread.id)?.channelId ?? null;
    await sessions.set(thread.id, { status, lastActivityAt: new Date().toISOString(), ...(channelId ? { channelId } : {}) });
    dashboards.refresh(channelId);
  }

  /**
   * 一覧に必要な項目（親チャンネル・タイトル）が無い、前からあるスレッドを埋める。
   * スレッドが消されていたら一覧から外す。
   * @returns {Promise<Set<string>>} 一覧を置くチャンネル
   */
  async function backfillSessions() {
    const channels = new Set();
    for (const [id, r] of Object.entries(sessions.data ?? {})) {
      if (r.missing) continue;
      if (r.channelId && r.title) {
        channels.add(r.channelId);
        continue;
      }
      try {
        const thread = await client.channels.fetch(id);
        await sessions.set(id, {
          channelId: thread.parentId,
          title: r.title ?? titleFromThreadName(thread.name),
          lastActivityAt: r.lastActivityAt ?? r.updatedAt,
          status: r.status ?? 'done',
        });
        channels.add(thread.parentId);
      } catch (err) {
        if (err.code === 10003 || /Unknown Channel/i.test(err.message)) await sessions.set(id, { missing: true });
        else log.warn(`スレッド ${id} を確認できませんでした: ${err.message}`);
      }
    }
    return channels;
  }

  client.once(Events.ClientReady, async (c) => {
    log.info(`ログインしました: ${c.user.tag}`);
    log.info(`招待URL: https://discord.com/oauth2/authorize?client_id=${c.user.id}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}`);
    await registerCommands();
    if (inbox) {
      const resumed = await inbox.resume();
      if (resumed) log.info(`受け取り箱 ${resumed} 件の見張りを続けます`);
    }
    const channels = await backfillSessions();
    for (const channelId of channels) await dashboards.refreshNow(channelId);
    if (channels.size) log.info(`セッション一覧を更新しました（${channels.size} チャンネル）`);
  });

  /**
   * スラッシュコマンドを登録し直す（プロジェクトの選択肢を今の一覧に合わせる）。
   * @returns {Promise<boolean>} 登録できたか
   */
  async function registerCommands() {
    try {
      const guild = await client.guilds.fetch(config.guildId);
      await guild.commands.set(buildCommands(Object.keys(config.projects), config.agents));
      log.info(`スラッシュコマンドを登録しました: ${guild.name}（プロジェクト ${Object.keys(config.projects).length} 件）`);
      return true;
    } catch (err) {
      log.error(`サーバー ${config.guildId} にコマンドを登録できませんでした。招待URLで Bot をサーバーに追加し、GUILD_ID を確認してください: ${err.message}`);
      return false;
    }
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    try {
      if (!isAllowed(interaction.user.id)) {
        log.warn(`許可されていないユーザーの操作を拒否: ${interaction.user.tag} (${interaction.user.id})`);
        await interaction.reply(ephemeral('この Bot を使う権限がありません。'));
        return;
      }
      switch (interaction.commandName) {
        case 'claude':
        case 'codex':
          await startFromCommand(interaction);
          break;
        case 'set':
          await setFromCommand(interaction);
          break;
        case 'skill':
          await skillFromCommand(interaction);
          break;
        case 'exec':
          await execFromCommand(interaction);
          break;
        case 'stop':
          await stopFromCommand(interaction);
          break;
        case 'projects':
          await interaction.reply(ephemeral(listProjects()));
          break;
        case 'new':
          await newFromCommand(interaction);
          break;
        case 'upload':
          await uploadFromCommand(interaction);
          break;
        case 'sessions': {
          const project = interaction.options.getString('project');
          const rendered = renderSessions({ records: Object.entries(sessions.data ?? {}), guildId: config.guildId, project, perProject: 6 });
          await interaction.reply({
            embeds: [sessionsEmbed(rendered, { title: project ? `📋 ${project} のセッション` : '📋 セッション一覧' })],
            flags: MessageFlags.Ephemeral,
          });
          break;
        }
        default:
          await interaction.reply(ephemeral('不明なコマンドです。'));
      }
    } catch (err) {
      log.error('コマンド処理でエラー:', err);
      const msg = ephemeral(`エラーが発生しました: ${truncate(err.message, 1500)}`);
      try {
        if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
        else await interaction.reply(msg);
      } catch {
        /* 応答できなくても続行 */
      }
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    if (message.author.bot || !message.channel.isThread()) return;
    const record = sessions.get(message.channel.id);
    if (!record) return; // この Bot のスレッドではない
    if (!isAllowed(message.author.id)) return;
    try {
      if (running.has(message.channel.id)) {
        await message.reply('まだ前の作業を実行中です。終わってから送るか、`/stop` で中断してください。');
        return;
      }
      const prompt = message.content.trim();
      const attachments = [...message.attachments.values()];
      if (!prompt && !attachments.length) {
        await message.reply('テキストで指示を送るか、ファイルを添付してください。');
        return;
      }
      if (!config.projects[record.project]) {
        await message.reply(`プロジェクト \`${record.project}\` が projects.json から消えているため続けられません。`);
        return;
      }
      const withFiles = await receiveFiles(message.channel.id, prompt, attachments, (text) => message.reply(text));
      // モデルと工数は、このスレッドを始めたときの選択をそのまま引き継ぐ
      void execute(message.channel, {
        agentName: record.agent,
        projectName: record.project,
        prompt: withFiles,
        resumeId: record.sessionId,
        model: record.model ?? null,
        effort: record.effort ?? null,
      });
    } catch (err) {
      log.error('メッセージ処理でエラー:', err);
    }
  });

  /**
   * 添付を PC に保存して、置き場所をプロンプトに書き添える。
   * @param {(text: string) => Promise<unknown>} notify 受け取れなかったものを知らせる
   */
  async function receiveFiles(threadId, prompt, attachments, notify) {
    if (!attachments.length) return prompt;
    const dir = path.join(config.dataDir, 'uploads', threadId);
    let saved = [];
    let skipped = [];
    try {
      ({ saved, skipped } = await saveAttachments(attachments, { dir }));
    } catch (err) {
      log.warn(`[${threadId}] 添付の保存に失敗: ${err.message}`);
      await notify(`⚠️ 添付ファイルを保存できませんでした: ${truncate(err.message, 300)}`).catch(() => {});
      return prompt;
    }
    if (saved.length) log.info(`[${threadId}] 添付 ${saved.length} 件を保存: ${dir}`);
    if (skipped.length) {
      const lines = skipped.map((s) => `- ${s.name}: ${s.reason}`).join('\n');
      await notify(`⚠️ 受け取れなかったファイルがあります\n${lines}`).catch(() => {});
    }
    return withAttachmentNote(prompt || '添付したファイルを確認してください。', saved);
  }

  /**
   * エージェントが `_send` に置いたファイルを Discord へ送る。
   * 添付できない大きさのものは、1 時間だけ有効なリンクにする（links が設定されているとき）。
   * 送ったものは `_send/_sent` に残し、どこに残したかを data/sent-files.jsonl に記録する。
   */
  async function sendFiles(thread, projectName) {
    const cwd = config.projects[projectName];
    let files = [];
    let large = [];
    let skipped = [];
    try {
      ({ files, large, skipped } = await collectOutgoing(cwd, { linkMaxBytes: links ? LINK_MAX_BYTES : 0 }));
    } catch (err) {
      log.warn(`[${thread.id}] 送信ファイルの確認に失敗: ${err.message}`);
      return;
    }
    if (skipped.length) {
      const lines = skipped.map((s) => `- ${s.name}: ${s.reason}`).join('\n');
      await thread.send(`⚠️ 送れなかったファイルがあります（\`_send\` に残しています）\n${lines}`).catch(() => {});
    }
    const record = (moved, extra = {}) =>
      recordSent(
        sentLogFile,
        moved.map((m) => ({ at: new Date().toISOString(), threadId: thread.id, project: projectName, name: m.name, size: m.size, path: m.savedPath, ...extra })),
      ).catch((err) => log.warn(`[${thread.id}] 送信の記録に失敗: ${err.message}`));

    if (files.length) {
      try {
        await thread.send({
          content: `📎 ファイル ${files.length} 件（PC にも残しています: \`${path.join(cwd, '_send', '_sent')}\`）`,
          files: files.map((f) => new AttachmentBuilder(f.path, { name: f.name })),
        });
        await record(await markSent(files), { via: 'discord' }); // 送れたものだけ _send/_sent へ移す
        log.info(`[${thread.id}] ファイル ${files.length} 件を送信`);
      } catch (err) {
        log.warn(`[${thread.id}] ファイルの送信に失敗: ${err.message}`);
        await thread.send(`⚠️ ファイルを送れませんでした（\`_send\` に残しています）: ${truncate(err.message, 300)}`).catch(() => {});
      }
    }
    for (const file of large) await sendAsLink(thread, file, record);
  }

  /** 1 ファイルを Worker へ上げてリンクを投稿する。失敗したら `_send` に残して知らせる */
  async function sendAsLink(thread, file, record) {
    const size = `${(file.size / 1024 / 1024).toFixed(1)}MB`;
    const status = await thread.send(`⏫ \`${file.name}\`（${size}）をアップロード中…`).catch(() => null);
    const show = (content) => (status ? status.edit(content) : thread.send(content)).catch(() => {});
    let shown = 0;
    try {
      const startedAt = Date.now();
      const r = await links.upload(file, {
        onProgress: (sent) => {
          const pct = Math.floor((sent * 100) / file.size);
          if (pct < 100 && pct - shown >= 10) {
            shown = pct;
            void show(`⏫ \`${file.name}\`（${size}）をアップロード中… ${pct}%`);
          }
        },
      });
      const [moved] = await markSent([file]);
      await record([moved], { via: 'link', expiresAt: new Date(r.expiresAt * 1000).toISOString() });
      log.info(`[${thread.id}] リンクで送信: ${file.name} ${size} ${Math.round((Date.now() - startedAt) / 1000)}s`);
      const label = file.name.replace(/[[\]()]/g, '_');
      await show(
        [
          `🔗 [${label}](${r.url})（${size}）`,
          `<t:${r.expiresAt}:t> まで有効です（1 時間で消えます）`,
          `PC にも残しています: \`${moved.savedPath}\``,
        ].join('\n'),
      );
    } catch (err) {
      log.warn(`[${thread.id}] リンクにできませんでした: ${file.name}: ${err.message}`);
      await show(`⚠️ \`${file.name}\`（${size}）をリンクにできませんでした（\`_send\` に残しています）: ${truncate(err.message, 300)}`);
    }
  }

  function listProjects() {
    const lines = Object.entries(config.projects).map(([name, dir]) => `- \`${name}\` … ${dir}`);
    return `**登録プロジェクト**\n${lines.join('\n')}`;
  }

  async function startFromCommand(interaction) {
    const agentName = interaction.commandName;
    const agent = AGENTS[agentName];
    const projectName = interaction.options.getString('project', true);
    const prompt = interaction.options.getString('prompt', true);
    const model = interaction.options.getString('model');
    const effort = interaction.options.getString('effort');
    const file = interaction.options.getAttachment('file');
    const skill = interaction.options.getString('skill');

    if (skill && !(config.agents.claude.skills ?? []).includes(skill)) {
      await interaction.reply(ephemeral(`スキル \`${skill}\` は選択肢にありません。`));
      return;
    }
    if (!config.projects[projectName]) {
      await interaction.reply(ephemeral(`プロジェクト \`${projectName}\` は登録されていません。`));
      return;
    }
    if (!canStartThread(interaction.channel)) {
      await interaction.reply(
        ephemeral('スレッドを作れる通常のテキストチャンネルで実行してください（スレッド内では返信するだけで続きを指示できます）。'),
      );
      return;
    }

    const chosen = [skill ? `🧩 ${skill}` : '', describeOptions({ model, effort }), file ? `📎 ${file.name}` : '']
      .filter(Boolean)
      .join(' · ');
    const header = `**${agent.label}** · \`${projectName}\`${chosen ? ` · ${chosen}` : ''}`;
    await interaction.reply({ content: `${header}\n>>> ${truncate(prompt, 1800)}` });
    const starter = await interaction.fetchReply();
    await openThread(starter, { agentName, projectName, prompt, ownerId: interaction.user.id, model, effort, skill, file });
  }

  /** スレッドを作れる通常のテキストチャンネルか */
  const canStartThread = (channel) => Boolean(channel) && !channel.isThread() && 'threads' in channel;

  /** 投稿したメッセージからスレッドを作り、エージェントに最初の指示を渡す */
  async function openThread(starter, { agentName, projectName, prompt, ownerId, model = null, effort = null, skill = null, file = null }) {
    const thread = await starter.startThread({
      name: threadName(AGENTS[agentName].label, projectName, prompt),
      // 1 日だと左の一覧からすぐ消えて追いにくいので、1 週間残す
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    });
    const now = new Date().toISOString();
    await sessions.set(thread.id, {
      agent: agentName,
      project: projectName,
      sessionId: null,
      ownerId,
      model,
      effort,
      title: oneLine(prompt, 80),
      channelId: starter.channelId,
      createdAt: now,
      lastActivityAt: now,
    });
    void (async () => {
      // スキルはプロンプトの先頭に `/スキル名` として付ける（添付の案内は末尾に付く）
      const withFiles = await receiveFiles(thread.id, withSkill(prompt, skill), file ? [file] : [], (t) => thread.send(t));
      await execute(thread, { agentName, projectName, prompt: withFiles, resumeId: null, model, effort });
    })();
  }

  /** 作成を 1 件ずつ行う（同時に打たれても、件数と名前の重なりを正しく確かめるため） */
  let creating = Promise.resolve();

  /** 新しいフォルダを作ってプロジェクトに登録する。prompt があれば、そのままスレッドで作業を始める */
  async function newFromCommand(interaction) {
    const name = interaction.options.getString('name', true).trim();
    const prompt = interaction.options.getString('prompt')?.trim() || null;
    const agentName = interaction.options.getString('agent') ?? 'claude';
    const git = interaction.options.getBoolean('git') ?? true;
    const agent = AGENTS[agentName];

    if (!agent) {
      await interaction.reply(ephemeral(`エージェント \`${agentName}\` は使えません。`));
      return;
    }
    // 何かを作る前に、スレッドを作れる場所かを確かめる
    if (prompt && !canStartThread(interaction.channel)) {
      await interaction.reply(
        ephemeral('最初の指示を付けるときは、スレッドを作れる通常のテキストチャンネルで実行してください（指示なしならどこでも使えます）。'),
      );
      return;
    }

    await interaction.deferReply();
    const task = creating.then(async () => {
      const r = await createProject({
        name,
        parentDir: config.projectsRoot,
        projectsFile: config.projectsFile,
        projects: config.projects,
        git,
      });
      config.projects[name] = r.dir;
      return r;
    });
    creating = task.catch(() => {});

    let result;
    try {
      result = await task;
    } catch (err) {
      if (!(err instanceof ProjectError)) throw err;
      await interaction.editReply(`❌ プロジェクトを作れませんでした: ${err.message}`);
      return;
    }
    log.info(`[new] ${interaction.user.tag} プロジェクト ${name} を作成: ${result.dir}（git: ${result.git}）`);

    const lines = [`📁 プロジェクト \`${name}\` を作りました … \`${result.dir}\``];
    if (result.git === 'initialized') lines.push('- `git init` 済み');
    if (result.git === 'failed') lines.push(`- ⚠️ \`git init\` に失敗しました（フォルダは使えます）: ${truncate(result.gitError ?? '', 300)}`);
    const registered = await registerCommands();
    if (!registered) lines.push('- ⚠️ コマンドの選択肢を更新できませんでした。Bot を起動し直すと出ます');
    else if (!prompt) lines.push(`- \`/claude project:${name}\` で作業を頼めます`);

    if (!prompt) {
      await interaction.editReply(lines.join('\n'));
      return;
    }
    await interaction.editReply(`${lines.join('\n')}\n\n**${agent.label}** · \`${name}\`\n>>> ${truncate(prompt, 1800)}`);
    const starter = await interaction.fetchReply();
    await openThread(starter, { agentName, projectName: name, prompt, ownerId: interaction.user.id });
  }

  /** スレッドの今の設定を読める形にする */
  function settingsText(record) {
    const base = config.agents[record.agent];
    const show = (value, fallback) => (value ? `\`${value}\`` : `既定（${fallback ? `\`${fallback}\`` : 'CLI まかせ'}）`);
    return [
      `**${AGENTS[record.agent].label}** · \`${record.project}\``,
      `- モデル: ${show(record.model, base.model)}`,
      `- 工数: ${show(record.effort, base.effort)}`,
    ].join('\n');
  }

  /** スレッドの途中でモデル・工数を変える（prompt を付ければそのまま実行する） */
  async function setFromCommand(interaction) {
    const channel = interaction.channel;
    const record = channel?.isThread() ? sessions.get(channel.id) : null;
    if (!record) {
      await interaction.reply(ephemeral('この Bot が作ったスレッドの中で使ってください。'));
      return;
    }
    const agent = AGENTS[record.agent];
    const model = interaction.options.getString('model');
    const effort = interaction.options.getString('effort');
    const prompt = interaction.options.getString('prompt')?.trim();

    if (!model && !effort && !prompt) {
      await interaction.reply(ephemeral(`このスレッドの設定\n${settingsText(record)}`));
      return;
    }
    if (prompt && running.has(channel.id)) {
      await interaction.reply(ephemeral('まだ前の作業を実行中です。終わってから送るか、`/stop` で中断してください。'));
      return;
    }

    // 選択肢は両エージェント共通なので、このスレッドで使えない値はここで弾く
    const { patch, error } = parseSetOptions(
      { model, effort },
      { label: agent.label, models: config.agents[record.agent].models, efforts: agent.efforts },
    );
    if (error) {
      await interaction.reply(ephemeral(error));
      return;
    }

    if (Object.keys(patch).length) await sessions.set(channel.id, patch);
    const next = { ...record, ...patch };

    if (!prompt) {
      await interaction.reply(`⚙ 設定を変えました（次の指示から有効です）\n${settingsText(next)}`);
      return;
    }
    if (!config.projects[next.project]) {
      await interaction.reply(ephemeral(`プロジェクト \`${next.project}\` が projects.json から消えているため続けられません。`));
      return;
    }
    const chosen = describeOptions(next);
    await interaction.reply(`⚙ ${chosen || '既定'}\n>>> ${truncate(prompt, 1800)}`);
    void execute(channel, {
      agentName: next.agent,
      projectName: next.project,
      prompt,
      resumeId: next.sessionId ?? null,
      model: next.model ?? null,
      effort: next.effort ?? null,
    });
  }

  /**
   * スレッドの続きとして、スキルを付けて指示する。
   * プロジェクト・エージェント・モデル・工数はスレッドのものをそのまま使う。
   */
  async function skillFromCommand(interaction) {
    const channel = interaction.channel;
    const record = channel?.isThread() ? sessions.get(channel.id) : null;
    if (!record) {
      await interaction.reply(
        ephemeral('この Bot が作ったスレッドの中で使ってください（新しく始めるときは `/claude` の skill を使います）。'),
      );
      return;
    }
    if (record.agent !== 'claude') {
      await interaction.reply(ephemeral('スキルは Claude のスレッドでだけ使えます。'));
      return;
    }
    const skill = interaction.options.getString('skill', true);
    const prompt = interaction.options.getString('prompt', true).trim();
    const file = interaction.options.getAttachment('file');

    if (!(config.agents.claude.skills ?? []).includes(skill)) {
      await interaction.reply(ephemeral(`スキル \`${skill}\` は選択肢にありません。`));
      return;
    }
    if (running.has(channel.id)) {
      await interaction.reply(ephemeral('まだ前の作業を実行中です。終わってから送るか、`/stop` で中断してください。'));
      return;
    }
    if (!config.projects[record.project]) {
      await interaction.reply(ephemeral(`プロジェクト \`${record.project}\` が projects.json から消えているため続けられません。`));
      return;
    }

    const chosen = [`🧩 ${skill}`, file ? `📎 ${file.name}` : ''].filter(Boolean).join(' · ');
    await interaction.reply(`${chosen}\n>>> ${truncate(prompt, 1800)}`);
    void (async () => {
      const withFiles = await receiveFiles(channel.id, withSkill(prompt, skill), file ? [file] : [], (t) => channel.send(t));
      await execute(channel, {
        agentName: record.agent,
        projectName: record.project,
        prompt: withFiles,
        resumeId: record.sessionId ?? null,
        model: record.model ?? null,
        effort: record.effort ?? null,
      });
    })();
  }

  /** スマホなどから PC へ送るためのページのリンクを出す（本人にだけ見える返信） */
  async function uploadFromCommand(interaction) {
    if (!inbox) {
      await interaction.reply(ephemeral('大きいファイル用のリンクが未設定です（`scripts/setup-send-link.js` を実行してください）。'));
      return;
    }
    const channelId = interaction.channelId;
    const { id, url, expiresAt } = await links.createInbox();
    const dir = path.join(config.dataDir, 'uploads', channelId);
    void inbox.start({ id, expiresAt, channelId, dir });
    log.info(`[upload] ${interaction.user.tag} 受け取り箱 ${id} を開きました（${channelId}）`);
    const inThread = Boolean(sessions.get(channelId));
    await interaction.reply(
      ephemeral(
        [
          `📤 **[ここを開いてファイルを送ってください](${url})**`,
          `- <t:${expiresAt}:t> まで使えます（1 回 10 件・1 ファイル 2GB まで）`,
          `- 届いたものは PC の \`${dir}\` に保存し、このチャンネルでお知らせします`,
          inThread ? '- このスレッドの次の指示で、エージェントに場所を伝えます' : '',
          '- このリンクを知っている人は誰でも送れます。人に見せないでください',
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    );
  }

  /** エージェントを介さず、PC でコマンドを1回実行する */
  async function execFromCommand(interaction) {
    const command = interaction.options.getString('command', true).trim();
    const projectName = interaction.options.getString('project');
    if (projectName && !config.projects[projectName]) {
      await interaction.reply(ephemeral(`プロジェクト \`${projectName}\` は登録されていません。`));
      return;
    }
    const cwd = projectName ? config.projects[projectName] : config.rootDir;

    // 実行に時間がかかるので、先に「考え中」を返しておく（3秒で切れるため）
    await interaction.deferReply();
    log.info(`[exec] ${interaction.user.tag} cwd=${cwd} :: ${oneLine(command, 200)}`);
    const result = await runCommand(command, { cwd, timeoutMs: EXEC_TIMEOUT_MS });
    log.info(`[exec] 終了コード ${result.code ?? '-'}（${Math.round(result.durationMs / 1000)}秒）`);

    const text = formatResult(command, result, { timeoutMs: EXEC_TIMEOUT_MS, label: projectName ?? '' });
    if (text.length > ATTACH_THRESHOLD) {
      await interaction.editReply({
        content: `${splitMessage(text)[0]}\n\n📎 全文は添付ファイルを見てください`,
        files: [new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: 'exec.txt' })],
      });
      return;
    }
    const [first, ...rest] = splitMessage(text);
    await interaction.editReply(first);
    for (const chunk of rest) await interaction.followUp(chunk);
  }

  async function stopFromCommand(interaction) {
    const job = interaction.channel?.isThread() ? running.get(interaction.channel.id) : null;
    if (!job) {
      await interaction.reply(ephemeral('このスレッドで実行中の作業はありません。'));
      return;
    }
    job.stopRequested = true;
    job.cancel?.('stopped');
    await interaction.reply('⏹ 中断を指示しました。');
  }

  /** スレッドでエージェントを1回実行し、進捗と結果を投稿する */
  async function execute(thread, { agentName, projectName, prompt, resumeId, model = null, effort = null }) {
    // /upload で届いたファイルがあれば、場所をこの指示に書き添えて、一度だけ伝える
    const pending = sessions.get(thread.id)?.pendingFiles ?? [];
    if (pending.length) {
      prompt = withAttachmentNote(prompt, pending);
      await sessions.set(thread.id, { pendingFiles: [] });
    }
    const agent = AGENTS[agentName];
    const settings = withRunOptions(config.agents[agentName], { model, effort });
    // await より前に登録して、同じスレッドでの二重実行を防ぐ
    const job = { cancel: null, stopRequested: false };
    running.set(thread.id, job);

    const startedAt = Date.now();
    const activities = [];
    let total = 0;
    let status = 'running';
    let progressMsg = null;
    let lastRendered = '';
    let ticker = null;
    let knownSessionId = resumeId;

    const render = () =>
      renderProgress({ label: agent.label, activities, total, elapsedMs: Date.now() - startedAt, status, timeoutMinutes: config.timeoutMinutes });
    const refresh = async () => {
      if (!progressMsg) return;
      const content = render();
      if (content === lastRendered) return;
      lastRendered = content;
      try {
        await progressMsg.edit(content);
      } catch (err) {
        log.warn(`進捗の更新に失敗: ${err.message}`);
      }
    };
    const addActivity = (text) => {
      total += 1;
      activities.push(text);
      if (activities.length > MAX_KEPT_ACTIVITIES) activities.shift();
    };

    try {
      await markStatus(thread, 'running');
      lastRendered = render();
      progressMsg = await thread.send(lastRendered);
      ticker = setInterval(refresh, PROGRESS_INTERVAL_MS);

      log.info(
        `[${thread.id}] ${agent.label} 開始 project=${projectName} model=${settings.model ?? '-'} effort=${settings.effort ?? '-'} resume=${resumeId ?? '-'}`,
      );
      const run = runAgent({
        agent,
        prompt,
        resumeId,
        cwd: config.projects[projectName],
        settings,
        timeoutMs: config.timeoutMinutes * 60_000,
        onEvent: (ev) => {
          if (ev.type === 'activity') addActivity(ev.text);
          else if (ev.type === 'message') addActivity(`💬 ${oneLine(ev.text, 90)}`);
          else if (ev.type === 'warning') addActivity(`⚠️ ${oneLine(ev.text, 90)}`);
          else if (ev.type === 'session' && ev.id && ev.id !== knownSessionId) {
            knownSessionId = ev.id;
            void sessions.set(thread.id, { sessionId: ev.id });
          }
        },
      });
      job.cancel = run.cancel;
      if (job.stopRequested) run.cancel('stopped');

      const result = await run.done;
      clearInterval(ticker);
      status = result.status;
      log.info(`[${thread.id}] ${agent.label} 終了 status=${result.status} exit=${result.exitCode} ${Math.round(result.durationMs / 1000)}s`);
      await refresh();
      await postResult(thread, result);
      await sendFiles(thread, projectName);
      await markStatus(thread, statusFromResult(result));
    } catch (err) {
      log.error(`[${thread.id}] 実行中に Bot 側でエラー:`, err);
      await markStatus(thread, 'failed').catch(() => {});
      try {
        await thread.send(`❌ Bot 内部のエラー: ${truncate(err.message, 1500)}`);
      } catch {
        /* 投稿できなくても続行 */
      }
    } finally {
      clearInterval(ticker);
      running.delete(thread.id);
    }
  }

  async function postResult(thread, result) {
    const text = result.text;
    if (result.status === 'success') {
      await sendLong(thread, text || '（応答テキストはありませんでした）');
      return;
    }
    if (result.status === 'stopped') {
      await thread.send('中断しました。返信すれば同じセッションで続きを指示できます。');
      return;
    }
    if (result.status === 'timeout') {
      await thread.send(`${config.timeoutMinutes}分を超えたので中断しました。返信すれば同じセッションで続きを指示できます。`);
      return;
    }
    const parts = [`❌ 失敗しました（終了コード ${result.exitCode ?? '-'}）`];
    if (result.spawnError) parts.push(`起動できませんでした: ${result.spawnError}`);
    if (text) parts.push(text);
    const tail = result.stderrTail.trim();
    if (tail) parts.push('```', truncate(tail.slice(-1200).replace(/```/g, "'''"), 1200), '```');
    if (looksLikeAuthError(`${text}\n${tail}`)) {
      parts.push('💡 ログインが切れている可能性があります。PC で `claude auth login`（Codex は `codex login`）を実行してください。');
    }
    await sendLong(thread, parts.join('\n'));
  }

  async function sendLong(channel, text) {
    if (text.length > ATTACH_THRESHOLD) {
      const preview = splitMessage(text)[0];
      await channel.send({
        content: `${preview}\n\n📎 全文は添付ファイルを見てください`,
        files: [new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: 'result.md' })],
      });
      return;
    }
    for (const chunk of splitMessage(text)) await channel.send(chunk);
  }

  return {
    client,
    start: () => client.login(config.discordToken),
    /** 実行中の作業をすべて止める（終了時用） */
    stopAll: () => {
      inbox?.stopAll(); // data/inbox.json は残す（次の起動で見張りを続ける）
      dashboards.stop();
      for (const job of running.values()) {
        job.stopRequested = true;
        job.cancel?.('stopped');
      }
    },
    runningCount: () => running.size,
  };
}
