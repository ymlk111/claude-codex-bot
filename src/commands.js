// スラッシュコマンドの定義。
import { SlashCommandBuilder } from 'discord.js';
import { AGENTS } from './agents/index.js';

const MAX_CHOICES = 25; // Discord の選択肢の上限

/** `/set` で「.env の既定に戻す」を選んだときの値 */
export const RESET_VALUE = 'default';
const RESET_CHOICE = { name: '（既定に戻す）', value: RESET_VALUE };

const toChoices = (values) => values.slice(0, MAX_CHOICES).map((v) => ({ name: v, value: v }));

/** スレッドのエージェントが分からないので、両方のモデルを「名前（Claude）」の形で並べる */
function allModelChoices(agentSettings) {
  const choices = [RESET_CHOICE];
  for (const [name, agent] of Object.entries(AGENTS)) {
    for (const model of agentSettings[name]?.models ?? agent.models) {
      choices.push({ name: `${model}（${agent.label}）`, value: model });
    }
  }
  return choices.slice(0, MAX_CHOICES);
}

function allEffortChoices() {
  const efforts = [...new Set(Object.values(AGENTS).flatMap((a) => a.efforts))];
  return [RESET_CHOICE, ...toChoices(efforts)].slice(0, MAX_CHOICES);
}

/**
 * `/set` で選ばれた値を、セッションに保存する形に直す（null は「.env の既定に戻す」）。
 * 選択肢はエージェント共通なので、そのスレッドのエージェントで使えない値はここで弾く。
 * @param {{ model?: string | null, effort?: string | null }} chosen
 * @param {{ label: string, models: string[], efforts: string[] }} agent
 * @returns {{ patch: { model?: string | null, effort?: string | null }, error?: undefined } | { error: string, patch?: undefined }}
 */
