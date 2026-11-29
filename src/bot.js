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
import { collectOutgoing, markSent, saveAttachments, withAttachmentNote } from './attachments.js';
import { buildCommands, parseSetOptions } from './commands.js';
import { withRunOptions } from './config.js';
import { EXEC_TIMEOUT_MS, formatResult, runCommand } from './exec.js';
import { renderProgress, splitMessage, threadName, truncate, oneLine } from './format.js';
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
 */
export function createBot({ config, sessions, runAgent = defaultRunAgent, log = console }) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    // エージェントの出力に @everyone などが含まれても通知を飛ばさない
    allowedMentions: { parse: [] },
  });

  /** スレッドID → 実行中ジョブ */
  const running = new Map();
  const isAllowed = (userId) => config.allowedUserIds.has(userId);

  client.once(Events.ClientReady, async (c) => {
    log.info(`ログインしました: ${c.user.tag}`);
    log.info(`招待URL: https://discord.com/oauth2/authorize?client_id=${c.user.id}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}`);
    try {
      const guild = await c.guilds.fetch(config.guildId);
      await guild.commands.set(buildCommands(Object.keys(config.projects), config.agents));
      log.info(`スラッシュコマンドを登録しました: ${guild.name}（プロジェクト ${Object.keys(config.projects).length} 件）`);
    } catch (err) {
      log.error(`サーバー ${config.guildId} にコマンドを登録できませんでした。上の招待URLで Bot をサーバーに追加し、GUILD_ID を確認してください: ${err.message}`);
    }
  });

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

  /** エージェントが `_send` に置いたファイルを Discord へ送る */
  async function sendFiles(thread, cwd) {
    let files = [];
    let skipped = [];
    try {
      ({ files, skipped } = await collectOutgoing(cwd));
    } catch (err) {
      log.warn(`[${thread.id}] 送信ファイルの確認に失敗: ${err.message}`);
      return;
    }
    if (skipped.length) {
      const lines = skipped.map((s) => `- ${s.name}: ${s.reason}`).join('\n');
      await thread.send(`⚠️ 送れなかったファイルがあります（\`_send\` に残しています）\n${lines}`).catch(() => {});
    }
    if (!files.length) return;
    try {
      await thread.send({
        content: `📎 ファイル ${files.length} 件`,
        files: files.map((f) => new AttachmentBuilder(f.path, { name: f.name })),
      });
      await markSent(files); // 送れたものだけ _send/_sent へ移す
      log.info(`[${thread.id}] ファイル ${files.length} 件を送信`);
    } catch (err) {
      log.warn(`[${thread.id}] ファイルの送信に失敗: ${err.message}`);
      await thread.send(`⚠️ ファイルを送れませんでした（\`_send\` に残しています）: ${truncate(err.message, 300)}`).catch(() => {});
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
    const channel = interaction.channel;
    if (!channel || channel.isThread() || !('threads' in channel)) {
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
    const thread = await starter.startThread({
      name: threadName(agent.label, projectName, prompt),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
    });
    await sessions.set(thread.id, {
      agent: agentName,
      project: projectName,
      sessionId: null,
      ownerId: interaction.user.id,
      model,
      effort,
    });
    void (async () => {
      // スキルはプロンプトの先頭に `/スキル名` として付ける（添付の案内は末尾に付く）
      const withFiles = await receiveFiles(thread.id, withSkill(prompt, skill), file ? [file] : [], (t) => thread.send(t));
      await execute(thread, { agentName, projectName, prompt: withFiles, resumeId: null, model, effort });
    })();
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
      await sendFiles(thread, config.projects[projectName]);
    } catch (err) {
      log.error(`[${thread.id}] 実行中に Bot 側でエラー:`, err);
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
      for (const job of running.values()) {
        job.stopRequested = true;
        job.cancel?.('stopped');
      }
    },
    runningCount: () => running.size,
  };
}
