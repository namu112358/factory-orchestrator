/**
 * オーケストレーターが GitHub に書くトークンに頼む権限（App のインストールのトークンを、使い道ごとに絞って作る）。App にも同じ権限を入れる
 * （App に無い権限を頼むと作れず、GITHUB_WRITE_TOKEN に倒れる。ready だけは、先に pull に倒れる）。
 * labels: 状態のラベルを写す。写す先には会話で進めた PR もあり、GitHub は PR のラベルを変えるのに Pull requests の書き込みも求める
 * ready: PR を Ready にする。非公開のリポジトリでは、Contents を読めるだけでは断られた。書き込みで通ると見ている（GitHub の文書には無い。Issue #1679）
 * pull: 列に入れるコメントを書く・レビューを頼む。ready のトークンを作れないときに、Ready にするのにも使う
 * branch: PR のブランチに土台を取り込む（update-branch）。ブランチに commit が増えるので、Contents の書き込みも頼む
 * evidence: PR の Artifacts の証拠に印を書く。頭と土台を比べる（compare）ので、Contents を読む
 * approval-recall: Approve の後に中身が変わった PR の承認を外し、レビューを頼み直す。中身を比べる（compare・木）ので、Contents を読む
 * session: 止まった会話の印を外す。非公開のリポジトリでは、PR を読めないと、Issue の timeline に PR からの参照が出ないおそれがある
 * assignee: PR に担当者を入れる。push した人（activity）と、閉じる Issue の担当者を読む
 * approval: 承認の要否のチェックを書く（個人のトークンでは書けないので、倒れずに受け直す）。区分（PR の本文と書き換えの履歴）と、commit を含む PR、方針の範囲を見るための親の Issue を読む
 * thread-close: レビューのスレッドを閉じる。Pull requests の書き込みだけでは断られる見込みなので、Contents の書き込みも頼む（公開の報告による。Issue #1640）。
 *   push もできる強さなので、閉じる呼び出し（thread-close.ts）だけに使う。返信は pull でする
 */
export const WRITE_PERMISSIONS = {
  issue: { issues: "write" },
  labels: { issues: "write", pull_requests: "write" },
  session: { issues: "write", pull_requests: "read" },
  ready: { pull_requests: "write", contents: "write" },
  pull: { pull_requests: "write" },
  assignee: { pull_requests: "write", contents: "read", issues: "read" },
  evidence: { pull_requests: "write", contents: "read" },
  "approval-recall": { pull_requests: "write", contents: "read" },
  approval: { checks: "write", contents: "read", issues: "read", pull_requests: "read" },
  branch: { contents: "write", pull_requests: "write" },
  "thread-close": { contents: "write", pull_requests: "write" },
} as const;

export type WriteUse = keyof typeof WRITE_PERMISSIONS;
