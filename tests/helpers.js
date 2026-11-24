import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** fixtures 内の JSONL を読み、パーサーに順に通して全イベントを返す */
export function parseFixture(parser, name) {
  const text = fs.readFileSync(path.join(fixturesDir, name), 'utf8');
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .flatMap((l) => parser.parse(JSON.parse(l)));
}
