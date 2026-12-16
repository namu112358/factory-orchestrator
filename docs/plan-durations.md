# plan の工程の時間（集計の問い合わせ）

決め方を `plan` に替えた後（`DIRECTOR_ENGINE` が `plan`。[plan-engine.md](plan-engine.md)）の記録から、開発のどこで時間がかかっているかを見る問い合わせです（Issue #173）。

| 問い合わせ                            | 出すもの                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `queries/plan-durations-by-issue.sql` | Issue ごとの工程の時間（待ち・起動・着手・実装・直し・レビュー待ち・Approve 待ち・人待ち）・直しの回数・合図からマージまで |
| `queries/plan-durations-by-phase.sql` | plan の状態ごとの時間の中央値と最大（人待ちは、理由ごとの行も出す）                                                        |

列の意味と前提は、各ファイルの頭に書いています。

## 使い方

```bash
npx wrangler d1 execute routines-metrics --remote --file=queries/plan-durations-by-issue.sql
npx wrangler d1 execute routines-metrics --remote --file=queries/plan-durations-by-phase.sql
```

手元の D1 に流すときは、`--remote` を `--local` に替えます。

## 読み方の注意

- **行の数を時間の代わりにしない。** 見直しの記録（`plan_shadow`）は、状態が変わらない見直しでも 1 行になります。問い合わせは、同じ状態が続く行を 1 つの区間にまとめ、行の数でなく時刻の差で時間を出します。見直しの間の状態は、次の行まで同じと見なしています（見直しの間隔は一定でないので、状態が変わった時刻は、見直しの間のどこかです）。
- **記録は `DIRECTOR_ENGINE` を `plan` にした後からしか無い。** 切り替え前からある Issue は、途中から記録が始まります。`plan-durations-by-issue.sql` の `first_phase` が `refine-wait`・`implement-wait` 以外の Issue がそれです。そうした Issue の時間は、切り替えの前の分を含みません。
- **待ち・起動・着手・実装・直しの時間は `runs` から取る。** `fire_ms`・`start_ms`・`implement_ms`・`fix_ms`・`fixes` は、`plan_shadow` より正確な `runs` の時刻から出します（両端の時刻がそろった回だけを足す）。`runs` はその Issue の回をすべて見るので、切り替えの前の回も入ります。
- まだ終わっていない区間（今その状態に居る）は時間に数えず、`plan-durations-by-phase.sql` の `open_count` に出します（測るたびに値が変わらないように）。
- 使うのは `engine = 'plan'` かつ `outcome = 'ok'` の行だけです。影の行（`engine` が NULL・`shadow`）と、GitHub を読めなかった行は数えません。
