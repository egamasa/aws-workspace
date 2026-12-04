import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPositionStore, createPositionSync } from '../web/positions.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

test('位置の保存・進捗・再開位置', () => {
  const s = createPositionStore(memoryStorage());
  assert.equal(s.progress('a'), 0);
  assert.equal(s.resumeAt('a'), 0);
  s.set('a', 600, 3600);
  assert.equal(s.progress('a'), 600 / 3600);
  assert.equal(s.resumeAt('a'), 597);
  assert.equal(s.isDone('a'), false);
});

test('残り 120 秒未満は聴了扱いで先頭から再生', () => {
  const s = createPositionStore(memoryStorage());
  s.set('a', 3500, 3600);
  assert.equal(s.isDone('a'), true);
  assert.equal(s.progress('a'), 1);
  assert.equal(s.resumeAt('a'), 0);
});

test('聴了の境界: 残り 119 秒は聴了、残り 120 秒は聴了ではない', () => {
  const s = createPositionStore(memoryStorage());
  s.set('done', 3481, 3600);
  s.set('notDone', 3480, 3600);
  assert.equal(s.isDone('done'), true);
  assert.equal(s.isDone('notDone'), false);
  assert.equal(s.resumeAt('notDone'), 3477);
});

test('位置情報が無い番組は聴了ではない', () => {
  const s = createPositionStore(memoryStorage());
  assert.equal(s.isDone('none'), false);
});

test('不正な値は保存しない', () => {
  const s = createPositionStore(memoryStorage());
  s.set('a', NaN, 100);
  s.set('b', 10, 0);
  s.set('c', 10, Infinity);
  assert.equal(s.get('a'), null);
  assert.equal(s.get('b'), null);
  assert.equal(s.get('c'), null);
});

test('prune: 一覧に無く保持期間を過ぎたものだけ消す', () => {
  const storage = memoryStorage();
  const s = createPositionStore(storage);
  s.set('old', 1, 100);
  s.set('recent', 1, 100);
  s.set('kept', 1, 100);
  storage.setItem('other', 'x');
  const old = JSON.parse(storage.getItem('lwp:pos:old'));
  storage.setItem('lwp:pos:old', JSON.stringify({ ...old, at: 0 }));
  s.prune(['kept']);
  assert.equal(s.get('old'), null);
  assert.ok(s.get('recent'));
  assert.ok(s.get('kept'));
  assert.equal(storage.getItem('other'), 'x');
});

test('merge: 同じキーは at が新しい方を採用し、変わったキーを返す', () => {
  const storage = memoryStorage();
  const s = createPositionStore(storage);
  storage.setItem('lwp:pos:older', JSON.stringify({ t: 10, d: 100, at: 1000 }));
  storage.setItem('lwp:pos:newer', JSON.stringify({ t: 50, d: 100, at: 3000 }));
  storage.setItem('lwp:pos:same', JSON.stringify({ t: 5, d: 100, at: 2000 }));
  const changed = s.merge({
    older: { t: 3500, d: 3600, at: 2000 },
    newer: { t: 20, d: 100, at: 2000 },
    same: { t: 99, d: 100, at: 2000 },
    added: { t: 1, d: 100, at: 1 },
    bad: { t: 200, d: 100, at: 1 },
    broken: null,
  });
  assert.deepEqual(changed.sort(), ['added', 'older']);
  assert.deepEqual(s.get('older'), { t: 3500, d: 3600, at: 2000 });
  // 他の端末で聴了にした番組は聴了になる
  assert.equal(s.isDone('older'), true);
  assert.deepEqual(s.get('newer'), { t: 50, d: 100, at: 3000 });
  assert.deepEqual(s.get('same'), { t: 5, d: 100, at: 2000 });
  assert.deepEqual(s.get('added'), { t: 1, d: 100, at: 1 });
  assert.equal(s.get('bad'), null);
  assert.equal(s.get('broken'), null);
  assert.deepEqual(s.merge(undefined), []);
});

function syncWith(send) {
  const storage = memoryStorage();
  const store = createPositionStore(storage);
  const sent = [];
  const sync = createPositionSync({
    store,
    storage,
    send: async (p, opts) => {
      sent.push({ ...p, ...opts });
      return send(p, opts);
    },
  });
  return { storage, store, sync, sent };
}

test('sync: 未送信のキーを送り、送れたら一覧から外す', async () => {
  const { store, sync, sent } = syncWith(async () => {});
  store.set('a', 10, 100);
  sync.queue('a');
  sync.queue('a');
  assert.deepEqual(sync.pending(), ['a']);
  assert.equal(await sync.flush({ keepalive: true }), 1);
  assert.deepEqual(sent, [{ key: 'a', t: 10, d: 100, at: store.get('a').at, keepalive: true }]);
  assert.deepEqual(sync.pending(), []);
  assert.equal(await sync.flush(), 0);
  assert.equal(sent.length, 1);
});

test('sync: 送信に失敗したら残して、次の flush で送り直す', async () => {
  let fail = true;
  const { store, sync, sent, storage } = syncWith(async () => {
    if (fail) throw new Error('offline');
  });
  store.set('a', 10, 100);
  sync.queue('a');
  const warn = console.warn;
  console.warn = () => {};
  assert.equal(await sync.flush(), 0);
  console.warn = warn;
  assert.deepEqual(sync.pending(), ['a']);
  // 未送信の一覧は localStorage に残る（ページを開き直しても送り直せる）
  const reopened = createPositionSync({ store, storage, send: async () => {} });
  assert.deepEqual(reopened.pending(), ['a']);
  fail = false;
  assert.equal(await sync.flush(), 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sync.pending(), []);
});

test('sync: 送信中に位置が更新されたら、新しい値を送るために残す', async () => {
  let release;
  const { store, sync, sent } = syncWith(() => new Promise((r) => (release = r)));
  store.set('a', 10, 100);
  sync.queue('a');
  const first = sync.flush();
  // 送信中の同じキーは重ねて送らない
  await sync.flush();
  assert.equal(sent.length, 1);
  const before = store.get('a').at;
  while (Date.now() === before) await new Promise((r) => setTimeout(r, 1));
  store.set('a', 20, 100);
  sync.queue('a');
  release();
  await first;
  assert.deepEqual(sync.pending(), ['a']);
  const second = sync.flush();
  release();
  await second;
  assert.equal(sent[1].t, 20);
  assert.deepEqual(sync.pending(), []);
});

test('sync: ローカルから消えたキーは送らずに外す。t は 0〜d に収めて送る', async () => {
  const { storage, store, sync, sent } = syncWith(async () => {});
  sync.queue('gone');
  storage.setItem('lwp:pos:over', JSON.stringify({ t: 100.2, d: 100, at: 1 }));
  sync.queue('over');
  await sync.flush();
  assert.deepEqual(
    sent.map((p) => [p.key, p.t]),
    [['over', 100]],
  );
  assert.deepEqual(sync.pending(), []);
  assert.ok(store.get('over'));
});
