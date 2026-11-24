// runner のテストで使う偽エージェント。引数の mode に応じて JSON 行を出力する。
import { spawn } from 'node:child_process';

const mode = process.argv[2];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  switch (mode) {
    case 'echo':
      out({ t: 'session', id: 'sess-1' });
      process.stdout.write('JSON ではない行\n');
      out({ t: 'activity', text: '▶ step' });
      out({ t: 'final', text: `受信: ${input}` });
      break;
    case 'fail':
      out({ t: 'session', id: 'sess-f' });
      process.stderr.write('boom: 認証エラー\n');
      process.exit(1);
      break;
    case 'silent':
      break;
    case 'env':
      out({ t: 'final', text: JSON.stringify({ discord: process.env.DISCORD_TOKEN ?? null, extra: process.env.FAKE_EXTRA ?? null }) });
      break;
    case 'hang':
      out({ t: 'session', id: 'sess-h' });
      setInterval(() => {}, 1000);
      break;
    case 'child-hang':
      // 標準出力を引き継いだ孫プロセスを残す。ツリーごと止めないと close が来ない。
      spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });
      out({ t: 'session', id: 'sess-c' });
      setInterval(() => {}, 1000);
      break;
    default:
      process.stderr.write(`unknown mode ${mode}\n`);
      process.exit(9);
  }
});
