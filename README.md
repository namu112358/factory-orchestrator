# factory-orchestrator

GitHub の Issue を、リファインメント・実装・直し・レビューの順に AI のエージェント（Claude Code の Routine）へ流すオーケストレーターです。Issue ごとに「今だれの番か」と期限を Cloudflare（Worker・Durable Object・Queues・D1）に持ち、次の仕事を起こします。自分ではコードを書きません。書くのは Routine、検査するのは CI とレビュー役、マージするのは人かマージの列です。レビュー役（既定は Pullfrog）とマージの列（既定は Mergify）は、リポジトリごとに使わないことも選べます。

エージェント向けの決まりとファイルの置き場は [AGENTS.md](AGENTS.md) にあります。

## できること

- **起こす**: 開いた Issue を自動で拾うか（リポジトリごとに切り替える）、ラベル（`next:refine`・`next:implement`）を合図に、仕事（リファインメント・実装・直し・レビューの起こし直し）の Routine を起動します。同じ回を 2 つのセッションが取ることはありません。
- **見張る**: 起動した回が着手しない・途中で止まったら出し直し、やり直しても進まなければ人の番にします（`state:needs-help`・`state:needs-answer`）。人の番は Slack に知らせます。
- **進める**: PR の頭の commit で CI とレビューの合否が通ったら、PR を Ready for Review にします。落ちたら直しの回を起こします。マージされたら Issue を終わりにします。
- **取りこぼしから戻る**: Webhook が落ちても、毎時の突き合わせが GitHub の今の姿を読んで番を合わせます。
- **残す**: 起動・着手・終わり・PR・レビュー・費用（OpenTelemetry）を D1 に残し、`queries/` の SQL で集計します。Issue や PR の本文は残しません。

仕事・ラベル・終わり方・人待ちの理由の定義は `src/flow/core/flow.json` にあります。ラベルをだれが付けるかは [docs/design/director.md](docs/design/director.md) の「状態の名前とラベル」にあります。自動で拾うリポジトリで人が付けるのは、ふだんは急ぎの `priority:p0` だけです。

## 仕組み

```mermaid
flowchart LR
  GH[GitHub] -- Webhook --> IN[受け口]
  RT[Routine] -- "/claim・/done・/signal・/otlp" --> IN
  CRON[毎時の Cron] --> REC[突き合わせ]
  subgraph Worker
    IN --> DIR["オーケストレーター（Durable Object）"]
    REC --> DIR
    DIR --> Q[Queues]
  end
  DIR -- 記録 --> D1[(D1)]
  Q -- "/fire" --> RT
  Q -- "ラベル・Ready・コメント" --> GH
  Q -- 人の番の知らせ --> SL[Slack]
```

- 出来事は「この Issue を見直せ」という合図としてだけ使います。オーケストレーターは、見直すたびに GitHub の今の姿を読んで決め、台帳との差分だけを書きます（[docs/design/director.md](docs/design/director.md)）。
- 見るリポジトリごとに Worker を 1 つ配ります。同じ Cloudflare アカウントの Worker は D1 を 1 つ共有します（[docs/design/repositories.md](docs/design/repositories.md)）。
- `DIRECTOR_MODE` が `live` のときだけ、起動と GitHub・Slack への書き込みをします。ほかの値は影で、するはずだったことを D1 に残すだけです。新しいリポジトリには、まず影で入れます。

## 文書

| 知りたいこと                                              | 文書                                                                                                                               |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| オーケストレーターの決め方・台帳・D1 に書けないときの動き | [docs/design/director.md](docs/design/director.md)                                                                                 |
| Worker の口（道）の約束・起動・GitHub への写し            | [docs/design/worker.md](docs/design/worker.md)                                                                                     |
| D1 の記録の表・集計の問い合わせ                           | [docs/design/records.md](docs/design/records.md)・[docs/design/d1-writes.md](docs/design/d1-writes.md)                             |
| 人ごとの起動の口と枠・ブランチや PR の名前の設定          | [docs/design/routines.md](docs/design/routines.md)・[docs/design/naming.md](docs/design/naming.md)                                 |
| 初めて入れる前に用意するもの（必須と任意の一覧も）        | [docs/runbooks/setup.md](docs/runbooks/setup.md)                                                                                   |
| 配る・戻す                                                | [docs/runbooks/deploy.md](docs/runbooks/deploy.md)                                                                                 |
| 影で入れて確かめる・書き込みありに替える                  | [docs/runbooks/shadow.md](docs/runbooks/shadow.md)・[docs/runbooks/live.md](docs/runbooks/live.md)                                 |
| リポジトリを足す・Cloudflare のアカウントを移す           | [docs/runbooks/add-repository.md](docs/runbooks/add-repository.md)・[docs/runbooks/move-account.md](docs/runbooks/move-account.md) |
| Slack・Axiom                                              | [docs/runbooks/slack.md](docs/runbooks/slack.md)・[docs/runbooks/axiom.md](docs/runbooks/axiom.md)                                 |
| Routine に貼る指示文と、仕事ごとの手順                    | [docs/routine/prompt.md](docs/routine/prompt.md)・[docs/jobs/](docs/jobs/README.md)                                                |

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

## ライセンス

GNU General Public License の version 3 だけです（SPDX: `GPL-3.0-only`。後の版は選べません）。全文は [LICENSE](LICENSE) にあります。

ほかの所から写したものは、元のライセンスに従います。

- `.claude/skills/gh-stack/`: [github/gh-stack](https://github.com/github/gh-stack) の写し（MIT License）
- `console/src/components/ui/` と、`console/src/styles.css` のうち shadcn/ui から取り出した所: [shadcn/ui](https://github.com/shadcn-ui/ui) の部品（MIT License）
