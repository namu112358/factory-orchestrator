# 今の姿を読んで決める形（試作。Issue #133）

今の決まり（`src/core/turn.ts`・`deadline.ts`・`run.ts`・`gate.ts`・`reconcile.ts`）の隣に置く試作です。今の決まりは変えません。
本物には書きません（下の「影の記録」だけ）。

## 形

出来事は「この Issue を見直せ」という合図としてだけ使います。見直すたびに、次の 3 つを順に行います。

1. **読む**（`src/core/observe.ts` の `observe`）: その Issue の今の姿を GitHub から読む。
2. **決める**（`src/core/plan.ts` の `plan`）: `plan(台帳, 今の姿, 今の時刻)` が、状態の名前・すること・次に見直す時刻を返す。環境変数も時計も読まない。
3. **差分だけ書く**（`src/core/label-of.ts` の `writesOf`）: 今の姿と、あるべき姿の差分だけを「すること」にする。

`plan` の決め方は、`src/core/plan.ts` の先頭に、上から順の 8 段で書いています。場面ごとの枝は持ちません。場面の表（R1〜R8・S1・S2・S5・P1〜P3・B3・E1・E2・T1・T2）は `test/core/plan.test.ts` にあります。

### 台帳（GitHub が知らないことだけ）

| 行         | 持つもの                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| 回の行     | 回・仕事・持ち主・向いた PR・頼んだ時刻・起動した時刻・取った時刻・最後の生存の時刻・終わり方と時刻    |
| 人待ちの行 | 理由・入った時刻・係がラベルを書き終えた時刻・解いた時刻（解いた行も残し、「最後に解いた時刻」を読む） |

持たないもの: 通った commit・Approve 待ちの印・前の仕事・期限・PR やラベルの写し。期限は回の行の時刻と `src/core/rules.ts` の長さから毎回計算します。直しの回数は、今の PR に向いた直しの回の行を数えます。

### 状態の名前とラベル・ステータス

| 状態の名前（`Phase`）                | 番のラベル（`labelOf`）                | ステータス（`statusOf`） |
| ------------------------------------ | -------------------------------------- | ------------------------ |
| リファインメントの待ち `refine-wait` | `refine`                               | Backlog                  |
| リファインメント中 `refining`        | `status:in-progress`                   | Backlog                  |
| 実装の待ち `implement-wait`          | `status:ready`                         | Todo                     |
| 実装中 `implementing`                | `status:in-progress`                   | In progress              |
| レビュー待ち `review-wait`           | `status:in-progress`                   | In review                |
| Approve 待ち `approve-wait`          | `status:in-progress`                   | In review                |
| 直しの待ち `fix-wait`                | `status:in-progress`                   | In progress              |
| 直し中 `fixing`                      | `status:in-progress`                   | In progress              |
| 人待ち `human-wait`                  | 理由のラベル（理由が無ければ触らない） | 書かない                 |
| 人が進めている `human-driven`        | 触らない                               | 書かない                 |
| 終わり `done`                        | 番のラベルを全部外す                   | 書かない                 |

ステータスは分類（`category`）で比べます。人待ちの理由（答え待ち・助け待ち）と進め方（自動・人）の書き先は、`label-of.ts` の対応表 `Sink` だけで、ラベルとフィールドを替えられます（今はラベル `LABEL_SINK`）。

## 読む回数

### 1 回の見直し（Issue 1 つ）

| 読むもの                                                          | REST                                                                          | 回数                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------- |
| Issue（開閉・ラベル・担当者・閉じた時刻・ステータス・フィールド） | `GET /repos/{o}/{r}/issues/{n}`                                               | 1                         |
| Issue のブランチの PR                                             | `GET /repos/{o}/{r}/pulls?state=all&sort=updated&direction=desc&per_page=100` | 1                         |
| 頭の commit のチェック（CI と Pullfrog の合否）                   | `GET /repos/{o}/{r}/commits/{sha}/check-runs?per_page=100`                    | 1（開いた PR があるとき） |
| 頭の commit への変更を求めるレビュー                              | `GET /repos/{o}/{r}/pulls/{n}/reviews?per_page=100`                           | 1（開いた PR があるとき） |
| 書き手の権限（author_association で分からない人だけ）             | `GET /repos/{o}/{r}/collaborators/{login}/permission`                         | 0（ふつう。1 時間覚える） |

