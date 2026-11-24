// スレッドID → { agent, project, sessionId } を JSON ファイルに保存する。
import fs from 'node:fs/promises';
import path from 'node:path';

export class SessionStore {
  /**
   * @param {string} file 保存先（例: data/sessions.json）
   * @param {{ warn?: (msg: string) => void }} [log]
   */
  constructor(file, log = console) {
    this.file = file;
    this.log = log;
    this.data = {};
    this.queue = Promise.resolve();
  }

  async load() {
    let raw;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        this.data = {};
        return;
      }
      throw err;
    }
    try {
      this.data = JSON.parse(raw);
    } catch {
      const broken = `${this.file}.broken-${Date.now()}`;
      await fs.rename(this.file, broken);
      this.log.warn?.(`sessions.json が壊れていたため退避しました: ${broken}`);
      this.data = {};
    }
  }

  get(threadId) {
    return this.data[threadId] ?? null;
  }

  /** 既存の内容に上書きマージして保存する。書き込みは順番に行う */
  set(threadId, patch) {
    this.data[threadId] = { ...this.data[threadId], ...patch, updatedAt: new Date().toISOString() };
    const snapshot = JSON.stringify(this.data, null, 2);
    this.queue = this.queue
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, this.file);
      })
      .catch((err) => this.log.warn?.(`セッションの保存に失敗しました: ${err.message}`));
    return this.queue;
  }
}
