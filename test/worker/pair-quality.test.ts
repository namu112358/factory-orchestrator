// 2 体で実装した PR と 1 体の PR の、費用・直しの回数・戻された数（queries/pair-quality.sql）
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import pairQuality from "../../queries/pair-quality.sql?raw";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { labels, outcome, revision, run, spent } from "./support/pull-rows.ts";
import { run as query } from "./support/queries.ts";
import { clearRecords } from "./support/records.ts";

const DAY = 86_400_000;
const NOW = Date.now();

beforeEach(clearRecords);

type Made = { opened?: number; merged?: number; result?: string; job?: string; head?: string };

/** Issue の回 1 が積み、手間が low の PR（PR と Issue は同じ番号） */
const pull = (pr: number, o: Made = {}) => [
  env.DB.prepare(
    `INSERT INTO pull_requests (repository, pr, issue, head_ref, opened_at, merged_at, closed_at)
     VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?5)`,
  ).bind(REPO, pr, o.head ?? `claude/issue-${pr}`, o.opened ?? NOW - 2 * DAY, o.merged ?? null),
  ...labels(`l${pr}`, pr, "minor", NOW - 60 * DAY),
  run(pr, 1, o.job ?? "implement"),
  revision(pr, pr, 1, 1),
  ...(o.result === undefined
    ? []
    : [
        env.DB.prepare(
          "INSERT INTO pair_runs (repository, issue, run, result, received_at) VALUES (?, ?, 1, ?, 1)",
        ).bind(REPO, pr, o.result),
      ]),
];

/** 回のセッションと費用（米ドル） */
const cost = (issue: number, n: number, usd: number) => [
  env.DB.prepare(
    "INSERT INTO sessions (repository, session_id, issue, run) VALUES (?, ?, ?, ?)",
  ).bind(REPO, `s${issue}-${n}`, issue, n),
  spent(`s${issue}-${n}`, usd),
];

/** 直しの回 2 が、版を 1 つ足す */
const fixed = (pr: number) => [run(pr, 2, "fix"), revision(pr, pr, 2, 2)];

const quality = () => query(pairQuality);

describe("queries/pair-quality.sql", () => {
  it("2 体と 1 体の PR を分けて、費用・直しの回数・戻された数を出す。結果を読めなかった PR は件数だけを出す", async () => {
    const merged = NOW - DAY;
    await env.DB.batch([
      // 2 体: 4 ドルと、直しの回を足して 8 ドル。1 つは開いたまま
      ...pull(1, { opened: NOW - 3 * DAY, merged, result: "picked" }),
      ...cost(1, 1, 4),
      ...pull(2, { merged, result: "picked" }),
      ...cost(2, 1, 6),
      ...fixed(2),
      ...cost(2, 2, 2),
      outcome(2, "caused-fix", 90, NOW),
      ...pull(3, { result: "picked" }),
      ...pull(4, { merged, result: "one-failed" }),
      // 1 体: 1 ドルと、費用の分からないもの
      ...pull(5, { merged }),
      ...cost(5, 1, 1),
      ...fixed(5),
      outcome(5, "reverted", 91, NOW),
      ...pull(6, { merged }),
      ...pull(7, { merged, result: "unreadable" }),
      ...cost(7, 1, 9),
      ...fixed(7),
    ]);
    const rows = (await quality()).map((row) => Object.values(row).map(String).join(" "));
    // effort・result・prs・merged・settled・cost_usd_median・cost_prs・fix_runs・reverted・caused_fix
    expect(rows).toEqual([
      `${REPO} low one-failed 1 1 0 null 0 0 0 0`,
      `${REPO} low picked 3 2 0 6 2 1 0 1`,
      `${REPO} low unreadable 1 null null null null null null null`,
      `${REPO} low null 2 2 0 1 1 1 1 0`,
    ]);
  });

  it("1 体の側は、最初の 2 体の PR（読めないものを除く）より後に開いたものだけにする。2 体が無ければ全部出す", async () => {
    await env.DB.batch([...pull(1, { opened: NOW - 9 * DAY }), ...pull(2)]);
    await env.DB.batch(pull(4, { opened: NOW - 8 * DAY, result: "unreadable" }));
    const counts = async () => (await quality()).map((row) => `${row["result"]} ${row["prs"]}`);
    expect(await counts()).toEqual(["unreadable 1", "null 2"]);
    await env.DB.batch(pull(3, { opened: NOW - 5 * DAY, result: "picked" }));
    expect(await counts()).toEqual(["picked 1", "unreadable 1", "null 1"]);
  });

  it("作り直しの PR と版の PR を入れず、手間の違う PR と、マージから 14 日の後の戻しを分ける", async () => {
    await env.DB.batch([
      ...pull(1, { merged: NOW - 20 * DAY }),
      outcome(1, "reverted", 90, NOW - 5 * DAY),
      ...pull(2, { job: "reassess" }),
      ...pull(3, { head: "release-please--branches--main" }),
      ...pull(4),
      env.DB.prepare("UPDATE tasks SET difficulty = 'effort:high' WHERE issue = 4"),
    ]);
    expect(await quality()).toMatchObject([
      { effort: "high", prs: 1, merged: 0, settled: 0 },
      { effort: "low", prs: 1, merged: 1, settled: 1, reverted: 0 },
    ]);
  });
});