- **REST: 開いた PR が無ければ 2 回、あれば 4 回。**
- ステータスとフィールドは、Issue を読む 1 回の答え（`status`・`issue_field_values`）に入っていて、回数は増えません。開いている Issue の一覧（`GET /issues?state=open`）の行にも `status` が入っていることを確かめました。
- PR は、ブランチの形に `{login}` が無ければ `head={owner}:{branch}` で絞れますが、`{login}` を含む形（`docs/naming.md`）では人が分からないので、一覧を読んで形で引きます。どちらも 1 回です。
- **GraphQL なら 1 回にできる見込み**: `repository { issue(number:) { state closedAt labels assignees } pullRequests(headRefName:, last:) { isDraft headRefOid mergedAt closedAt reviews { … } commits(last:1) { … checkSuites { … checkRuns { … } } } } }` を 1 つの問い合わせにまとめられます。ただし、Issue のステータスとフィールドを GraphQL で読めるかは確かめていません（この環境では GraphQL を呼べないため）。

### 開いている Issue 50 本を、全部見直したときの 1 時間の回数

いちばん重い場合（50 本すべてに開いた PR がある）で数えます。

| 読み方                                                               | 1 回の見回り  | 5 分おき（12 回/時） | 10 分おき（6 回/時） |
| -------------------------------------------------------------------- | ------------- | -------------------- | -------------------- |
| REST、Issue ごとに 4 回                                              | 200           | 2,400                | 1,200                |
| REST、Issue と PR の一覧を 1 回ずつ読み、PR ごとにチェックとレビュー | 2 + 100 = 102 | 1,224                | 612                  |
| 同じ。開いた PR が半分（25 本）                                      | 2 + 50 = 52   | 624                  | 312                  |
| GraphQL、Issue ごとに 1 回                                           | 50            | 600                  | 300                  |

- REST の上限は、トークン 1 つで 1 時間 5,000 回です（GitHub App のインストールは、規模で 12,500 回まで）。GraphQL は 1 時間 5,000 点です（1 回の問い合わせが 1 点以上）。
- 5 分おきに Issue ごとに REST で読むと、上限の半分近くを見回りだけで使います。一覧をまとめて読めば 4 分の 1 です。
- これに、出来事ごとの見直し（Webhook 1 つで、その Issue を 1 回読む。REST で 2〜4 回）が足されます。
- 今の毎時の突き合わせ（`src/reconcile.ts`）は、1 時間に、開いている Issue の一覧（〜5）・PR の一覧（1）・CI の結論（〜10）・閉じたかの読み直し（〜20）・閉じた Issue の残りのラベル（10）です。
- 304（ETag の条件付きの読み）は、REST の上限に数えられないと GitHub は書いています。見回りの多くは変わっていない Issue なので、減らせる見込みがあります（確かめていない）。

## 影の記録（`PLAN_SHADOW`）

設定 `PLAN_SHADOW` が `1` のときだけ動きます（既定は止め。`wrangler.jsonc` には書かない。入れるのは人）。

- いつ: 指揮が出来事を受けたとき（その Issue。重複の配送は除く）と、毎時の突き合わせのとき（開いている Issue と、指揮が終わりと知らない Issue。1 回 50 本まで。超えたら時間帯ごとに先頭をずらして順に回す）。
- 読む: `GITHUB_READ_TOKEN` で、上の「1 回の見直し」と同じものを読む（`src/plan-shadow.ts`）。書き手の権限は聞かない。
- 残す: D1 の `plan_shadow`（`migrations/0023_plan_shadow.sql`）に、見直しごとに 1 行。`plan` の答え（状態の名前・人待ちの理由・待ちの仕事・すること・次に見直す時刻）と、今の決まりの番・状態（`rule_phase`）、今のステータスと `statusOf` の分類、読んだ回数。
- しない: 台帳にも GitHub にも書かない。起動・ラベル・Ready・Slack もしない。
- 数える: `queries/plan-shadow.sql`（状態の名前の組ごとの数・合図ごとの食い違いの割合・ステータスの食い違い）。

影の台帳は、今の指揮の台帳から近いものを作ります（`src/core/plan-shadow.ts` の `ledgerOf`）。今の台帳は `plan` の台帳の項目を全部は持たないので、次の所は近いものです。

- 回の行は、起動の記録（`fires`）と取った記録（`claims`）から作る。今の決まりが影（`DIRECTOR_MODE` が `shadow`）のときは起動の記録が無いので、今の回を期限から戻して作る。
- 終わり方の無い前の回は、次の回を頼んだ時刻に「期限切れ」で終えたとする（出し直しとやり直しを見分けない）。
- 人待ちの行は、今の人の番の入り（`human_entries`）だけ。理由は Slack の知らせの理由からの近いもの（「助けが要る」は、どの理由かを持たないので Routine の失敗として読む）。解いた行は持たない。
- 関門の空きは、今の決まりの台帳で数える。

設定を入れる順: `migrations/0023_plan_shadow.sql` を当ててから、`PLAN_SHADOW` を `1` にする（当てる前に入れると、行を書けずに記録だけが落ちる。指揮の動きは変わらない）。
