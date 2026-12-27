/**
 * 複雑度（oxlint の complexity）の上限を超えてよいファイルの一覧（.oxlint-complexity.json）を、減るだけにする。
 *
 * 一覧は番人のパスに入れない（1 件減らすたびに持ち主の Approve を待たせないため）。その代わり、中身はここで縛る。
 * .oxlintrc.json が一覧を設定として読むので、複雑度の例外のほかに何か書けると、どの規則でも外せてしまう。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as v from "valibot";

const ROOT = resolve(import.meta.dirname, "..");
const LIST = ".oxlint-complexity.json";
/** PATH から探さない理由は scripts/debt-gate.ts の GIT と同じ */
const GIT = "/usr/bin/git";

/** 例外の無いファイルの上限。.oxlintrc.json の complexity と同じ（一致はテストが確かめる） */
export const LIMIT = 15;

/** ファイルごとの、いちばん複雑な関数の値 */
export type Exceptions = ReadonlyMap<string, number>;

const listSchema = v.strictObject({
  overrides: v.array(
    v.strictObject({
      // 1 件に 1 ファイル。glob は、新しいファイルまで例外にするので受けない
      files: v.strictTuple([v.pipe(v.string(), v.regex(/^[\w./-]+$/u))]),
      rules: v.strictObject({
        complexity: v.strictTuple([
          v.literal("error"),
          v.strictObject({ max: v.pipe(v.number(), v.integer()) }),
        ]),
      }),
    }),
  ),
});

export const parseExceptions = (text: string): Exceptions => {
  const { overrides } = v.parse(listSchema, JSON.parse(text));
  const list = new Map(overrides.map((o) => [o.files[0], o.rules.complexity[1].max] as const));
  if (list.size !== overrides.length) throw new Error(`${LIST} に、同じファイルが 2 回ある`);
  return list;
};

const growth = (path: string, max: number, before: number | undefined): string[] =>
  before !== undefined && max <= before
    ? []
    : [`${path}: 例外は増やせない（土台は ${before ?? "例外なし"}、今は ${max}）`];

const drift = (path: string, max: number, value: number | undefined): string[] => {
  if (value === undefined) return [`${path}: もう例外が要らない。${LIST} から消す`];
  // 上がったときに「一覧の値を直す」と出すと、値を上げて、次は「増やせない」で落ちる
  if (value > max) return [`${path}: 複雑度 ${value}。${max} 以下に分ける`];
  return value === max ? [] : [`${path}: 複雑度は ${value} に減った。${LIST} の ${max} を下げる`];
};

/** 一覧と、測った値・土台の一覧の食い違い。renamed は「今の名前 → 土台の名前」。土台に一覧が無ければ base は null */
export const problemsOf = (
  list: Exceptions,
  measured: Exceptions,
  base: Exceptions | null,
  renamed: ReadonlyMap<string, string>,
): string[] => [
  ...[...measured]
    .filter(([path]) => !list.has(path))
    .map(([path, value]) => `${path}: 複雑度 ${value}。${LIMIT} 以下に分ける`),
  ...[...list].flatMap(([path, max]) => drift(path, max, measured.get(path))),
  ...[...(base === null ? [] : list)].flatMap(([path, max]) =>
    growth(path, max, base?.get(renamed.get(path) ?? path)),
  ),
];

const reportSchema = v.object({
  diagnostics: v.array(v.object({ filename: v.string(), message: v.string() })),
});

/** 一覧も .oxlintrc.json も読まずに測る（どちらを緩めても、ここでは見える。ファイルの中の無効化のコメントは ast-grep が止める） */
export const measureComplexity = (root: string = ROOT): Exceptions => {
  const dir = mkdtempSync(join(tmpdir(), "complexity-"));
  try {
    const config = join(dir, "oxlint.json");
    writeFileSync(
      config,
      JSON.stringify({
        categories: { correctness: "off" },
        rules: { complexity: ["error", { max: LIMIT }] },
      }),
    );
    const oxlint = join(ROOT, "node_modules", ".bin", "oxlint");
    const args = ["-c", config, "--ignore-pattern", "console/src/routeTree.gen.ts"];
    const result = spawnSync(oxlint, [...args, "--format=json", "."], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error !== undefined) throw result.error;
    const worst = new Map<string, number>();
    for (const d of v.parse(reportSchema, JSON.parse(result.stdout)).diagnostics) {
      const value = Number(/has a complexity of (\d+)/u.exec(d.message)?.[1]);
      // 数を読めない知らせ（構文の誤り・oxlint の文の変更）を黙って捨てると、測れていないのに通る
      if (!Number.isInteger(value)) throw new Error(`${d.filename}: ${d.message}`);
      worst.set(d.filename, Math.max(value, worst.get(d.filename) ?? 0));
    }
    return worst;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const readExceptions = (): Exceptions =>
  parseExceptions(readFileSync(join(ROOT, LIST), "utf8"));

const git = (root: string, ...args: string[]): string => {
  const result = spawnSync(GIT, args, { cwd: root, encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} に失敗した\n${result.stderr}`);
  return result.stdout.trim();
};

const renamesSince = (root: string, base: string): Map<string, string> =>
  new Map(
    git(root, "diff", "--name-status", "-M", "--diff-filter=R", base)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [, before = "", after = ""] = line.split("\t");
        return [after, before] as const;
      }),
  );

/**
 * 土台の一覧と、土台から名前の変わったファイル。CI の check は merge commit の元、ほかは origin/main との merge-base
 * （Actions でも、PR の頭を取り出す実行では、HEAD^1 が自分の前の commit になる）
 */
export const readBase = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  root: string = ROOT,
): { list: Exceptions | null; renamed: ReadonlyMap<string, string> } => {
  const base =
    env.GITHUB_JOB === "check"
      ? git(root, "rev-parse", "--verify", "HEAD^1")
      : git(root, "merge-base", "HEAD", "origin/main");
  // 一覧を足す最初の PR の土台にだけ、一覧が無い
  const exists = git(root, "ls-tree", "--name-only", base, LIST) !== "";
  return {
    list: exists ? parseExceptions(git(root, "show", `${base}:${LIST}`)) : null,
    renamed: renamesSince(root, base),
  };
};
