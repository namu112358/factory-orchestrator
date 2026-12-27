/**
 * 複雑度（oxlint の complexity）の上限を超えてよいファイルの一覧（.oxlint-complexity.json）を、今のコードの値に合わせる。
 * main より増えたかは src/dispatch/approval-check.ts が見る（取り消しと急ぎの直しは、持ち主の Approve で通すため）。
 *
 * .oxlintrc.json が一覧を設定として読むので、複雑度の例外のほかに何か書けると、どの規則でも外せてしまう。
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as v from "valibot";

const ROOT = resolve(import.meta.dirname, "..");
const LIST = ".oxlint-complexity.json";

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

const drift = (path: string, max: number, value: number | undefined): string[] => {
  if (value === undefined) return [`${path}: もう例外が要らない。${LIST} から消す`];
  // 上がったときに「一覧の値を直す」と出すと、値を上げて、持ち主の Approve を待たせる
  if (value > max) return [`${path}: 複雑度 ${value}。${max} 以下に分ける`];
  return value === max ? [] : [`${path}: 複雑度は ${value} に減った。${LIST} の ${max} を下げる`];
};

/** 一覧と、測った値の食い違い */
export const problemsOf = (list: Exceptions, measured: Exceptions): string[] => [
  ...[...measured]
    .filter(([path]) => !list.has(path))
    .map(([path, value]) => `${path}: 複雑度 ${value}。${LIMIT} 以下に分ける`),
  ...[...list].flatMap(([path, max]) => drift(path, max, measured.get(path))),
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
