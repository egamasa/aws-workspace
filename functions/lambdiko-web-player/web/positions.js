// 再生位置の保存
// キーごとに { t: 再生位置秒, d: 長さ秒, at: 更新時刻 } を localStorage に保存する。
// localStorage はサーバー（GET/PUT /positions）のキャッシュとして使い、読み取りは同期で行う

const PREFIX = 'lwp:pos:';
// サーバーへ未送信の番組キーの一覧
const PENDING_KEY = 'lwp:pending';
// 残りがこの秒数未満なら「聴き終えた」とみなす
const DONE_MARGIN = 120;
// 一覧から消えたキーの位置情報を残す期間
const RETENTION_MS = 60 * 24 * 60 * 60 * 1000;

const isValid = (p) =>
  !!p &&
  Number.isFinite(p.t) &&
  Number.isFinite(p.d) &&
  Number.isFinite(p.at) &&
  p.d > 0 &&
  p.t >= 0 &&
  p.t <= p.d;

export function createPositionStore(storage = localStorage) {
  function get(key) {
    try {
      return JSON.parse(storage.getItem(PREFIX + key) || 'null');
    } catch {
      return null;
    }
  }

  function set(key, t, d) {
    if (!Number.isFinite(t) || !Number.isFinite(d) || d <= 0) return;
    storage.setItem(PREFIX + key, JSON.stringify({ t, d, at: Date.now() }));
  }

  // サーバーから取得した位置を取り込む。同じキーは at が新しい方を採用する。
  // 取り込んだ（ローカルの値が変わった）キーを返す
  function merge(remote) {
    const changed = [];
    for (const [key, p] of Object.entries(remote ?? {})) {
      if (!isValid(p)) continue;
      const local = get(key);
      if (local && !(p.at > local.at)) continue;
      storage.setItem(PREFIX + key, JSON.stringify({ t: p.t, d: p.d, at: p.at }));
      changed.push(key);
    }
    return changed;
  }

  function isDone(p) {
    return !!p && p.d - p.t < DONE_MARGIN;
  }

  // 0〜1 の進捗
  function progress(key) {
    const p = get(key);
    if (!p) return 0;
    return isDone(p) ? 1 : Math.min(p.t / p.d, 1);
  }

  // 続きから再生する位置（聴き終えていれば先頭から）
  function resumeAt(key) {
    const p = get(key);
    return !p || isDone(p) ? 0 : Math.max(p.t - 3, 0);
  }

  // S3 から消えたファイルの位置情報を古いものから掃除する
  function prune(existingKeys, now = Date.now()) {
    const keep = new Set(existingKeys);
    for (let i = storage.length - 1; i >= 0; i--) {
      const k = storage.key(i);
      if (!k?.startsWith(PREFIX) || keep.has(k.slice(PREFIX.length))) continue;
      const p = get(k.slice(PREFIX.length));
      if (!p || now - p.at > RETENTION_MS) storage.removeItem(k);
    }
  }

  return { get, set, merge, isDone: (key) => isDone(get(key)), progress, resumeAt, prune };
}

// サーバーへの送信。未送信のキーを localStorage に記録し、flush() で送る。
// 送信に失敗したキーは残し、次の flush() で送り直す。
// send({ key, t, d, at }, { keepalive }) は、サーバーが受け付けたら（applied が false でも）解決する
export function createPositionSync({ store, send, storage = localStorage }) {
  // 送信中のキー。同じキーを重ねて送らない（keepalive の送信は除く。ページを閉じる直前に確実に送るため）
  const inflight = new Set();

  function pending() {
    try {
      const keys = JSON.parse(storage.getItem(PENDING_KEY) || '[]');
      return Array.isArray(keys) ? keys : [];
    } catch {
      return [];
    }
  }

  function save(keys) {
    if (keys.length) storage.setItem(PENDING_KEY, JSON.stringify(keys));
    else storage.removeItem(PENDING_KEY);
  }

  function queue(key) {
    const keys = pending();
    if (!keys.includes(key)) save([...keys, key]);
  }

  // 送信が終わったキーを未送信の一覧から外す。
  // 送信中にローカルの位置が更新されていたら（at が変わっていたら）、新しい値を送るために残す
  function done(key, at) {
    if (store.get(key)?.at !== at) return;
    save(pending().filter((k) => k !== key));
  }

  // 未送信のものをすべて送る。送れたキーの数を返す
  async function flush({ keepalive = false } = {}) {
    let sent = 0;
    await Promise.all(
      pending().map(async (key) => {
        if (inflight.has(key) && !keepalive) return;
        const p = store.get(key);
        if (!p) {
          // 掃除などでローカルから消えたものは送らない
          save(pending().filter((k) => k !== key));
          return;
        }
        inflight.add(key);
        try {
          // currentTime が duration をわずかに超えることがあるため、範囲に収めて送る
          const t = Math.min(Math.max(p.t, 0), p.d);
          await send({ key, t, d: p.d, at: p.at }, { keepalive });
          done(key, p.at);
          sent++;
        } catch (err) {
          console.warn(err);
        } finally {
          inflight.delete(key);
        }
      }),
    );
    return sent;
  }

  return { queue, flush, pending };
}
