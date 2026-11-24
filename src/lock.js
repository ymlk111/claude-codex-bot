// 二重起動防止。ローカルのポートを掴んでおき、使用中なら別の Bot が動いていると判断する。
// プロセスが落ちれば OS がポートを解放するので、ロックファイルのような消し忘れが起きない。
import net from 'node:net';

/** @returns {Promise<net.Server | null>} 取得できればサーバー、既に使われていれば null */
export function acquireLock(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err) => (err.code === 'EADDRINUSE' ? resolve(null) : reject(err)));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
