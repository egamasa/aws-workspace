// Lambdiko Web Player API
// 認証は HTTP API の JWT オーソライザー（Cognito）で済んでいる前提
//   GET /episodes            録音ファイル一覧
//   GET /episodes/url?key=   再生用の署名付き URL
//   GET /positions           再生位置の一覧（ログイン中のユーザーの分）
//   PUT /positions           再生位置の保存

import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { CONTENT_TYPES, extensionOf, isAudioKey, toEpisodes } from './lib/episodes.mjs';

const BUCKET = process.env.BUCKET_NAME;
const EXPIRES_IN = Number(process.env.URL_EXPIRES_IN || 10800);
const TABLE = process.env.TABLE_NAME;
const MAX_KEY_BYTES = 1024;
const MAX_BODY_BYTES = 4096;
// 端末の時計のずれとして許す範囲。これより未来の更新時刻は受け付けない
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
// 再生位置を残す期間（TTL）
const POSITION_TTL_SEC = 60 * 24 * 60 * 60;

let s3 = new S3Client({});
let ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// テスト用
export function setS3Client(client) {
  s3 = client;
}

// テスト用
export function setDynamoClient(client) {
  ddb = client;
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

async function listAllObjects() {
  const objects = [];
  let token;
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: BUCKET, ContinuationToken: token }),
    );
    objects.push(...(res.Contents ?? []));
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return objects;
}

async function listEpisodes() {
  return json(200, { episodes: toEpisodes(await listAllObjects()) });
}

async function episodeUrl(event) {
  const key = event.queryStringParameters?.key;
  if (!key || Buffer.byteLength(key) > MAX_KEY_BYTES || !isAudioKey(key)) {
    return json(400, { message: 'invalid key' });
  }
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: key,
    // Lambdiko は Content-Type を付けずに保存しているため、応答時に上書きする（iOS Safari 対策）
    ResponseContentType: CONTENT_TYPES[extensionOf(key)],
  });
  const url = await getSignedUrl(s3, command, { expiresIn: EXPIRES_IN });
  const expiresAt = new Date(Date.now() + EXPIRES_IN * 1000).toISOString();
  return json(200, { url, expiresAt });
}

const isValidKey = (key) =>
  typeof key === 'string' && !!key && Buffer.byteLength(key) <= MAX_KEY_BYTES && isAudioKey(key);

// ユーザー ID は JWT の sub から取る（リクエストの値は信用しない）
const userIdOf = (event) => event.requestContext?.authorizer?.jwt?.claims?.sub;

async function listPositions(event) {
  const userId = userIdOf(event);
  if (!userId) return json(401, { message: 'unauthorized' });
  const positions = {};
  let startKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'userId = :u',
        ExpressionAttributeValues: { ':u': userId },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of res.Items ?? []) {
      positions[item.episodeKey] = { t: item.t, d: item.d, at: item.updatedAt };
    }
    startKey = res.LastEvaluatedKey;
  } while (startKey);
  return json(200, { positions });
}

function parseBody(event) {
  if (!event.body) return null;
  const text = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function putPosition(event) {
  const userId = userIdOf(event);
  if (!userId) return json(401, { message: 'unauthorized' });
  const body = parseBody(event);
  if (!body || typeof body !== 'object') return json(400, { message: 'invalid body' });
  const { key, t, d, at } = body;
  if (!isValidKey(key)) return json(400, { message: 'invalid key' });
  if (!Number.isFinite(t) || !Number.isFinite(d) || d <= 0 || t < 0 || t > d) {
    return json(400, { message: 'invalid position' });
  }
  if (!Number.isFinite(at) || at <= 0 || at > Date.now() + MAX_CLOCK_SKEW_MS) {
    return json(400, { message: 'invalid at' });
  }
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          userId,
          episodeKey: key,
          t,
          d,
          updatedAt: at,
          expiresAt: Math.floor(at / 1000) + POSITION_TTL_SEC,
        },
        // 他の端末がより新しい位置を保存していたら上書きしない
        ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt < :at',
        ExpressionAttributeValues: { ':at': at },
      }),
    );
  } catch (err) {
    if (err?.name === 'ConditionalCheckFailedException') return json(200, { applied: false });
    throw err;
  }
  return json(200, { applied: true });
}

export async function handler(event) {
  try {
    switch (event.routeKey) {
      case 'GET /episodes':
        return await listEpisodes();
      case 'GET /episodes/url':
        return await episodeUrl(event);
      case 'GET /positions':
        return await listPositions(event);
      case 'PUT /positions':
        return await putPosition(event);
      default:
        return json(404, { message: 'not found' });
    }
  } catch (err) {
    console.error(err);
    return json(500, { message: 'internal error' });
  }
}
