/**
 * 手順書の比べの回に、見本の答えになるものを読ませない設定（Claude Code の settings.json）。
 */
import { join } from "node:path";

import { git } from "./place.ts";

/**
 * このリポジトリの中身か履歴のある場所の全部。worktree で流すと、本体の `.git` と作業の木はこの木の外にあり、ほかの worktree にも
 * 直した後のファイルがありうる
 */
export function repositoryPlaces(root: string): string[] {
  const trees = git(root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const shared = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd();
  return [...new Set([root, ...trees, shared])];
}

export type Places = {
  /** すべての回のフォルダを置く控えのフォルダ */
  out: string;
  /** この回のフォルダの名前（out の中） */
  own: string;
  /** out の中の、ほかの回のフォルダと控えの名前 */
  others: readonly string[];
  /** out の外の、読ませない場所 */
  closed: readonly string[];
};

export function settingsOf({ out, own, others, closed }: Places) {
  const dir = join(out, own);
  return {
    // 見本の commit のフックは動かさない（送り先も検査も、この試しには関係ない）
    disableAllHooks: true,
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [] },
      filesystem: {
        allowWrite: [dir],
        denyWrite: [join(dir, "bin")],
        denyRead: [...closed, out],
        allowRead: [dir],
      },
    },
    permissions: {
      // Bash はすべて上のサンドボックスの中で動く（外で動かす逃げ道は閉じてある）
      allow: ["Bash", `Read(/${dir}/**)`, `Edit(/${dir}/**)`],
      deny: [
        ...closed.map((place) => `Read(/${place}/**)`),
        // deny は allow に勝つので、out ごと拒むと自分の回も読めなくなる。1 つずつ拒む
        ...others.map((name) => `Read(/${join(out, name)}/**)`),
        `Edit(/${dir}/bin/**)`,
      ],
    },
  };
}
