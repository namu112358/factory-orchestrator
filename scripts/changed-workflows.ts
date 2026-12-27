/**
 * ワークフロー（.github/）を変えたときだけ、CI と同じ zizmor を手元で流す（push の前の検査。.claude/hooks/push-check.mjs）。
 * CI で落ちてから直すと、1 回に数分延びる。変えていなければ、git を 2 回呼ぶだけで終わる。
 * 道具を用意できない（python3 が無い・PyPI に届かない）ときは、知らせて通す。合否は CI が決める。
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const REQUIREMENTS = join(ROOT, ".github", "tools", "zizmor-requirements.txt");

type Run = (command: string, args: readonly string[]) => Pick<SpawnSyncReturns<string>, "status">;

/** 変えたファイル（commit していないものも含む）に、zizmor の見るものがあるか */
export const touchesWorkflows = (paths: readonly string[]): boolean =>
  paths.some((path) => path.startsWith(".github/"));

/** 道具は、版と hash を書いたファイルごとに 1 度だけ入れる。入れられなければ undefined */
export const prepare = (
  requirements: string,
  { dir, run }: { dir: string; run: Run },
): string | undefined => {
  const hash = createHash("sha256").update(readFileSync(requirements)).digest("hex").slice(0, 16);
  const venv = join(dir, `zizmor-${hash}`);
  const tool = join(venv, "bin", "zizmor");
  if (existsSync(tool)) return tool;
  const made =
    run("/usr/bin/python3", ["-m", "venv", venv]).status === 0 &&
    run(join(venv, "bin", "pip"), [
      "install",
      "--quiet",
      "--disable-pip-version-check",
      "--require-hashes",
      "-r",
      requirements,
    ]).status === 0;
  if (made) return tool;
  // 途中まで作ったものを、次に使わない
  rmSync(venv, { recursive: true, force: true });
  return undefined;
};

const gitLines = (args: readonly string[]): string[] => {
  const { status, stdout } = spawnSync("/usr/bin/git", args, { cwd: ROOT, encoding: "utf8" });
  return status === 0 ? stdout.split("\n").filter((line) => line !== "") : [];
};

const main = (): number => {
  const [base = "HEAD"] = gitLines(["merge-base", "HEAD", "origin/main"]);
  if (!touchesWorkflows(gitLines(["diff", "--name-only", base]))) return 0;
  const run: Run = (command, args) => spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  const dir = join(ROOT, "node_modules", ".cache");
  const tool = prepare(REQUIREMENTS, { dir, run });
  if (tool === undefined) {
    console.error("zizmor を用意できないので、ワークフローの検査は CI に任せる");
    return 0;
  }
  return run(tool, ["--offline", ".github/workflows"]).status ?? 1;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = main();
}
