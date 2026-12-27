# portfolio-platform

非技術者にも扱いやすいポートフォリオプラットフォーム。GUI でプロフィールと作品を登録・公開でき、スマホから PC まで幅広い画面幅に対応します。

- **完全無料**で利用できます（有料プランはありません）。
- **閲覧は誰でも可能**です。公開ポートフォリオ（`/u/{handle}`）はログインなしで見られます。
- **登録・編集・公開は、対象 Discord サーバーの所属者のみ**可能です。ログインは Discord OIDC で、所属確認を行います。
- 対象サーバーを離脱した利用者への対処（停止など）は管理者が行います。

設計の詳細は [`docs/design.md`](docs/design.md) と [`docs/adr/`](docs/adr/) を、JSON API の契約は [`api/openapi.yaml`](api/openapi.yaml) を参照してください。
実 Discord アプリの値が必要な検証（所属確認の実測・デプロイ実測）は未確認で、運営者が [`docs/verification-checklist.md`](docs/verification-checklist.md) に沿って実環境で確認します。

## 技術構成

- Node.js 24（外部依存パッケージなし）
- 起動: `node src/server.mjs`（`npm start`）
- データ: `DATA_DIR` 配下に SQLite DB と `media/`（アップロード画像等）。セッションも DB に保存するため `SESSION_SECRET` は不要です。
- ヘルスチェック: `GET /healthz`、`GET /readyz`

## ローカル起動

前提: Node.js 24 以上。

```sh
npm start              # http://localhost:3000（.env が無くても既定値で起動する）
```

Discord ログイン等を設定する場合は、先に `cp .env.example .env` して編集してください。

開発中は自動再起動付きで起動できます。

```sh
npm run dev            # node --watch src/server.mjs
```

### 開発用ログイン（Discord アプリなしで試す）

`.env` に `ALLOW_DEV_LOGIN=1` を設定すると、開発用ログイン（`/auth/dev-login`）が有効になり、Discord アプリを登録しなくてもログイン後の画面（`/app` 以下）を試せます。

> **注意:** `ALLOW_DEV_LOGIN` は本番環境では絶対に設定しないでください。

### Discord アプリ登録の要点

