/** GET /self-review: 書いた本人の自己レビューをするかを、台帳の設定と、D1 にたまった記録で答える */
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

const BOTH = { first: true, again: true };
const NEITHER = { first: false, again: false };

const answerAt = async (path: string) => {
  const response = await exports.default.fetch(`https://worker.example${path}`);
  return response.ok ? await response.json() : response.status;
};
const answerOf = (repository: string) => answerAt(`/r/${repository}/self-review`);

type Entry = { repository: string; settings: string; mode?: string };
const settle = async ({ repository, settings, mode = "live" }: Entry) => {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, 0)",
  )
    .bind(repository, mode, settings)
    .run();
  return repository;
};
const limited = (limit: unknown) => JSON.stringify({ SELF_REVIEW_LIMIT: limit });

type Row = { pr: number; name?: string; verdict?: string; head?: string; at?: number };
const keep = (repository: string, rows: Row[]) =>
  env.DB.batch(
    rows.map(({ pr, name = "self-review", verdict = "stop", head = "a", at = 1 }) =>
      env.DB.prepare(
        `INSERT INTO local_findings (repository, pr, clone, kind, name, verdict, head, output, at, received_at)
         VALUES (?, ?, ?, 'review', ?, ?, ?, '', ?, 0)`,
      ).bind(repository, pr, "c1", name, verdict, head, at),
    ),
  );
/** 自己レビューとレビュー役の両方が差し戻した、最初の 1 回の組 */
const pair = (pr: number): Row[] => [
  { pr, at: pr * 10 },
  { pr, at: pr * 10 + 1, name: "prereview" },
];

afterEach(() =>
  env.DB.batch(
    ["repositories", "local_findings"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  ),
);

it.each([
  ["設定が無い", "{}", NEITHER],
  ["0", limited("0"), NEITHER],
  ["読めない値", limited("ten"), NEITHER],
  ["文字列でない値", limited(10), NEITHER],
  ["壊れた設定", "{", NEITHER],
  ["回数", limited("10"), BOTH],
])("台帳の設定が %s（%s）のときの答え", async (_name, settings, expected) => {
  expect(await answerOf(await settle({ repository: "owner/one", settings }))).toEqual(expected);
});

it("止めたリポジトリと、行の無い環境変数のリポジトリはしない。台帳に無いリポジトリは 404", async () => {
  expect(
    await answerOf(
      await settle({ repository: "owner/one", settings: limited("10"), mode: "paused" }),
    ),
  ).toEqual(NEITHER);
  expect(await answerAt("/self-review")).toEqual(NEITHER);
  expect(await answerOf("owner/unknown")).toBe(404);
});

it("回数が設定の値に達するとやめ、0 に戻してもしない。ほかのリポジトリの回数には入れない", async () => {
  const one = await settle({ repository: "owner/one", settings: limited("2") });
  const two = await settle({ repository: "owner/two", settings: limited("2") });
  await keep(one, [{ pr: 1 }]);
  expect(await answerOf(one)).toEqual(BOTH);
  await keep(one, [{ pr: 2, at: 2 }]);
  expect(await answerOf(one)).toEqual(NEITHER);
  expect(await answerOf(two)).toEqual(BOTH);
  await settle({ repository: one, settings: limited("0") });
  expect(await answerOf(one)).toEqual(NEITHER);
});

it("差し戻しが 30 件たまった側だけをやめ、設定の無いほかのリポジトリはしないまま", async () => {
  const one = await settle({ repository: "owner/one", settings: limited("380") });
  const other = await settle({ repository: "owner/other", settings: "{}" });
  const prs = Array.from({ length: 30 }, (_, i) => i + 1);
  await keep(one, prs.slice(1).flatMap(pair));
  expect(await answerOf(one)).toEqual(BOTH);
  await keep(one, pair(1));
  expect(await answerOf(one)).toEqual({ first: false, again: true });
  expect(await answerOf(other)).toEqual(NEITHER);
});

it("PR を作り直して 2 つの PR に載った記録は、1 組にまとめる", async () => {
  const one = await settle({ repository: "owner/one", settings: limited("380") });
  const copied = pair(1).flatMap((row) => [row, { ...row, pr: 101 }]);
  await keep(one, [...copied, ...Array.from({ length: 28 }, (_, i) => pair(i + 2)).flat()]);
  expect(await answerOf(one)).toEqual(BOTH);
  await keep(one, pair(50));
  expect(await answerOf(one)).toEqual({ first: false, again: true });
});
