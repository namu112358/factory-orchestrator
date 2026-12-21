# factory-orchestrator

GitHub の Issue を、リファインメント・実装・直し・レビューの順に AI のエージェント（Claude Code の Routine）へ流す、進行役の係です。Issue ごとに「今だれの番か」と期限を Cloudflare（Worker・Durable Object・Queues・D1）に持ち、次の仕事を起こします。係はコードを書きません。書くのは Routine、検査するのは CI と Pullfrog、マージするのは Mergify です。

エージェント向けの決まりとファイルの置き場は [AGENTS.md](AGENTS.md) にあります。

## 係がすること

- **起こす**: Issue のラベル（`next:refine`・`next:implement`）を合図に、仕事（リファインメント・実装・直し・レビューの起こし直し）の Routine を起動します。同じ回を 2 つのセッションが取ることはありません。
- **見張る**: 起動した回が着手しない・途中で止まったら出し直し、やり直しても進まなければ人の番にします（`state:needs-help`・`state:needs-answer`）。人の番は Slack に知らせます。
- **進める**: PR の頭の commit で CI と Pullfrog が通ったら、PR を Ready for Review にします。落ちたら直しの回を起こします。マージされたら Issue を終わりにします。
- **取りこぼしから戻る**: Webhook が落ちても、毎時の突き合わせが GitHub の今の姿を読んで番を合わせます。
- **残す**: 起動・着手・終わり・PR・レビュー・費用（OpenTelemetry）を D1 に残し、`queries/` の SQL で集計します。Issue や PR の本文は残しません。

仕事・ラベル・終わり方・人待ちの理由の定義は `src/flow/core/flow.json` にあります。

## 仕組み

```mermaid
flowchart LR
  GH[GitHub] -- Webhook --> IN[受け口]
  RT[Routine] -- "/claim・/done・/signal・/otlp" --> IN
  CRON[毎時の Cron] --> REC[突き合わせ]
  subgraph Worker
    IN --> DIR["指揮（Durable Object）"]
    REC --> DIR
    DIR --> Q[Queues]
  end
  DIR -- 記録 --> D1[(D1)]
  Q -- "/fire" --> RT
  Q -- "ラベル・Ready・コメント" --> GH
  Q -- 人の番の知らせ --> SL[Slack]
```

- 出来事は「この Issue を見直せ」という合図としてだけ使います。指揮は、見直すたびに GitHub の今の姿を読んで決め、台帳との差分だけを書きます（[docs/design/director.md](docs/design/director.md)）。
- 見るリポジトリごとに Worker を 1 つ配ります。同じ Cloudflare アカウントの Worker は D1 を 1 つ共有します（[docs/design/repositories.md](docs/design/repositories.md)）。
- `DIRECTOR_MODE` が `live` のときだけ、起動と GitHub・Slack への書き込みをします。ほかの値は影で、するはずだったことを D1 に残すだけです。新しいリポジトリには、まず影で入れます。

## 文書

| 知りたいこと                                              | 文書                                                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 指揮の決め方・台帳・D1 に書けないときの動き               | [docs/design/director.md](docs/design/director.md)                                                                                                           |
| Worker の口（道）の約束・起動・GitHub への写し            | [docs/design/worker.md](docs/design/worker.md)                                                                                                               |
| D1 の記録の表・集計の問い合わせ                           | [docs/design/records.md](docs/design/records.md)・[docs/design/d1-writes.md](docs/design/d1-writes.md)                                                       |
| 人ごとの起動の口と枠・ブランチや PR の名前の設定          | [docs/design/routines.md](docs/design/routines.md)・[docs/design/naming.md](docs/design/naming.md)                                                           |
| 初めて入れる前に用意するもの（値・D1・Webhook・秘密の値） | [docs/runbooks/setup.md](docs/runbooks/setup.md)                                                                                                             |
| 配る・戻す                                                | [docs/runbooks/deploy.md](docs/runbooks/deploy.md)                                                                                                           |
| 影で入れて確かめる・書き込みありに替える                  | [docs/runbooks/shadow.md](docs/runbooks/shadow.md)・[docs/runbooks/live.md](docs/runbooks/live.md)                                                           |
| リポジトリを足す・Cloudflare のアカウントを移す           | [docs/runbooks/add-repository.md](docs/runbooks/add-repository.md)・[docs/runbooks/move-account.md](docs/runbooks/move-account.md)                           |
| Slack・Axiom・ダッシュボード                              | [docs/runbooks/slack.md](docs/runbooks/slack.md)・[docs/runbooks/axiom.md](docs/runbooks/axiom.md)・[docs/runbooks/dashboard.md](docs/runbooks/dashboard.md) |
| Routine に貼る指示文と、仕事ごとの手順                    | [docs/routine/prompt.md](docs/routine/prompt.md)・[docs/jobs/](docs/jobs/README.md)                                                                          |

## 開発

Node.js 26 以上で動かします。依存は pnpm で入れます（版は `package.json` の `packageManager`）。

```bash
pnpm install
pnpm run typecheck     # wrangler types で Workers の型を作ってから tsc
pnpm test              # node:test（core・hooks・scripts）→ Vitest（Worker の実行環境）
pnpm run format:check  # Oxfmt（直すときは pnpm run format）
pnpm run lint          # Oxlint・knip・dependency-cruiser・ast-grep・負債の増え（Fallow・Qlty）
```

CI（`.github/workflows/ci.yml` の `check`）が、PR ごとに同じ 4 つを流します。Worker のテストは Cloudflare に接続しません。書き方は [docs/design/testing.md](docs/design/testing.md) にあります。

PR の題は `<種類>(<scope>): <題>` の形にします。版と変更履歴は題から作ります（[docs/runbooks/deploy.md](docs/runbooks/deploy.md) の「いつ配るか」）。

## 配り

Cloudflare へ配るのは、GitHub Actions の Deploy だけです。版の PR を人がマージすると版（Release）ができ、並べた Worker すべてに配ります。当てていないマイグレーションがあるときだけ、人の承認を待ちます。Worker の値と秘密の値は、Worker ごとの GitHub の環境に置き、リポジトリには書きません。

## フックの試し

`.claude/settings.json` と `.claude/hooks/probe.mjs` は、Routine の中で Claude Code のフックが呼ばれるかを確かめる試しです。フックが呼ばれるたびに、時刻とフックの名前を Issue #1 のコメントに 1 行ずつ付けます（道具を使った後のフックだけは、コンテナの中の `/tmp/probe.log` に残します）。
