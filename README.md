# vpm.ecto0310.jp

[VCC に追加](https://vpm.ecto0310.jp/add-repo) · [パッケージ一覧](https://vpm.ecto0310.jp/)

手動登録用 URL は `https://vpm.ecto0310.jp/vpm.json` です。初回リリースまで一覧は空です。

## 配信

Cloudflare Pages で本番ブランチを `main`、出力ディレクトリを `public`、カスタムドメインを `vpm.ecto0310.jp` にします。ビルドコマンドは空欄です。GitHub Pages は使いません。

`/add-repo` は meta refresh で VCC の登録画面を開きます。ZIP は `public/_redirects` のルールで GitHub Releases に転送します。
