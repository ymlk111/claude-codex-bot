// エージェントの CLI を子プロセスとして動かし、JSON 行を正規化イベントにして返す。
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { buildChildEnv } from './env.js';

const STDERR_TAIL_MAX = 3000;

/** Windows では子が起動したシェルやビルドも残るので、プロセスツリーごと終了させる */
function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
  } else {
    child.kill('SIGTERM');
  }
}

/**
 * @param {object} p
 * @param {{ buildCommand: Function, createParser: Function }} p.agent
 * @param {string} p.prompt
 * @param {string} p.cwd
 * @param {string | null} p.resumeId
 * @param {object} p.settings エージェントごとの設定（実行ファイルのパスなど）
 * @param {number} [p.timeoutMs]
 * @param {(event: object) => void} [p.onEvent]
 * @returns {{ done: Promise<RunResult>, cancel: (reason?: 'stopped' | 'timeout') => boolean }}
 *
 * @typedef {object} RunResult
 * @property {'success' | 'error' | 'stopped' | 'timeout'} status
 * @property {string} text 最終回答（無ければ最後の途中発言）
 * @property {string | null} sessionId
 * @property {number | null} exitCode
 * @property {string} stderrTail
 * @property {string | null} spawnError
 * @property {number} durationMs
 */
export function runAgent({ agent, prompt, cwd, resumeId = null, settings, timeoutMs, onEvent = () => {} }) {
  const startedAt = Date.now();
  const spec = agent.buildCommand({ prompt, resumeId, cwd, settings });
  const parser = agent.createParser({ cwd });

  let child = null;
  let finished = false;
  let cancelReason = null;
  let timer = null;
  let sessionId = resumeId;
  let final = null;
  let lastMessage = '';
  let stderrTail = '';
  let spawnError = null;

  const appendTail = (s) => {
    stderrTail = (stderrTail + s).slice(-STDERR_TAIL_MAX);
  };

  const emit = (ev) => {
    if (ev.type === 'session' && ev.id) sessionId = ev.id;
    if (ev.type === 'message') lastMessage = ev.text;
    if (ev.type === 'final') final = ev;
    try {
      onEvent(ev);
    } catch (err) {
      console.error('onEvent でエラー:', err);
    }
  };

  const cancel = (reason = 'stopped') => {
    if (finished || cancelReason || !child) return false;
    cancelReason = reason;
    killTree(child);
    return true;
  };

  const done = new Promise((resolve) => {
    const finish = (exitCode) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const text = (final?.text || lastMessage || '').trim();
      let status;
      if (cancelReason) status = cancelReason;
      else if (spawnError || !final || final.isError || exitCode !== 0) status = 'error';
      else status = 'success';
      resolve({ status, text, sessionId, exitCode, stderrTail, spawnError, durationMs: Date.now() - startedAt });
    };

    try {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: buildChildEnv(process.env, spec.envOptions),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      spawnError = err.message;
      finish(null);
      return;
    }

    child.on('error', (err) => {
      spawnError = err.message;
      // 起動自体に失敗した場合は close が来ないことがある
      if (!child.pid) finish(null);
    });
    child.on('close', (code) => finish(code));

    readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        appendTail(`${trimmed}\n`);
        return;
      }
      for (const ev of parser.parse(obj)) emit(ev);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', appendTail);

    child.stdin.on('error', () => {}); // 子が先に終了したときの EPIPE を無視
    child.stdin.end(spec.stdin ?? '', 'utf8');

    if (timeoutMs) timer = setTimeout(() => cancel('timeout'), timeoutMs);
  });

  return { done, cancel };
}
