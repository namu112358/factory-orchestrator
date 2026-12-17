/**
 * D1 の記録の表のリポジトリの列（owner/name）に入れる値（docs/design/repositories.md）。
 * 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有するので、記録を書く所はどこも、この値を入れ、
 * 受け箱など自分の行だけを読む所は、この値で絞る。無ければ空文字（1 つのリポジトリで動く配り方では、設定が空のままでよい）。
 */
export function repositoryOf(env: { GITHUB_REPOSITORY?: string }): string {
  return env.GITHUB_REPOSITORY ?? "";
}
