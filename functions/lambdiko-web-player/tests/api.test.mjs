import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.BUCKET_NAME = 'example-bucket';
process.env.URL_EXPIRES_IN = '3600';
process.env.TABLE_NAME = 'example-positions';
process.env.AWS_REGION = 'ap-northeast-1';
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
process.env.AWS_SECRET_ACCESS_KEY = 'secret';

const { parseKey, toEpisodes, isAudioKey } = await import('../api/lib/episodes.mjs');
const { handler, setS3Client, setDynamoClient } = await import('../api/app.mjs');
// api/ の node_modules から読み込む
const requireApi = createRequire(new URL('../api/package.json', import.meta.url));
const { S3Client } = requireApi('@aws-sdk/client-s3');
const { ConditionalCheckFailedException } = requireApi('@aws-sdk/client-dynamodb');
const { QueryCommand, PutCommand } = requireApi('@aws-sdk/lib-dynamodb');

test('parseKey: Lambdiko 形式（タイトルに _ を含む、29 時間制）', () => {
  assert.deepEqual(parseKey('安部_礼司_FMT_202611082530.m4a'), {
    title: '安部_礼司',
    station: 'FMT',
    date: '2026-11-08',
    time: '25:30',
    airtime: '202611082530',
  });
});

test('parseKey: 形式外のキーはファイル名をタイトルにする', () => {
  assert.equal(parseKey('misc/hello.m4a').title, 'hello');
  assert.equal(parseKey('misc/hello.m4a').airtime, '');
});

test('isAudioKey', () => {
  assert.ok(isAudioKey('a.m4a'));
  assert.ok(isAudioKey('a.MP3'));
  assert.ok(!isAudioKey('a.txt'));
  assert.ok(!isAudioKey('dir/'));
});

test('toEpisodes: 音声以外を除外し、放送日時の新しい順に並べる', () => {
  const eps = toEpisodes([
    { Key: 'A_TBS_202611010900.m4a', Size: 1 },
    { Key: 'note.txt', Size: 1 },
    { Key: 'B_QRR_202611022500.m4a', Size: 2 },
    { Key: 'C_NHK_202611021000.m4a', Size: 3 },
  ]);
  assert.deepEqual(
    eps.map((e) => e.key),
    ['B_QRR_202611022500.m4a', 'C_NHK_202611021000.m4a', 'A_TBS_202611010900.m4a'],
  );
});

function fakeS3(pages) {
  const client = new S3Client({ region: 'ap-northeast-1' });
  const calls = [];
  client.send = async (cmd) => {
    calls.push(cmd.input);
    return pages[calls.length - 1];
  };
  return { client, calls };
}

test('GET /episodes: ページングして全件返す', async () => {
  const { client, calls } = fakeS3([
    {
      Contents: [{ Key: 'A_TBS_202611010900.m4a', Size: 1 }],
      IsTruncated: true,
      NextContinuationToken: 't1',
    },
    { Contents: [{ Key: 'B_TBS_202611020900.m4a', Size: 1 }], IsTruncated: false },
  ]);
  setS3Client(client);
  const res = await handler({ routeKey: 'GET /episodes' });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).episodes.length, 2);
  assert.equal(calls[1].ContinuationToken, 't1');
  assert.equal(calls[0].Bucket, 'example-bucket');
});

test('GET /episodes/url: 署名付き URL に Content-Type 上書きと有効期限が付く', async () => {
  setS3Client(new S3Client({ region: 'ap-northeast-1' }));
  const key = 'あ、安部礼司_FMT_202611081700.m4a';
  const res = await handler({ routeKey: 'GET /episodes/url', queryStringParameters: { key } });
  assert.equal(res.statusCode, 200);
  const url = new URL(JSON.parse(res.body).url);
  assert.equal(url.host, 'example-bucket.s3.ap-northeast-1.amazonaws.com');
  assert.equal(decodeURIComponent(url.pathname.slice(1)), key);
  assert.equal(url.searchParams.get('response-content-type'), 'audio/mp4');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '3600');
});

test('GET /episodes/url: 不正なキーは 400', async () => {
  for (const q of [undefined, {}, { key: 'secret.txt' }, { key: 'x'.repeat(1100) + '.m4a' }]) {
    const res = await handler({ routeKey: 'GET /episodes/url', queryStringParameters: q });
    assert.equal(res.statusCode, 400);
  }
});

test('未定義のルートは 404、例外は 500', async () => {
  assert.equal((await handler({ routeKey: 'POST /x' })).statusCode, 404);
  setS3Client({
    send: async () => {
      throw new Error('boom');
    },
  });
  const orig = console.error;
  console.error = () => {};
  assert.equal((await handler({ routeKey: 'GET /episodes' })).statusCode, 500);
  console.error = orig;
});

// ------------------------------------------------------------
// 再生位置
// ------------------------------------------------------------
const SUB = 'user-sub-1';
const KEY = 'A_TBS_202611010900.m4a';

function authed(event, sub = SUB) {
  return { ...event, requestContext: { authorizer: { jwt: { claims: sub ? { sub } : {} } } } };
}

function fakeDynamo(respond) {
  const calls = [];
  setDynamoClient({
    send: async (cmd) => {
      calls.push(cmd);
      return respond(cmd, calls.length - 1);
    },
  });
  return calls;
}

