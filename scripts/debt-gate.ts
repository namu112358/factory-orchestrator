/**
 * 変更が持ち込んだ負債だけで落とす（pnpm run lint の最後の段）。今ある負債は、土台との比べで数えない。
 *
 *   - Fallow: `fallow audit --base <土台>`（使われないコード・循環・複雑さのうち、変更が足したもの）
 *   - Qlty: 変えたファイルの smells を、土台の同じファイル（名前を変えたら元の名前）と比べ、増えた・悪化したものを出す
 *     （比べ方は scripts/qlty-smells.ts の addedSmells）
 *
 * 引数に fallow か qlty を渡すと、その 1 つだけを見る（CI が、どちらで落ちたかを分けて出すため）。
 *
 * 土台は、環境変数 DEBT_BASE（CI は PR の merge commit の元の HEAD^1）、無ければ origin/main との merge-base。
 * ブランチの upstream に比べると、push の後は自分の前の commit が土台になり、PR の差分の全部を見なくなるので使わない。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { annotate, fallowAnnotations } from "./annotations.ts";
import { addedSmells, changesOf, measureSmells, type Change, type Smell } from "./qlty-smells.ts";

const ROOT = resolve(import.meta.dirname, "..");
/**
 * git は PATH から探さない。pnpm run は node_modules/.bin を PATH の頭に足すので、依存が git という名前のコマンドを置くと、
 * それが動いてしまう（SonarQube Cloud の S4036）
 */
const GIT = "/usr/bin/git";

const git = (args: readonly string[]): { ok: boolean; out: string } => {
  const result = spawnSync(GIT, args, { cwd: ROOT, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return {
    ok: result.status === 0,
    out: result.status === 0 ? result.stdout.trim() : result.stderr,
  };
};

const mustGit = (args: readonly string[]): string => {
  const { ok, out } = git(args);
  if (!ok) throw new Error(`git ${args.join(" ")} に失敗した\n${out}`);
  return out;
};

const resolveBase = (): string => {
  const named = process.env.DEBT_BASE?.trim() ?? "";
  const candidates =
    named === ""
      ? [
          ["merge-base", "HEAD", "origin/main"],
          ["merge-base", "HEAD", "origin/HEAD"],
        ]
      : [["rev-parse", "--verify", `${named}^{commit}`]];
  for (const args of candidates) {
    const { ok, out } = git(args);
    if (ok) return out;
  }
  throw new Error(
    `土台の commit が見つからない（DEBT_BASE=${named}）。git fetch origin main をしてから流し直す`,
  );
};

/**
 * 土台を別の作業木に出して測る。設定は頭のものを使う（土台に設定が無い・違うときも同じ物差しで比べる）。
 * 道は頭の名前に直して返す
 */
const baseSmells = (base: string, changes: readonly Change[]): Smell[] => {
  const renamed = new Map(
    changes.flatMap((c) => (c.before === undefined ? [] : [[c.before, c.path] as const])),
  );
  const paths = [...renamed.keys()];
  if (paths.length === 0) return [];
  const dir = mkdtempSync(join(tmpdir(), "debt-base-"));
  try {
    mustGit(["worktree", "add", "--detach", "--quiet", dir, base]);
    mkdirSync(join(dir, ".qlty"), { recursive: true });
    copyFileSync(join(ROOT, ".qlty", "qlty.toml"), join(dir, ".qlty", "qlty.toml"));
    return measureSmells(dir, paths).map((s) => ({ ...s, path: renamed.get(s.path) ?? s.path }));
  } finally {
    git(["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
};

const qltyGate = (base: string): boolean => {
  const changes = changesOf(
    mustGit(["diff", "--name-status", "-M", "--diff-filter=AMR", base]),
    mustGit(["ls-files", "--others", "--exclude-standard"]),
  );
  const head = measureSmells(
    ROOT,
    changes.map((c) => c.path),
  );
  const added = addedSmells(head, head.length === 0 ? [] : baseSmells(base, changes));
  if (added.length === 0) {
    console.log(`Qlty: 変えた ${changes.length} ファイルで、増えた・悪化した smell は無い`);
    return true;
  }
  console.error(
    "Qlty: 変更で増えた・悪化した smell（同じ組の土台より値が大きいもの。前からある smell の悪化も出る）",
  );
  for (const s of added) console.error(`  ${s.path}:${s.line}  ${s.message}`);
  annotate(
    added.map(({ path, line, rule, message }) => ({ title: `Qlty: ${rule}`, message, path, line })),
  );
  return false;
};

const fallowGate = (base: string): boolean => {
  const fallow = join(ROOT, "node_modules", ".bin", "fallow");
  const dir = mkdtempSync(join(tmpdir(), "debt-fallow-"));
  const report = join(dir, "report.json");
  try {
    const result = spawnSync(fallow, ["audit", "--base", base, "--json-file", report], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (result.error !== undefined) throw result.error;
    if (result.status !== 0) annotateFallow(report);
    return result.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** 場所を出せないだけで、落ちたことは変わらないので、読めなくても投げない */
const annotateFallow = (report: string): void => {
  try {
    annotate(fallowAnnotations(JSON.parse(readFileSync(report, "utf8"))));
  } catch (error) {
    console.error(`Fallow の結果のファイルを読めない: ${String(error)}`);
  }
};

const GATES = { fallow: fallowGate, qlty: qltyGate };

const gatesOf = (name: string | undefined): ((base: string) => boolean)[] => {
  if (name === undefined) return Object.values(GATES);
  if (name === "fallow" || name === "qlty") return [GATES[name]];
  throw new Error(`知らない検査: ${name}（fallow か qlty）`);
};

const main = (): number => {
  const gates = gatesOf(process.argv[2]);
  const base = resolveBase();
  console.log(`土台: ${base}`);
  // 片方が落ちても、もう片方も見る
  const passed = gates.map((gate) => gate(base));
  return passed.every(Boolean) ? 0 : 1;
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
