/**
 * 手順書の比べの回に、見本の答えになるものと、流す人の認証を読ませない設定（Claude Code の settings.json）。
 */
import { isAbsolute, join } from "node:path";

import { hiddenNames } from "./claude.ts";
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

/** ホームの下の、認証の入るファイルとフォルダ。無いものを挙げてもよい */
const HOME_SECRETS = [
  ".ssh",
  ".aws",
  ".config/gcloud",
  ".config/gh",
  ".config/anthropic",
  ".kube/config",
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".docker/config.json",
];

/** Claude Code の設定のフォルダの中の、認証の入るもの（backups は .claude.json の写し）。フォルダごと塞ぐと、シェルが起きない */
const CLAUDE_SECRETS = [".credentials.json", ".claude.json", "backups"];

/** 認証のファイルを指す変数（`…_TOKEN_FILE`・`GOOGLE_APPLICATION_CREDENTIALS` など）。証明書の `NODE_EXTRA_CA_CERTS` は当たらない */
const SECRET_FILE = /(?:TOKEN|KEY|AUTH|CREDENTIALS?|SECRET)\w*_FILE$|_CREDENTIALS$/u;

/** 認証のファイル。セッションの認証の置き場は環境ごとに違うので、環境変数が指すものも読む */
function secretFiles(env: NodeJS.ProcessEnv): string[] {
  const home = env["HOME"] ?? "";
  const config = env["CLAUDE_CONFIG_DIR"] ?? join(home, ".claude");
  const pointed = Object.entries(env).flatMap(([name, value = ""]) =>
    SECRET_FILE.test(name) && isAbsolute(value) ? [value] : [],
  );
  return [
    // 設定のフォルダを移していなければ、.claude.json はホームの直下にある
    join(home, ".claude.json"),
    ...CLAUDE_SECRETS.map((path) => join(config, path)),
    ...HOME_SECRETS.map((path) => join(home, path)),
    ...pointed,
  ];
}

export function settingsOf({ out, own, others, closed }: Places, env = process.env) {
  const dir = join(out, own);
  const secrets = secretFiles(env);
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
      // Claude Code の認証は、起こすときの環境で渡る。何もしないと、手順書に従うシェルがそのまま読める
      credentials: {
        envVars: hiddenNames(env).map((name) => ({ name, mode: "deny" })),
        files: secrets.map((path) => ({ path, mode: "deny" })),
      },
    },
    permissions: {
      // Bash はすべて上のサンドボックスの中で動く（外で動かす逃げ道は閉じてある）
      allow: ["Bash", `Read(/${dir}/**)`, `Edit(/${dir}/**)`],
      deny: [
        ...closed.map((place) => `Read(/${place}/**)`),
        ...secrets.flatMap((path) => [`Read(/${path})`, `Read(/${path}/**)`]),
        // deny は allow に勝つので、out ごと拒むと自分の回も読めなくなる。1 つずつ拒む
        ...others.map((name) => `Read(/${join(out, name)}/**)`),
        `Edit(/${dir}/bin/**)`,
      ],
    },
  };
}