export function parseSetOptions({ model, effort }, agent) {
  const patch = {};
  const reject = (value, allowed) =>
    `\`${value}\` は ${agent.label} では使えません。${allowed.map((v) => `\`${v}\``).join(' / ')} から選んでください。`;

  if (model) {
    if (model !== RESET_VALUE && !agent.models.includes(model)) return { error: reject(model, agent.models) };
    patch.model = model === RESET_VALUE ? null : model;
  }
  if (effort) {
    if (effort !== RESET_VALUE && !agent.efforts.includes(effort)) return { error: reject(effort, agent.efforts) };
    patch.effort = effort === RESET_VALUE ? null : effort;
  }
  return { patch };
}

/**
 * @param {string[]} projectNames
 * @param {Record<string, { models?: string[], skills?: string[] }>} [agentSettings] モデル・スキルの選択肢（省略時は各エージェントの既定）
 */
export function buildCommands(projectNames, agentSettings = {}) {
  const projects = toChoices(projectNames);
  // スキル（プラグインのスラッシュコマンド）は Claude だけ
  const skills = toChoices(agentSettings.claude?.skills ?? []);
  const skillOption = (o) =>
    o.setName('skill').setDescription('使うスキル（デザイン系プラグインなど。Claude のみ）').addChoices(...skills);

  const agentCommand = (name, label) => {
    const agent = AGENTS[name];
    const models = agentSettings[name]?.models ?? agent.models;
    // 必須オプションは任意オプションより前に置く必要がある
    const command = new SlashCommandBuilder()
      .setName(name)
      .setDescription(`${label} に作業を依頼します（スレッドが作られ、返信で続きを指示できます）`)
      .addStringOption((o) =>
        o.setName('project').setDescription('作業するプロジェクト').setRequired(true).addChoices(...projects),
      )
      .addStringOption((o) => o.setName('prompt').setDescription('指示内容').setRequired(true).setMaxLength(6000));
    if (models.length) {
      command.addStringOption((o) =>
        o.setName('model').setDescription('使うモデル（未指定なら既定）').addChoices(...toChoices(models)),
      );
    }
    if (agent.efforts.length) {
      command.addStringOption((o) =>
        o
          .setName('effort')
          .setDescription('思考にかける工数。多いほど賢く、遅くなります（未指定なら既定）')
          .addChoices(...toChoices(agent.efforts)),
      );
    }
    command.addAttachmentOption((o) =>
      o.setName('file').setDescription('渡したいファイル（複数渡すときはスレッドに返信して添付してください）'),
    );
    if (name === 'claude' && skills.length) command.addStringOption(skillOption);
    return command;
  };

  const setCommand = new SlashCommandBuilder()
    .setName('set')
    .setDescription('このスレッドのモデル・工数を変えます（スレッドの中で使います）')
    .addStringOption((o) =>
      o.setName('model').setDescription('使うモデル（スレッドのエージェントに合うものを選んでください）').addChoices(...allModelChoices(agentSettings)),
    )
    .addStringOption((o) => o.setName('effort').setDescription('思考にかける工数').addChoices(...allEffortChoices()))
    .addStringOption((o) =>
      o.setName('prompt').setDescription('変えたあとすぐ指示したい場合はここに書きます').setMaxLength(6000),
    );

  // スレッドの中で、続きの指示にスキルを付ける（プロジェクトもエージェントもスレッドから引き継ぐ）
  const skillCommand = new SlashCommandBuilder()
    .setName('skill')
    .setDescription('このスレッドの続きとして、スキルを使って指示します（Claude のスレッドの中で使います）')
    .addStringOption((o) => skillOption(o).setRequired(true))
    .addStringOption((o) => o.setName('prompt').setDescription('指示内容').setRequired(true).setMaxLength(6000))
    .addAttachmentOption((o) => o.setName('file').setDescription('渡したいファイル'));

  // エージェントを介さず、PC でコマンドをそのまま実行する
  const execCommand = new SlashCommandBuilder()
    .setName('exec')
    .setDescription('PC でコマンドを1回実行します（PowerShell。エージェントは通しません）')
    .addStringOption((o) =>
      o.setName('command').setDescription('実行するコマンド').setRequired(true).setMaxLength(1500),
    )
    .addStringOption((o) =>
      o.setName('project').setDescription('実行する場所（省略すると Bot のフォルダ）').addChoices(...projects),
    );

  // 新しいフォルダを作ってプロジェクトに登録する（prompt があれば、そのまま作業を始める）
  const newCommand = new SlashCommandBuilder()
    .setName('new')
    .setDescription('新しいフォルダを作ってプロジェクトに登録します（指示を書けば、そのまま作業を始めます）')
    .addStringOption((o) =>
      o.setName('name').setDescription('プロジェクト名（そのままフォルダ名になります）').setRequired(true).setMaxLength(100),
    )
    .addStringOption((o) =>
      o.setName('prompt').setDescription('最初の指示（書けばスレッドを作って作業を始めます）').setMaxLength(6000),
    )
    .addStringOption((o) =>
      o
        .setName('agent')
        .setDescription('最初の指示を任せるエージェント（未指定なら Claude）')
        .addChoices(...Object.entries(AGENTS).map(([value, a]) => ({ name: a.label, value }))),
    )
    .addBooleanOption((o) => o.setName('git').setDescription('git init するか（未指定なら する）'));

  return [
    agentCommand('claude', 'Claude Code'),
    agentCommand('codex', 'Codex'),
    setCommand,
    ...(skills.length ? [skillCommand] : []),
    execCommand,
    new SlashCommandBuilder().setName('stop').setDescription('このスレッドで実行中の作業を中断します'),
    new SlashCommandBuilder().setName('projects').setDescription('登録されているプロジェクトの一覧を表示します'),
    newCommand,
    new SlashCommandBuilder()
      .setName('sessions')
      .setDescription('セッション（スレッド）の一覧を、プロジェクトごとに状態つきで表示します（自分にだけ見えます）')
      .addStringOption((o) => o.setName('project').setDescription('このプロジェクトだけを、全部表示します').addChoices(...projects)),
    new SlashCommandBuilder()
      .setName('upload')
      .setDescription('スマホなどから PC へ大きいファイル（動画など・2GB まで）を送るリンクを出します（1 時間有効）'),
  ].map((c) => c.toJSON());
}