本番・実ログイン確認では [Discord Developer Portal](https://discord.com/developers/applications) でアプリケーションを作成し、OAuth2 を設定します。

1. アプリケーションを作成し、Client ID と Client Secret を取得して `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` に設定する。
2. OAuth2 の Redirects にリダイレクト URI を登録する。既定は `BASE_URL + /auth/callback/discord`（例: `http://localhost:3000/auth/callback/discord`、`https://portfolio.example.com/auth/callback/discord`）。`DISCORD_REDIRECT_URI` を明示した場合はその値と一致させる。
3. 要求スコープは `openid identify email guilds.members.read`。`guilds.members.read` は対象サーバーへの所属確認に使います（所属サーバー一覧の列挙はしません）。
4. 対象サーバー（guild）の ID を `DISCORD_GUILD_IDS` に設定する（複数はカンマ区切り）。管理者にする Discord ユーザー ID は `ADMIN_DISCORD_IDS` に設定する。

ログイン入口は `/login`（Discord ログインは `/auth/login/discord`、コールバックは `/auth/callback/discord`、ログアウトは `POST /auth/logout`）です。

## 環境変数

| 変数 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `3000` | 待ち受けポート |
| `HOST` | `0.0.0.0` | 待ち受けホスト |
| `DATA_DIR` | `./data` | SQLite DB と `media/` を置くディレクトリ |
| `BASE_URL` | — | 公開 URL（末尾スラッシュなし）。リダイレクト URI の組み立て等に使う |
| `SITE_NAME` | — | サイト名（表示用） |
| `TERMS_VERSION` | `2026-12-18` | 利用規約のバージョン |
| `DISCORD_CLIENT_ID` | — | Discord アプリの Client ID |
| `DISCORD_CLIENT_SECRET` | — | Discord アプリの Client Secret（秘密情報） |
| `DISCORD_GUILD_IDS` | — | 登録・編集・公開を許可する対象サーバー ID（カンマ区切り） |
| `DISCORD_REDIRECT_URI` | `BASE_URL + /auth/callback/discord` | OAuth2 リダイレクト URI |
| `ADMIN_DISCORD_IDS` | — | 管理者の Discord ユーザー ID（カンマ区切り） |
| `REGISTRATION_MODE` | `open` | `open`（対象サーバー所属者へ開放）/ `invite`（招待コード必須）/ `closed`（登録停止） |
| `INVITE_CODES` | — | `invite` モードの招待コード（カンマ区切り、秘密情報として扱う） |
| `ALLOW_DEV_LOGIN` | — | `1` で開発用ログイン有効。本番では設定しない |

雛形は [`.env.example`](.env.example) にあります。`.env` はコミットしないでください。

## テスト

```sh
npm test
```

## Docker

`.env` が無くても既定値で起動します（Discord ログインは未設定のまま）。

```sh
docker compose up -d --build   # http://localhost:3000
```

Discord ログイン等を設定する場合は、先に `.env` を作って編集してから起動してください。`.env` がある場合は自動で読み込まれます。

```sh
cp .env.example .env   # 編集する。BASE_URL 等を実環境に合わせる
docker compose up -d --build
```

- イメージは `node:24-alpine` ベース、非 root ユーザーで実行し、`DATA_DIR=/data` をボリュームにマウントします。
- `HEALTHCHECK` は `GET /healthz` を確認します。
- `.env` を任意にする指定（`env_file` の `required: false`）には Docker Compose v2.24 以上が必要です。古い Compose でエラーになる場合は `cp .env.example .env` してから起動してください。

### GitHub Actions による自動 build / ghcr.io への自動 push

[`.github/workflows/docker-publish.yml`](.github/workflows/docker-publish.yml) が、テスト → Docker build → 起動確認（`GET /healthz`）→ [ghcr.io](https://ghcr.io) への push を自動で行います。認証は `GITHUB_TOKEN` のみで、追加のシークレット登録は不要です。イメージは `linux/amd64` と `linux/arm64` のマルチアーキテクチャです。

公開先は `ghcr.io/alsace-system/portfolio-platform` で、タグは次のとおりです。

| きっかけ | 付くタグ |
| --- | --- |
| `dev` ブランチへ push | `dev`、`sha-<短縮SHA>` |
| `main` ブランチへ push | `main`、`latest`、`sha-<短縮SHA>` |
| `v1.2.3` タグを push | `1.2.3`、`1.2`、`latest`、`sha-<短縮SHA>` |
| Actions 画面から手動実行 | 実行したブランチ／タグに応じた上記のタグ |
| Pull Request | push しない（テスト・build・起動確認のみ） |

`dev` / `main` / `latest` は更新のたびに中身が変わる可変タグです。本番で固定したい場合は `sha-<短縮SHA>` や `1.2.3` のような不変タグを使ってください。

公開イメージで起動する場合は、ローカル build の代わりに pull します（`docker-compose.yml` の既定イメージは `:dev` です）。

```sh
docker compose pull
docker compose up -d --no-build
# 特定バージョンに固定する場合
PORTFOLIO_IMAGE=ghcr.io/alsace-system/portfolio-platform:sha-abc1234 docker compose pull
PORTFOLIO_IMAGE=ghcr.io/alsace-system/portfolio-platform:sha-abc1234 docker compose up -d --no-build
```

> **初回公開時の注意:** パッケージは初回 push 時点では**非公開**です。非公開のまま使う場合は、pull する側で `read:packages` 権限の Personal Access Token（classic）を使って `docker login ghcr.io` してください。誰でも pull できるようにしたい場合は、GitHub の Packages → `portfolio-platform` → Package settings → Change visibility で Public に変更します（一度 Public にすると Private には戻せません）。push が権限エラーで失敗する場合は、リポジトリ／Organization の Settings → Actions → General → Workflow permissions と、パッケージ側のアクセス設定を確認してください。

## Kubernetes / NFS デプロイの要点

マニフェストは [`deploy/k8s/`](deploy/k8s/) にあります（namespace / configmap / pvc / deployment / service / ingress / kustomization、Secret は `secret.example.yaml` が雛形）。

1. イメージは GitHub Actions が `ghcr.io/alsace-system/portfolio-platform` へ自動公開します。`deployment.yaml` の `image` は既定で `:dev`（可変タグ、`imagePullPolicy: Always`）なので、本番では `:sha-<短縮SHA>` や `:1.2.3` のような不変タグへの置換を推奨します。パッケージが非公開の場合は、`read:packages` 権限の Personal Access Token（classic）で docker-registry Secret を作り、Deployment の `imagePullSecrets` に指定してください。

   ```sh
   kubectl create secret docker-registry ghcr-secret \
     --namespace portfolio-platform \
     --docker-server=ghcr.io \
     --docker-username=<GitHubユーザー名> \
     --docker-password=<read:packages権限のPAT>
   ```
2. `configmap.yaml` のプレースホルダ（`BASE_URL`、`DISCORD_CLIENT_ID`、`DISCORD_GUILD_IDS`、`ADMIN_DISCORD_IDS` 等）を実値に置換する。
3. Secret を作成する（`secret.example.yaml` は kustomization に含まれません。実値入りのファイルはコミットしないこと）。

   ```sh
   kubectl create secret generic portfolio-platform-secret \
     --namespace portfolio-platform \
     --from-literal=DISCORD_CLIENT_SECRET='...' \
     --from-literal=INVITE_CODES='...'
   ```

4. `pvc.yaml` の `storageClassName` を環境の NFS StorageClass に合わせる（`ReadWriteMany`、既定 10Gi）。`ingress.yaml` の host を公開ドメインに置換し、TLS を環境に合わせて有効化する。
5. 適用する。

   ```sh
   kubectl apply -k deploy/k8s/
   ```

運用上の注意:

- **単一レプリカ固定**（`replicas: 1`、`strategy: Recreate`）です。SQLite DB を NFS 上の PVC に置くため、複数プロセスから同時に開く構成にはしていません。更新時は短時間の停止が発生します。
- NFS 自体はバックアップではありません。`DATA_DIR`（DB と `media/`）を別場所へ定期コピーし、復元演習を行ってください。
- liveness probe は `/healthz`、readiness probe は `/readyz` を使います。

## 主なパス

| パス | 内容 |
| --- | --- |
| `/` | トップ |
| `/login`、`/auth/login/discord`、`/auth/callback/discord`、`/auth/dev-login`（開発用）、`POST /auth/logout` | ログイン・ログアウト |
| `/app`、`/app/onboarding`、`/app/profile`、`/app/works`、`/app/works/new`、`/app/works/{id}`、`/app/preview`、`/app/settings`、`/app/export` | ログイン後の編集画面 |
| `/u/{handle}`、`/u/{handle}/works/{slug}` | 公開ポートフォリオ・作品（誰でも閲覧可） |
| `/terms`、`/privacy`、`/help`、`/contact` | 規約・プライバシー・ヘルプ・問い合わせ |
| `/sitemap.xml`、`/robots.txt`、`/.well-known/security.txt` | クローラ・セキュリティ連絡先 |
| `/media/{id}` | アップロードメディア配信 |
| `/admin`、`/admin/reports`、`/admin/users` | 管理画面 |
| `/api/v1/...` | JSON API（[`api/openapi.yaml`](api/openapi.yaml) 参照。エラーは RFC 9457 problem+json） |
| `/healthz`、`/readyz` | ヘルスチェック |

## ディレクトリ構成

```
.
├── src/                  # サーバー実装（node src/server.mjs）
├── public/               # 静的アセット
├── test/                 # テスト（node --test test/）
├── api/
│   └── openapi.yaml      # JSON API 契約（OpenAPI 3.1）
├── deploy/
│   └── k8s/              # Kubernetes マニフェスト（NFS PVC 前提）
├── docs/                 # 設計書・ADR
├── .github/workflows/    # GitHub Actions（テスト・Docker build・ghcr.io へ push）
├── Dockerfile
├── .dockerignore
├── docker-compose.yml
├── .env.example
└── package.json
```

## 既知の制限

- 単一レプリカ運用です（SQLite + NFS のため水平スケール不可。更新時は短時間停止します）。
- アップロード画像のリサイズ・変換は行いません（原寸のまま配信します）。
- ログイン手段は Discord OIDC のみです（開発用ログインはローカル開発専用）。
- 実 Discord アプリでの所属確認は未確認です（上記チェックリスト参照）。
- スキル・経歴（プロフィール編集）と公開ページのタグ絞り込み（`/u/{handle}?tag=…`）に対応しています。変更履歴・復元と他 IdP 連携は未実装です。
- 登録・編集・公開は対象 Discord サーバー所属者に限られます。閲覧は誰でも可能です。
