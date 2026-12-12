import test from 'node:test';
import assert from 'node:assert/strict';
import { signUrl, verifyUrl } from '../worker/sign.js';

const base = 'https://send.example.workers.dev';
const secret = 's3cret-s3cret-s3cret';

test('署名した URL は期限内なら通り、期限を過ぎたら expired', async () => {
  const href = await signUrl({ base, secret, method: 'GET', pathname: '/f/abc/movie.mp4', exp: 1000 });
  const url = new URL(href);
  assert.equal(await verifyUrl({ secret, method: 'GET', url, now: 999 }), 'ok');
  assert.equal(await verifyUrl({ secret, method: 'GET', url, now: 1000 }), 'ok');
  assert.equal(await verifyUrl({ secret, method: 'GET', url, now: 1001 }), 'expired');
});

test('HEAD は GET の署名で通る。ほかのメソッドは通らない', async () => {
  const url = new URL(await signUrl({ base, secret, method: 'GET', pathname: '/f/a/b.mp4', exp: 1000 }));
  assert.equal(await verifyUrl({ secret, method: 'HEAD', url, now: 1 }), 'ok');
  assert.equal(await verifyUrl({ secret, method: 'DELETE', url, now: 1 }), 'bad');
  assert.equal(await verifyUrl({ secret, method: 'PUT', url, now: 1 }), 'bad');
});

test('パス・期限・クエリ・鍵のどれを変えても通らない', async () => {
  const href = await signUrl({ base, secret, method: 'PUT', pathname: '/mpu/a/b.mp4', params: { action: 'part', partNumber: '1', uploadId: 'u1' }, exp: 1000 });
  const tamper = (fn) => {
    const u = new URL(href);
    fn(u);
    return verifyUrl({ secret, method: 'PUT', url: u, now: 1 });
  };
  assert.equal(await tamper(() => {}), 'ok');
  assert.equal(await tamper((u) => (u.pathname = '/mpu/a/other.mp4')), 'bad');
  assert.equal(await tamper((u) => u.searchParams.set('exp', '999999')), 'bad');
  assert.equal(await tamper((u) => u.searchParams.set('partNumber', '2')), 'bad');
  assert.equal(await tamper((u) => u.searchParams.set('extra', '1')), 'bad');
  assert.equal(await tamper((u) => u.searchParams.delete('sig')), 'bad');
  assert.equal(await verifyUrl({ secret: 'other-secret', method: 'PUT', url: new URL(href), now: 1 }), 'bad');
  assert.equal(await verifyUrl({ secret: '', method: 'PUT', url: new URL(href), now: 1 }), 'bad');
});

test('日本語のファイル名でも通る', async () => {
  const url = new URL(await signUrl({ base, secret, method: 'GET', pathname: `/f/x/${encodeURIComponent('動画 1.mp4')}`, exp: 10 }));
  assert.equal(await verifyUrl({ secret, method: 'GET', url, now: 1 }), 'ok');
});
