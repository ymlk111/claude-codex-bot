// Discord から PC のコマンドを直接実行する（エージェントを介さない）。
import { spawn } from 'node:child_process';
import { buildChildEnv } from './env.js';

/** コマンド1回の上限。エージェントの実行より短くしておく */
export const EXEC_TIMEOUT_MS = 5 * 60_000;
/** 受け取る出力の上限（これを超えた分は捨てる） */
const OUTPUT_MAX = 60_000;

/** Windows では子が開いたシェルも残るので、プロセスツリーごと終了させる */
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
 * PowerShell でコマンドを1回実行して、出力をまとめて返す。
 * 例外は投げず、失敗も結果として返す。
 *
 * @param {string} command
 * @param {{ cwd?: string, timeoutMs?: number, baseEnv?: Record<string, string | undefined>, shell?: string }} [options]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean, spawnError: string | null, durationMs: number }>}
 */
export function runCommand(command, { cwd, timeoutMs = EXEC_TIMEOUT_MS, baseEnv = process.env, shell } = {}) {
  const startedAt = Date.now();
  const exe = shell ?? (process.platform === 'win32' ? 'powershell.exe' : 'bash');
  // PowerShell の既定は cp932 で、そのまま読むと日本語が化ける。UTF-8 で出させる
  const utf8Prelude = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ';
  const args =
    process.platform === 'win32' && !shell
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', utf8Prelude + command]
      : ['-lc', command];

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError = null;
    let child = null;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, spawnError, durationMs: Date.now() - startedAt });
    };

    // 出力は先頭から上限まで。後ろを捨てるのは、エラーが先に出ることが多いため
    const append = (key) => (chunk) => {
      const text = String(chunk);
      if (key === 'out') stdout = (stdout + text).slice(0, OUTPUT_MAX);
      else stderr = (stderr + text).slice(0, OUTPUT_MAX);
    };

    try {
      child = spawn(exe, args, {
        cwd,
        env: buildChildEnv(baseEnv), // Bot のトークンなどは渡さない
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      spawnError = err.message;
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', append('out'));
    child.stderr.on('data', append('err'));
    child.on('error', (err) => {
      spawnError = err.message;
      if (!child.pid) finish(null);
    });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

/**
 * 実行結果を Discord に出す文字列にする。
 * @param {{ timeoutMs?: number, label?: string }} [options] label は実行した場所の表示
 */
export function formatResult(command, result, { timeoutMs = EXEC_TIMEOUT_MS, label = '' } = {}) {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const head = [`\`$ ${command.replace(/`/g, "'").slice(0, 300)}\`${label ? ` · \`${label}\`` : ''}`];

  if (result.spawnError) {
    head.push(`❌ 起動できませんでした: ${result.spawnError}`);
  } else if (result.timedOut) {
    head.push(`⏱ ${Math.round(timeoutMs / 60_000)}分を超えたので中断しました（${seconds}秒）`);
  } else {
    head.push(`${result.code === 0 ? '✅' : '❌'} 終了コード ${result.code ?? '-'}（${seconds}秒）`);
  }

  const body = [];
  const out = result.stdout.trim();
  const err = result.stderr.trim();
  if (out) body.push('```\n' + out.replace(/```/g, "'''") + '\n```');
  if (err) body.push('**stderr**\n```\n' + err.replace(/```/g, "'''") + '\n```');
  if (!out && !err) body.push('（出力はありませんでした）');

  return `${head.join('\n')}\n${body.join('\n')}`;
}
