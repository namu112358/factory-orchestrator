/**
 * 採点で流すコマンドの隔離（bubblewrap）。採点はモデルが書いたコードを動かすので、外に出さず、認証情報もこのリポジトリも見せない。
 */
import { execFile, type ExecFileException } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";

type Ran = { ok: boolean; output: string };

/** repo を作業フォルダにして 1 つのコマンドを流す */
export type Run = (repo: string, command: readonly string[]) => Promise<Ran>;

/** PATH から探さない（place.ts の GIT と同じ） */
const BWRAP = "/usr/bin/bwrap";
const NODE_BIN = "/opt/node/bin";
const REPO = "/work/repo";
const HOME = "/work/home";

/** 今の環境から引き継がず、これだけを渡す */
export const SANDBOX_ENV: Readonly<Record<string, string>> = {
  PATH: `${NODE_BIN}:/usr/bin:/bin`,
  HOME,
  LANG: "C.UTF-8",
  WRANGLER_SEND_METRICS: "false",
};

/** ホストの /etc の代わり（使う人の名前や社内のホスト名を見せない） */
const ETC: Readonly<Record<string, string>> = {
  passwd: `grader:x:${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}::${HOME}:/bin/sh\n`,
  hosts: "127.0.0.1 localhost\n::1 localhost\n",
  // 外に出なくても、workerd は証明書が無いと起動しない
  "ca-certificates.crt": rootCertificates.join("\n"),
};

/** ホストを丸ごと見せてから隠す形にしない（隠し忘れた場所の認証情報が見える）。要るものだけを並べる */
export const sandboxArgs = (repo: string, etc: string, command: readonly string[]): string[] =>
  [
    ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"],
    ...Object.entries(SANDBOX_ENV).map(([name, value]) => ["--setenv", name, value]),
    ["--proc", "/proc"],
    ["--dev", "/dev"],
    ["--tmpfs", "/tmp"],
    ["--tmpfs", HOME],
    ["--ro-bind", "/usr", "/usr"],
    ...["/bin", "/lib", "/lib64"].map((place) => ["--ro-bind-try", place, place]),
    ["--ro-bind", join(etc, "passwd"), "/etc/passwd"],
    ["--ro-bind", join(etc, "hosts"), "/etc/hosts"],
    ["--ro-bind", join(etc, "ca-certificates.crt"), "/etc/ssl/certs/ca-certificates.crt"],
    ["--ro-bind", realpathSync(process.execPath), `${NODE_BIN}/node`],
    ["--bind", repo, REPO],
    ["--chdir", REPO],
    ["--", ...command],
  ].flat();

type Options = {
  /** 控えのファイルを置くフォルダ */
  dir: string;
  timeoutMs: number;
  bwrap?: string;
};

/** 出力のほかに、コマンドが終わらなかった・始まらなかった理由 */
function stopped(error: ExecFileException | null, timeoutMs: number): string {
  if (error?.killed === true) return `\n${timeoutMs / 60_000} 分で止めた`;
  return typeof error?.code === "string" ? `\n${error.message}` : "";
}

/** 隔離して流す口。bubblewrap を使えなければ、隔離せずに流すことはせず、理由を出して投げる */
export async function sandboxRun({ dir, timeoutMs, bwrap = BWRAP }: Options): Promise<Run> {
  const etc = mkdtempSync(join(dir, "etc-"));
  for (const [name, text] of Object.entries(ETC)) writeFileSync(join(etc, name), text);
  const options = { env: {}, timeout: timeoutMs, maxBuffer: 2 ** 28 };
  const run: Run = (repo, command) =>
    new Promise((done) => {
      const child = execFile(bwrap, sandboxArgs(repo, etc, command), options, (error, out, err) =>
        done({ ok: error === null, output: `${out}${err}${stopped(error, timeoutMs)}` }),
      );
      child.stdin?.end();
    });
  const probe = join(etc, "probe");
  mkdirSync(probe);
  const { ok, output } = await run(probe, ["node", "--version"]);
  if (!ok)
    throw new Error(
      `bubblewrap を使えないので、採点を流さない（Linux で bubblewrap を入れ、ユーザー名前空間を使えるようにする）: ${output.trim()}`,
    );
  return run;
}
