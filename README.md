# vpm.ecto0310.jp

[VCC に追加](https://vpm.ecto0310.jp/add-repo) · [パッケージ一覧](https://vpm.ecto0310.jp/)

手動登録用 URL は `https://vpm.ecto0310.jp/vpm.json` です。初回リリースまで `vpm.json` のパッケージ一覧は空です。

## 配信

Cloudflare Pages で本番ブランチを `main`、出力ディレクトリを `public`、カスタムドメインを `vpm.ecto0310.jp` にします。ビルドコマンドは空欄です。GitHub Pages は使いません。

`/add-repo` は meta refresh で VCC の登録画面を開きます。ZIP は `public/_redirects` のルールで GitHub Releases に転送します。

## パッケージの追加と更新

1. `public/index.html` にパッケージの紹介を、`public/_redirects` にパッケージごとの転送ルールを追加します。登録済みのリポジトリとパッケージ ID の組だけを受け付けます。
2. 配布元の Actions に `VPM_GITHUB_PAT` を設定します。書き込み先をこのリポジトリだけに絞り、Contents の読み書きを許可します。
3. リリース公開後に `ecto0310/vpm.ecto0310.jp/.github/workflows/update-package.yml@<コミットSHA>` を呼び出します。`with` に `repository`（owner/repo）、`version`（v なし） を指定し、`secrets.TOKEN` に上記トークンを渡します。

VPM 側で指定したリリースの ZIP をダウンロードし、ルートの `package.json` を読み取って ZIP の SHA256 を計算します。対象の1バージョンだけを更新します。手動で再取得する場合は Actions の Update VPM listing でリポジトリ名と正確なバージョン（例 `0.1.0`、`0.1.0-beta.1`）を指定します。定期実行はありません。

同時更新で push が競合した場合は、最新の main に対象の1件だけを適用し直します。初回を含めて最大4回試行し、同じ版に異なる ZIP が登録されている場合は停止します。