const putEvent = (body, sub) =>
  authed(
    { routeKey: 'PUT /positions', body: typeof body === 'string' ? body : JSON.stringify(body) },
    sub,
  );

test('GET /positions: ページングして全件返す', async () => {
  const pages = [
    {
      Items: [{ userId: SUB, episodeKey: 'a.m4a', t: 10, d: 100, updatedAt: 1, expiresAt: 2 }],
      LastEvaluatedKey: { userId: SUB, episodeKey: 'a.m4a' },
    },
    { Items: [{ userId: SUB, episodeKey: 'b.m4a', t: 20, d: 200, updatedAt: 3, expiresAt: 4 }] },
  ];
  const calls = fakeDynamo((_, i) => pages[i]);
  const res = await handler(authed({ routeKey: 'GET /positions' }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body).positions, {
    'a.m4a': { t: 10, d: 100, at: 1 },
    'b.m4a': { t: 20, d: 200, at: 3 },
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0] instanceof QueryCommand);
  assert.equal(calls[0].input.TableName, 'example-positions');
  assert.equal(calls[0].input.ExpressionAttributeValues[':u'], SUB);
  assert.equal(calls[0].input.ConsistentRead, undefined);
  assert.deepEqual(calls[1].input.ExclusiveStartKey, { userId: SUB, episodeKey: 'a.m4a' });
});

test('PUT /positions: sub をユーザー ID にして、条件付きで書き込む', async () => {
  const calls = fakeDynamo(() => ({}));
  const at = Date.now();
  // リクエストの userId は無視する
  const res = await handler(putEvent({ key: KEY, t: 120.5, d: 1800, at, userId: 'someone-else' }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { applied: true });
  assert.ok(calls[0] instanceof PutCommand);
  const input = calls[0].input;
  assert.deepEqual(input.Item, {
    userId: SUB,
    episodeKey: KEY,
    t: 120.5,
    d: 1800,
    updatedAt: at,
    expiresAt: Math.floor(at / 1000) + 5184000, // 60 日
  });
  assert.equal(input.ConditionExpression, 'attribute_not_exists(updatedAt) OR updatedAt < :at');
  assert.equal(input.ExpressionAttributeValues[':at'], at);
});

test('PUT /positions: base64 の本文も受け付ける', async () => {
  fakeDynamo(() => ({}));
  const body = Buffer.from(JSON.stringify({ key: KEY, t: 0, d: 10, at: Date.now() })).toString(
    'base64',
  );
  const res = await handler(authed({ routeKey: 'PUT /positions', body, isBase64Encoded: true }));
  assert.equal(res.statusCode, 200);
});

test('PUT /positions: 新しい位置が保存済みなら applied: false', async () => {
  fakeDynamo(() => {
    throw new ConditionalCheckFailedException({
      message: 'The conditional request failed',
      $metadata: {},
    });
  });
  const res = await handler(putEvent({ key: KEY, t: 1, d: 10, at: Date.now() }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { applied: false });
});

test('PUT /positions: 不正な入力は 400 で、書き込まない', async () => {
  const calls = fakeDynamo(() => ({}));
  const now = Date.now();
  const ok = { key: KEY, t: 1, d: 10, at: now };
  const cases = [
    [undefined, 'invalid body'],
    ['not json', 'invalid body'],
    ['null', 'invalid body'],
    [JSON.stringify({ ...ok, pad: 'x'.repeat(5000) }), 'invalid body'],
    [{ ...ok, key: undefined }, 'invalid key'],
    [{ ...ok, key: 123 }, 'invalid key'],
    [{ ...ok, key: 'secret.txt' }, 'invalid key'],
    [{ ...ok, key: 'x'.repeat(1100) + '.m4a' }, 'invalid key'],
    [{ ...ok, t: 11 }, 'invalid position'],
    [{ ...ok, t: -1 }, 'invalid position'],
    [{ ...ok, d: 0, t: 0 }, 'invalid position'],
    [{ ...ok, t: '1' }, 'invalid position'],
    [{ ...ok, t: null }, 'invalid position'],
    [{ ...ok, at: now + 6 * 60 * 1000 }, 'invalid at'],
    [{ ...ok, at: 0 }, 'invalid at'],
    [{ ...ok, at: 'now' }, 'invalid at'],
  ];
  for (const [body, message] of cases) {
    const event = authed({
      routeKey: 'PUT /positions',
      body: typeof body === 'object' ? JSON.stringify(body) : body,
    });
    const res = await handler(event);
    assert.equal(res.statusCode, 400, JSON.stringify(body)?.slice(0, 80));
    assert.equal(JSON.parse(res.body).message, message);
  }
  assert.equal(calls.length, 0);
  // 時計のずれ（5 分以内）は受け付ける
  assert.equal((await handler(putEvent({ ...ok, at: now + 4 * 60 * 1000 }))).statusCode, 200);
});

test('positions: sub が無ければ 401 で、DynamoDB に触れない', async () => {
  const calls = fakeDynamo(() => ({}));
  assert.equal((await handler(authed({ routeKey: 'GET /positions' }, null))).statusCode, 401);
  assert.equal((await handler({ routeKey: 'GET /positions' })).statusCode, 401);
  const body = { key: KEY, t: 1, d: 10, at: Date.now() };
  assert.equal((await handler(putEvent(body, null))).statusCode, 401);
  assert.equal(calls.length, 0);
});
