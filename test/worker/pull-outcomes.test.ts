/**
 * マージした PR のその後（戻された・直しを生んだ）を、D1 の pull_outcomes に残す・割合を出す。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import pullLedger from "../../queries/pull-ledger.sql?raw";
import pullOutcomes from "../../queries/pull-outcomes.sql?raw";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { labels, merged, outcome, revision, run, spent } from "./support/pull-rows.ts";
import { clearRecords, rows } from "./support/records.ts";

const DAY = 86_400_000;
const SHA = "15abe61776fb7651148cdd48a2d766b6a0902377";

const target = (pr: number, o: { mergedAt?: number | null; sha?: string; repo?: string } = {}) =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, merged_at, merge_sha) VALUES (?, ?, ?, ?)",
  )
    .bind(o.repo ?? REPO, pr, o.mergedAt === undefined ? 1 : o.mergedAt, o.sha ?? null)
    .run();

const closed = (number: number, body: string) => ({
  event: "pull_request",
  payload: {
    action: "closed",
    repository: { full_name: REPO },
    pull_request: {
      number,
      body,
      state: "closed",
      merged: true,
      created_at: "2026-12-22T06:00:00Z",
      updated_at: "2026-12-22T07:00:00Z",
      merged_at: "2026-12-22T07:00:00Z",
      closed_at: "2026-12-22T07:00:00Z",
      merge_commit_sha: "f".repeat(40),
      user: { login: "someone" },
      head: { ref: `fix-${number}`, sha: "e".repeat(40), repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } },
    },
    sender: { login: "someone" },
  },
});

const stored = () =>
  rows<{ pr: number; kind: string; source_kind: string; source: number }>(
    "SELECT pr, kind, source_kind, source FROM pull_outcomes ORDER BY pr, kind",
  );

const reverted = { pr: 9201, kind: "reverted", source_kind: "pull", source: 9301 };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("マージした PR のその後を D1 に残す", () => {
  it("番号とマージの commit のどちらの指し方でも結び、2 回届いても増えない", async () => {
    await target(9201);
    await target(9202, { sha: SHA });
    const f = await Factory.create("live");
    const event = closed(9301, `Reverts ${REPO}#9201\nThis reverts commit ${SHA}.\n原因: #9202`);
    expect((await f.webhook(event)).status).toBe(200);
    expect((await f.webhook(event)).status).toBe(200);
    expect(await stored()).toEqual([
      reverted,
      { ...reverted, pr: 9202, kind: "caused-fix" },
      { ...reverted, pr: 9202 },
    ]);
  });

  it("D1 に無い・マージされていない・別のリポジトリの PR と、自分自身は結ばない", async () => {
    await target(9201, { mergedAt: null });
    await target(9202, { repo: "other/repo" });
    await target(9301);
    const f = await Factory.create("live");
    await f.webhook(closed(9301, "原因: #9201\n原因: #9202\n原因: #9203\n原因: #9301"));
    expect(await stored()).toEqual([]);
  });

  it("受け口が D1 に書けなくても、オーケストレーターの送り待ちから書く", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await target(9201);
    const f = await Factory.create("live");
    f.workerDbDown = true;
    expect((await f.webhook(closed(9301, "Reverts #9201"))).status).toBe(200);
    expect(error).toHaveBeenCalledWith(
      "PR のその後を D1 に書けないので、送り待ちに積みます",
      expect.anything(),
      expect.anything(),
    );
    // 同じ配送の出来事がオーケストレーターを起こすので、送り待ちはここでもう空いていることもある
    await f.advance(MIN);
    expect(await stored()).toEqual([reverted]);
  });
});

describe("マージした PR の問い合わせ", () => {
  const now = Date.now();
  const old = now - 30 * DAY;

  it("pull-outcomes.sql: 作り手・仕事・危険度・手間ごとに、14 日の内に戻された・直しを生んだ PR を 1 つずつ数える", async () => {
    await env.DB.batch([
      // 自動の PR 2 つ。1 つは戻され、同じ PR を 2 つの PR が原因と指した。マージの後のラベルは使わない
      ...[1, 2].flatMap((n) => [
        merged(n, n, old),
        revision(n, n, 1, 1),
        revision(n, n, 2, 2),
        run(n, 1, "implement"),
        run(n, 2, "fix"),
        ...labels(`a${n}`, n, "critical", old - 2),
        ...labels(`b${n}`, n, "minor", old - 1),
        ...labels(`c${n}`, n, "severe", old + 1),
      ]),
      outcome(1, "reverted", 91, old + DAY),
      outcome(1, "caused-fix", 92, old + DAY),
      outcome(1, "caused-fix", 93, old + DAY),
      // 人と進めた PR 3 つ。14 日より後の直しは数えない
      merged(3, null, old),
      merged(4, null, old),
      merged(5, null, old),
      outcome(3, "caused-fix", 94, old + DAY),
      outcome(4, "caused-fix", 95, old + 15 * DAY),
      // 分母に入れない: マージから 14 日たっていない PR・版の PR・マージしていない PR
      merged(6, null, now - DAY),
      merged(7, null, old, "release-please--branches--main"),
      env.DB.prepare("INSERT INTO pull_requests (repository, pr) VALUES (?, 8)").bind(REPO),
    ]);
    const { results } = await env.DB.prepare(pullOutcomes).all();
    expect(results).toEqual([
      {
        repository: REPO,
        driver: "auto",
        job: "implement",
        risk: "minor",
        effort: "low",
        merged: 2,
        reverted: 1,
        caused_fix: 1,
        either: 1,
        reverted_pct: 50,
        caused_fix_pct: 50,
      },
      {
        repository: REPO,
        driver: "other",
        job: null,
        risk: null,
        effort: null,
        merged: 3,
        reverted: 0,
        caused_fix: 1,
        either: 1,
        reverted_pct: 0,
        caused_fix_pct: 33.3,
      },
    ]);
  });

  it("pull-ledger.sql: PR ごとに、費用と出どころ・直しの回数・その後を並べる", async () => {
    const session = (id: string, issue: number | null, n: number | null) =>
      env.DB.prepare(
        "INSERT INTO sessions (repository, session_id, issue, run) VALUES (?, ?, ?, ?)",
      ).bind(REPO, id, issue, n);
    const opened = (id: string, pr: number) =>
      env.DB.prepare(
        "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, '題', 1)",
      ).bind(REPO, id, pr);
    await env.DB.batch([
      // Issue 1: 見立ての回（PR に積まない）も費用に足す。直しの回は 2 つの版を積んでも 1 回。
      // 見直しの回は、取られたのに記録が無い
      merged(1, 1, old),
      ...labels("l1", 1, "minor", old - 1),
      ...["refine", "implement", "fix", "rereview"].map((job, i) => run(1, i + 1, job)),
      revision(1, 1, 1, 2),
      revision(1, 1, 2, 3),
      revision(1, 1, 3, 3),
      ...[1, 2, 4].flatMap((cost, i) => [session(`r${i + 1}`, 1, i + 1), spent(`r${i + 1}`, cost)]),
      outcome(1, "reverted", 91, old + DAY),
      // Issue 2: PR 2 つで等分し、片方は人が続けた
      merged(2, 2, old - 1),
      merged(3, 2, old - 2),
      run(2, 1, "implement"),
      run(2, 2, "fix", null), // 取られなかった回は、記録が無くて当たり前
      revision(2, 2, 1, 1),
      revision(3, 2, 1, 1),
      session("r4", 2, 1),
      spent("r4", 6),
      spent("m1", 10),
      opened("m1", 3),
      // 人と進めた PR（14 日たっていない）・OTel の無い回・何にも結べない PR
      merged(4, null, now - DAY),
      spent("m2", 5),
      opened("m2", 4),
      merged(5, 5, old - 3),
      run(5, 1, "implement"),
      revision(5, 5, 1, 1),
      merged(6, null, old - 4),
      // 人と進めた PR で、トークンの記録だけがあり、費用もキャッシュの読み取りも無い
      merged(9, null, old - 5),
      spent("m3", null),
      env.DB.prepare("UPDATE otel_events SET cache_read_tokens = NULL WHERE session_id = 'm3'"),
      opened("m3", 9),
      // 逆に、費用だけがある
      merged(10, null, old - 6),
      spent("m4", 2, null),
      opened("m4", 10),
      // 出さない: 版の PR・マージしていない PR
      merged(7, null, old, "release-please--branches--main"),
      env.DB.prepare("INSERT INTO pull_requests (repository, pr) VALUES (?, 8)").bind(REPO),
    ]);
    const { results } = await env.DB.prepare(pullLedger).all();
    const row = {
      job: "implement",
      driver: "auto",
      risk: null,
      effort: null,
      fix_runs: 0,
      missing_runs: 0,
    };
    const quiet = { reverted: 0, caused_fix: 0, settled: 1 };
    const other = { ...row, ...quiet, driver: "other", job: null };
    expect(results).toMatchObject([
      { pr: 4, ...other, cost_usd: 5, tokens: 100, cost_from: "sessions", settled: 0 },
      {
        pr: 1,
        ...row,
        ...quiet,
        cost_usd: 7,
        tokens: 300,
        cached_tokens: 270,
        cost_from: "runs",
        risk: "minor",
        effort: "low",
        fix_runs: 1,
        missing_runs: 1,
        reverted: 1,
      },
      { pr: 2, ...row, ...quiet, cost_usd: 3, cost_from: "runs" },
      { pr: 3, ...row, ...quiet, cost_usd: 13, tokens: 150, cost_from: "both" },
      {
        pr: 5,
        ...row,
        ...quiet,
        cost_usd: null,
        tokens: null,
        cost_from: "no-otel",
        missing_runs: 1,
      },
      { pr: 6, ...other, cost_usd: null, tokens: null, cost_from: "unlinked" },
      { pr: 9, ...other, cost_usd: null, tokens: 10, cached_tokens: null, cost_from: "sessions" },
      { pr: 10, ...other, cost_usd: 2, tokens: null, cached_tokens: null },
    ]);
  });
});

describe("queries/pull-ledger.sql の、結んだ根拠ごとの内訳", () => {
  it("人と進めたセッションの分だけを出し、自動の回の分は入れない", async () => {
    const opened = (id: string, pr: number) =>
      env.DB.prepare(
        "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, '題', 1)",
      ).bind(REPO, id, pr);
    await env.DB.batch([
      // PR 1: 自動の回の後に、人が続けた・PR 2: 人だけ・PR 3: 自動の回だけ・PR 4: 記録が無い
      merged(1, 1, 40),
      run(1, 1, "implement"),
      revision(1, 1, 1, 1),
      env.DB.prepare(
        "INSERT INTO sessions (repository, session_id, issue, run) VALUES (?, 'r1', 1, 1), (?, 'r3', 3, 1)",
      ).bind(REPO, REPO),
      spent("r1", 3),
      spent("m1", 10),
      opened("m1", 1),
      merged(2, null, 30),
      spent("m2", 5),
      opened("m2", 2),
      merged(3, 3, 20),
      run(3, 1, "implement"),
      revision(3, 3, 1, 1),
      spent("r3", 7),
      merged(4, null, 10),
    ]);
    const { results } = await env.DB.prepare(pullLedger).all();
    const parts = (usd: number | null) => ({
      named_usd: usd,
      same_work_usd: usd,
      later_work_usd: usd,
    });
    expect(results).toMatchObject([
      { pr: 1, cost_usd: 13, cost_from: "both", ...parts(0), time_only_usd: 10 },
      { pr: 2, cost_usd: 5, cost_from: "sessions", ...parts(0), time_only_usd: 5 },
      { pr: 3, cost_usd: 7, cost_from: "runs", ...parts(null), time_only_usd: null },
      { pr: 4, cost_usd: null, cost_from: "unlinked", ...parts(null), time_only_usd: null },
    ]);
  });
});
