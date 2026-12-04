# Lambdiko Web Player

[Lambdiko](../lambdiko/) で S3 に保存した録音ファイルを、ブラウザから再生する個人用 Web プレイヤー

## 構成

```text
ブラウザ
  ├─ ① ログイン（認可コード + PKCE、MFA 必須）→ Cognito マネージドログイン
  ├─ ② 画面の取得 → CloudFront →(OAC)→ S3（静的ファイル、非公開）
  ├─ ③ 一覧・再生 URL・再生位置の取得と保存（Bearer トークン）
  │     → API Gateway HTTP API（JWT オーソライザー）→ Lambda（Node.js 24 / arm64）
  │         GET /episodes          録音ファイル一覧
  │         GET /episodes/url?key= 署名付き URL を発行
  │         GET /positions         再生位置の一覧 ─┐
  │         PUT /positions         再生位置の保存 ─┴→ DynamoDB（再生位置）
  └─ ④ 再生 <audio src="署名付き URL"> → S3 録音バケット
```

- Lambda のロールは、録音バケットへの `s3:ListBucket` と `s3:GetObject`、再生位置のテーブルへの `dynamodb:Query` と `dynamodb:PutItem` のみ。
  署名付き URL も S3 の同じ権限に制限され、URL ごとに 1 ファイルしか読めない。
- 再生位置はユーザー（Cognito の `sub`）ごとに DynamoDB に保存する。
  ユーザー ID はトークンから取り、リクエストでは受け取らないため、他のユーザーの再生位置には触れられない。
  保存は更新時刻が新しいときだけ行い、古い更新で上書きしない。最後の更新から 60 日で TTL により消える。
- 署名付き URL の有効期限は既定 3 時間（`UrlExpiresIn`）。
  期限切れなどで読み込みに失敗すると、プレイヤーが URL を取り直して同じ位置から再開する。
- Lambdiko は Content-Type を付けずに保存しているため、署名付き URL に `response-content-type=audio/mp4` を付けて iOS Safari でも再生できるようにしている。
- CloudFront で CSP・HSTS などのセキュリティヘッダーを付ける。
- フロントエンドはビルド不要の HTML / CSS / JavaScript（ES Modules）で、外部ライブラリは使っていない。

### 機能

- 録音一覧（放送日時の新しい順・古い順を切り替え、設定を保存）、タイトル・局での絞り込み、聴き終えたものの非表示
- 再生位置の保存と続きからの再生。再生位置と聴了の状態は複数の端末で共有する。
  - 端末の `localStorage` に保存し、サーバー（DynamoDB）へは再生中は 30 秒ごと、一時停止・番組の切り替え・再生終了・画面を離れたときに送る。
    送れなかった分は次の機会に送り直す。
  - 他の端末の再生位置は、起動時と一覧の再読み込み（↻）のときに取り込む（同じ番組は更新時刻が新しい方を使う）。リアルタイムには反映しない。
  - 通信できないときは端末の `localStorage` の値で動く。
  - 前回再生していた番組（起動時に読み込む番組）は共有せず、端末ごとに保存する
- 起動時に、前回再生していた番組を再生できる状態にする。
  前回の番組が聴了なら、一覧でそれより後の聴了でない番組（再生途中か未再生）にする。
  該当する番組がなければ何も読み込まない。
  聴了の番組を読み込むと再生位置が先頭に戻って聴了ではなくなるので、読み込まない
- 再生が終わると一覧の次の番組を自動で再生（連続再生。ON / OFF を切り替え、設定を保存）
- 連続再生と次・前のトラック操作では、聴了の番組を飛ばす。聴了の番組は一覧から選んだときだけ再生する
- 15 秒戻し・30 秒送り、再生速度（0.75〜2 倍、設定を保存）
- ロック画面・イヤホンからの操作（Media Session API）。次・前のトラック操作で一覧の隣の番組（聴了を除く）に移る。
  iOS は秒送りを登録すると次・前のボタンを出さないため、iOS のロック画面には次・前のボタンが出ない

一覧に出るのは録音バケットに残っているファイルのみ。

ファイル名が `{タイトル}_{局ID}_{YYYYMMDDHHMM}.m4a` の形式であれば、タイトル・局・放送日時に分けて表示する。

## 費用

個人 1 人の利用であれば、ほぼ無料枠に収まる。

| サービス             | 無料枠                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------- |
| Cognito (Essentials) | 10,000 MAU まで無料                                                                       |
| CloudFront           | 毎月 1TB・1,000 万リクエストまで無料                                                      |
| Lambda               | 毎月 100 万リクエストまで無料                                                             |
| API Gateway HTTP API | 12 か月間は毎月 100 万リクエストまで無料。以降は従量課金（月数千リクエストなら 1 円未満） |
| S3 データ転送        | AWS 全体で毎月 100GB まで無料（48kbps の AAC で 4,000 時間以上）                          |
| DynamoDB             | プロビジョニングモードの 25 RCU・25 WCU と 25GB まで無料（オンデマンドモードは対象外）    |

