# 初音鮨の空席通知（Cloudflare Workers版）

`../monitor.py` と同じ判定を Cloudflare Workers で2分おきに動かします。GitHub Actions版は確認が1時間おきで、起動も遅れがちでしたが、こちらは空きが出てから通知が届くまで、だいたい2〜3分です。

判定、重複の抑制、3回連続で失敗したときのエラー通知、healthchecks.io への合図は、Python版と同じです。状態は `state.json` ではなく Workers KV に保存します。

## 無料プランの範囲

カードの登録なしの Workers Free で動きます。

- 定期実行：2分おきで1日720回（上限は1日10万リクエスト）
- KV の書き込み：空き状況が変わったときと失敗したときだけ書く（上限は1日1,000回）
- 1回の実行で TableCheck へ送るリクエストは最大45回（Free の上限は50回）。超えそうなときは状態を保ったまま打ち切ります

## セットアップ

```text
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create STATE
```

表示された `id` を `wrangler.toml` の `REPLACE_WITH_KV_NAMESPACE_ID` に貼ります。続けて秘密情報を登録します（GitHub の Secrets と同じ値）。

```text
npx wrangler secret put NTFY_TOPIC
npx wrangler secret put HEALTHCHECK_URL
```

`NTFY_SERVER` と `NTFY_TOKEN` は使っている場合だけ登録します。

## デプロイ前の確認

ローカルで、Cloudflare 上と同じ環境のまま動かして確認します。秘密情報は `worker/.dev.vars` に書いておきます（Git には入りません）。

```text
NTFY_TOPIC=...
```

```text
npm test
npm run dev
```

別のターミナルから：

```text
curl "http://localhost:8787/__scheduled?cron=dry"    # 取得だけ。通知も保存もしない
curl "http://localhost:8787/__scheduled?cron=test"   # 通知テストだけ送る
```

`dry` のログに `weeks_scanned` と `available_slots` が出れば、TableCheck から取得できています。

## デプロイ

```text
npm run deploy
```

Cloudflare のダッシュボード → Workers → hatsunezushi-availability → Logs で、2分おきに実行されているのを確認します。

## 切り替え後にやること

同じ枠が二重に通知されないように、GitHub Actions 版を止めます。

1. GitHub の Variable `MONITOR_ENABLED` を `false` にする
2. cron-job.org のジョブを無効にする
3. healthchecks.io の Check を Period 5 minutes、Grace Time 10 minutes に変える

KV は空の状態から始まるので、切り替え直後の1回目は、今空いている枠をまとめて通知します。

## 注意

- TableCheck が Cloudflare からのアクセスを弾くと動きません。その場合はログに `HTTPError 403 tablecheck` が出て、3回続くとエラー通知が来ます。GitHub Actions 版に戻してください
- 間隔は `wrangler.toml` の `crons` で変えられます。1分おきにもできますが、お店のサイトへの負担を考えて2分にしています
