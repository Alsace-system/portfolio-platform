# 実環境検証チェックリスト（未確認項目）

> **状態: 未確認。** 実 Discord アプリの値（Client ID / Secret、対象 guild ID、
> 管理者 ID 等）が必要な検証は、値を持つ側（運営者）が実環境で行う。
> ここに書かれた項目は、実施して結果を記録するまでは「確認済み」と扱わない。
> 開発側では開発用ログインと自動テストによる代替確認のみを行っている。

## 1. Discord OIDC / 所属確認の実測

前提（運営者が用意する値。リポジトリにはコミットしない）:

- [ ] Discord Developer Portal でアプリを作成し `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` を設定
- [ ] OAuth2 Redirects に `BASE_URL + /auth/callback/discord` を登録
- [ ] `DISCORD_GUILD_IDS` に対象サーバーの guild ID を設定
- [ ] `ADMIN_DISCORD_IDS` に管理者の Discord ユーザー ID を設定
- [ ] `ALLOW_DEV_LOGIN` が本番環境に設定されていないことを確認

実測項目:

- [ ] 対象サーバー所属アカウントでログインでき、オンボーディング→公開まで進める
- [ ] 非所属アカウントでは登録できず、案内文（サーバー参加の促し）が表示される
- [ ] 所属後に離脱したアカウントで再ログインすると編集・公開が止まり、公開中ページは残る
- [ ] 離脱者が再参加して再ログインすると編集が再開できる
- [ ] 管理者アカウントで `/admin` に入り、離脱者の非表示／停止／解除ができる
- [ ] ID トークン・userinfo の claim（`sub` / `email` / `email_verified` 等）が想定どおりである
- [ ] `guilds.members.read` で所属確認 API が呼べる（呼べない場合は設計書 §6.1 の
      フォールバック検討に戻る）

## 2. デプロイ実測

- [ ] `.env` が無い状態で `docker compose up -d --build` が通り（env file not found にならず）、`/healthz` が 200 を返す
- [ ] `.env` がある状態でも `docker compose up -d --build` で起動し、設定値が反映される
- [ ] k8s マニフェストのプレースホルダを実値に置換し `kubectl apply -k deploy/k8s/ --dry-run=server` が通る
- [ ] NFS PVC 上で DB・`media/` が永続化され、Pod 再作成後もデータが残る
- [ ] `DATA_DIR` のバックアップ取得と復元演習を 1 回実施する（設計書 §14）

## 3. 公開前に確定する論点（設計書 §12）

- [ ] Q10 想定規模（対象サーバーのメンバー数・登録者数・同時閲覧）→ 負荷試験・NFS 容量見積り
- [ ] Q11 運営体制（通報・問い合わせの担当と対応目標時間、離脱者対処の担当・頻度）
- [ ] Q12 残件（対象 guild ID の具体値、ロール等の追加条件、年齢制限・運営者表示）

## 記録欄

| 日付 | 項目 | 結果 | 備考 |
| --- | --- | --- | --- |
|  |  |  |  |