DynamoDB のテーブルは、無料枠に収めるためにプロビジョニングモードの最小容量（1 RCU・1 WCU）にしている。
Auto Scaling・ポイントインタイム復旧・バックアップは使わない（コンソールからも有効にしないこと）。
無料枠はアカウント内の全テーブルの合計なので、他にプロビジョニングモードのテーブルを作る場合は合計が 25 を超えないようにする。

## デプロイ

### 前提

- AWS CLI、AWS SAM CLI、Node.js（`sam build` で npm を使う）
- 録音バケットと同じリージョンにデプロイすること（CSP と署名付き URL のホスト名がリージョンに依存するため）

### 設定

`samconfig.toml`（`.gitignore` 対象）で、スタック名・プロファイル・パラメータを設定する。

| パラメータ            | 説明                                                               |
| --------------------- | ------------------------------------------------------------------ |
| `AudioBucketName`     | 録音ファイルの S3 バケット名（必須）                               |
| `CognitoDomainPrefix` | ログイン画面のドメインプレフィックス。リージョン内で一意な値にする |
| `UrlExpiresIn`        | 署名付き URL の有効期限（秒、既定 10800）                          |
| `LogRetentionInDays`  | Lambda ログの保持日数（既定 30）                                   |

### 実行

`scripts/deploy.sh` が `sam build` と `sam deploy` を実行し、続けてスタックの出力から `config.js` を生成して静的ファイルを S3 に配置し、CloudFront のキャッシュを削除する。

```bash
scripts/deploy.sh
AWS_PROFILE=admin scripts/deploy.sh   # プロファイルを指定する場合

# 静的ファイルだけを更新する場合
scripts/deploy.sh --skip-sam
```

プロファイル・リージョン・スタック名は環境変数 `AWS_PROFILE`（未指定なら AWS CLI の既定の認証情報）、`AWS_REGION`（既定 `ap-northeast-1`）、`STACK_NAME`（既定 `lambdiko-web-player`）で変更できる。

### ユーザー作成

セルフサインアップは無効にしているため、ログインユーザーは管理者が作成する。

```bash
scripts/create-user.sh you@example.com
```

仮パスワードがメールで届く。
デプロイ時に表示される `WebUrl`（`https://xxxx.cloudfront.net/`）を開いてログインすると、パスワードの変更と認証アプリ（TOTP）の登録を求められる。
`WebUrl` はブラウザのブックマークやスマートフォンのホーム画面に追加しておく。

### 削除

```bash
aws s3 rm "s3://$(aws cloudformation describe-stacks --stack-name lambdiko-web-player \
  --query "Stacks[0].Outputs[?OutputKey=='SiteBucketName'].OutputValue" --output text)" --recursive
sam delete --stack-name lambdiko-web-player
```

静的ファイル用バケットを空にしてからスタックを削除する。録音バケットには影響しない。
再生位置の DynamoDB テーブルもスタックと一緒に削除される。

## セキュリティ上の注意

- トークン（リフレッシュトークンを含む）はブラウザの `localStorage` に保存する。
  共用の PC では使い終わったらログアウトすること（ログアウト時にリフレッシュトークンを失効させる）。
- 署名付き URL は、有効期限内であれば URL を知っている人なら誰でも再生できる。URL を共有しないこと。
- ログイン状態は最長 30 日（リフレッシュトークンの有効期限）続く。

## テスト

```bash
(cd api && npm install)
npm test
```

| ファイル                   | 対象                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| `tests/api.test.mjs`       | キーの解析、一覧の並び順、ページング、署名付き URL、入力検証、再生位置の取得・保存（DynamoDB は差し替え） |
| `tests/positions.test.mjs` | 再生位置の保存、聴了判定、古い位置情報の削除、サーバーの位置の取り込み、未送信の記録と再送                |

## ディレクトリ構成

```text
api/                Lambda（Node.js）
  app.mjs           ハンドラー
  lib/episodes.mjs  ファイル名の解析・一覧の整形
web/                静的ファイル（ビルド不要）
  index.html
  app.js            画面・再生
  auth.js           Cognito ログイン（PKCE）
  positions.js      再生位置の保存（localStorage）とサーバーへの送信
  config.example.js config.js の例（config.js はデプロイ時に生成）
scripts/
  deploy.sh         デプロイ
  create-user.sh    ユーザー作成
tests/              node:test によるテスト
template.yaml       SAM テンプレート
```
