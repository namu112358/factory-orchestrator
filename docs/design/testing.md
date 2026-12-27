# Worker のテストの書き方

Worker のテスト（`test/worker/`。Vitest で、Worker の実行環境の中で動かす）の組み立て方です。

- `worker-configuration.d.ts` は作られるファイルなので、commit しません。`wrangler.jsonc` を変えたら、`pnpm run types` で作り直します。
- Worker のテストは、Cloudflare に接続しません（`remoteBindings: false`）。Durable Object・D1・Queues は手元で模したものを使います。
- `.claude/` は、フックの試しに使っている設定なので、整形の対象から外しています（`.prettierignore`）。

`cloudflare:workers` の `exports` で Worker を呼び、`env` で設定の結び付き（`DIRECTOR`・`DB`・`FIRE_QUEUE`・`GITHUB_SYNC_QUEUE`）を使います。キューの受け手は、`cloudflare:test` の `createMessageBatch` で作った batch を `handleFireBatch`・`handleGithubSyncBatch` に渡し、`getQueueResult` で受け取り・受け直しを確かめます（遅らせる秒数は `getQueueResult` に出ないので、テストの中で `retry` の引数を控える）。外への呼び出しは、`deps.fetch` に偽の `/fire`（`test/worker/support/fake-fire.ts` の `FakeFire`）か偽の GitHub（`fake-github.ts`）を渡し、外へは出しません。`FakeFire` は答え方（`ok`・`rate-limited`・`rate-limited-once`・`server-error`・`network-error`）を途中で切り替えられ、`handle(request)` はそのまま偽の Worker の `fetch` にも使えます。Durable Object の中を確かめるときは、`cloudflare:test` の `runInDurableObject` を使います。

```ts
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";

const response = await exports.default.fetch("https://worker.example/health");
const stub = env.DIRECTOR.getByName("main");
const one = await runInDurableObject(stub, (_instance, state) =>
  state.storage.sql.exec("SELECT 1 AS one").one(),
);
const row = await env.DB.prepare("SELECT 1 AS one").first();
```

オーケストレーターのアラームは、`cloudflare:test` の `runDurableObjectAlarm(stub)` ですぐに動かします。オーケストレーターの時計（`now()`）は、`runInDurableObject` で差し替えます（期限が過ぎたことにする）。差し替える時刻は今より後にします（前にすると、掛けたアラームが勝手に動く）。

D1 の表は、テストの前に作ります。`vitest.config.ts` で `@cloudflare/vitest-plugin` の `readD1Migrations` で読んでテスト用の結び付き（`TEST_MIGRATIONS`）に渡し、設定ファイル（`test/worker/setup.ts`）の中で `cloudflare:test` の `applyD1Migrations` で当てます。秘密の値（`GITHUB_WEBHOOK_SECRET`・`SIGNAL_KEY`・`STATE_READ_KEY`・`ROUTINE_CLAIM_KEY`・`GITHUB_WRITE_TOKEN` と、既定の口の `ROUTINE_FIRE_TOKEN`）は、`vitest.config.ts` でテストだけの値を渡します。`ROUTINE_FIRE_URL`・`GITHUB_API_URL` も、届かない名前（`.invalid`）に向けています。

壊す試験（`test/worker/chaos.test.ts`）は、`test/worker/support/factory.ts` の台（`Factory`）で、受け口・オーケストレーター・キューの受け手・`/claim`・`/done`・毎時の Cron（渡し直しと突き合わせ）を、本物の関数のまま端から端まで流します。オーケストレーターは試験ごとに別の名前にし、受け口などが使う `DIRECTOR` をそこに向けます。オーケストレーターが送る「すること」は、台の箱（本物のキューの代わり）に入れ、`pump()` で本物の受け手に渡します。外は偽の `/fire` と偽の GitHub だけです。時刻は Vitest の偽の時計（`vi.useFakeTimers({ toFake: ["Date"] })`・`vi.setSystemTime`）で進めます。Worker の `Date.now()` もオーケストレーターの `now()` も同じ時計を読むので、テストのための口は足していません。アラームは、`advanceTo()` が、掛かっている時刻が来た順に `runDurableObjectAlarm` で鳴らします（偽の時計は、workerd が自分でアラームを鳴らさないよう、遠い先の時刻から始めます）。

突き合わせのテスト（`test/worker/reconcile.test.ts`）は、`runReconcile` の第 3 引数に偽の `fetch` を渡し、GitHub の API を偽の応答にします（外へは出ない）。Cron の入り口（`scheduled`）は、`cloudflare:test` の `createScheduledController` で呼びます（テストでは `GITHUB_READ_TOKEN` を置かないので、突き合わせは飛ばす）。
