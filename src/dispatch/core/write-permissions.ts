/**
 * オーケストレーターが GitHub に書くトークンに頼む権限（App のインストールのトークンを、使い道ごとに絞って作る）。App にも同じ権限を入れる
 * （App に無い権限を頼むと作れず、GITHUB_WRITE_TOKEN に倒れる）。
 * branch: PR のブランチに土台を取り込む（update-branch）。ブランチに commit が増えるので、Contents の書き込みも頼む
 * evidence: PR の Artifacts の証拠に印を書く。頭と土台を比べる（compare）ので、Contents を読む
 */
export const WRITE_PERMISSIONS = {
  issue: { issues: "write" },
  pull: { pull_requests: "write" },
  evidence: { pull_requests: "write", contents: "read" },
  branch: { contents: "write", pull_requests: "write" },
} as const;

export type WriteUse = keyof typeof WRITE_PERMISSIONS;
