/**
 * 管理画面の「自動化の成績」の API（src/console/activity-api.ts）。リポジトリとログイン名はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import pullKpi from "../../queries/pull-kpi.sql?raw";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const ACTIVITY = "/api/accounts/acme/activity";
const HIDDEN = "Acme/Second";
const HOUR = 3_600_000;
const LENGTHS = [6, 24, 168];
/** 記録の綴りは、台帳の行（REPOSITORY）とも、記録どうしでも違う */
const FACTS = REPOSITORY.toUpperCase();
const RUNS = REPOSITORY.toLowerCase();

const clean = () =>
  env.DB.batch([
    ...["pull_facts", "runs", "pr_revisions"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
    env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN),
  ]);

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await clean();
});

const fact = (pr: number, mergedAt: number, byPerson = 0, repository = FACTS) =>
  env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, review_failed, sonar_failed,
       returned) VALUES (?, ?, ?, ?, 0, 0, 0)`,
  ).bind(repository, pr, mergedAt, byPerson);

type Run = { issue: number; run?: number; job?: string; firedAt?: number | null };
const run = ({ issue, run: n = 1, job = "implement", firedAt = null }: Run, repository = RUNS) =>
  env.DB.prepare(
    "INSERT INTO runs (repository, issue, run, job, requested_at, fired_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(repository, issue, n, job, (firedAt ?? NOW) - HOUR, firedAt);

const revision = (pr: number, seq: number, byRun: number | null, repository = RUNS) =>
  env.DB.prepare(
    `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
     VALUES (?1, ?2, ?3, ?3, ?2, ?4, 1)`,
  ).bind(repository, pr, seq, byRun);

type Ratio = { rate: number | null; count: number; total: number };
type Counted = { current: number; previous: number; trend: number[] };
type Rate = { current: Ratio; previous: Ratio };
type Body = {
  repository: string;
  fires: Counted;
  auto_merges: Counted;
  auto_merge_rate: Rate;
  unattended_rate: Rate;
};

const pathOf = (query: Record<string, string>) =>
  `${ACTIVITY}?${new URLSearchParams(query).toString()}`;
const ask = async (code: string, query: Record<string, string>) =>
  call(pathOf(query), await signIn(code));
const read = async (hours: number) => {
  const response = await ask("code-a", { repository: "acme/APP", hours: String(hours) });
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
};

it("期間の端の記録を、今と前のどちらか 1 つだけに数える", async () => {
  for (const hours of LENGTHS) {
    const length = hours * HOUR;
    // 前の期間の手前・頭、今の期間の手前・頭・終わりの手前、今（まだ終わっていない）
    const times = [
      NOW - 2 * length - 1,
      NOW - 2 * length,
      NOW - length - 1,
      NOW - length,
      NOW - 1,
      NOW,
    ];
    await env.DB.batch(
      times.flatMap((at, i) => [fact(i + 1, at), run({ issue: i + 1, firedAt: at })]),
    );
    const { fires, auto_merges, auto_merge_rate } = await read(hours);
    const trend = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    expect(fires, `${hours}`).toEqual({ current: 2, previous: 2, trend });
    expect(auto_merges, `${hours}`).toEqual({ current: 2, previous: 2, trend });
    expect(auto_merge_rate.previous.total).toBe(2);
    await clean();
  }
});

it("仕事の種類によらず起動の通った回だけを数え、ほかのリポジトリの記録は数えない", async () => {
  await env.DB.batch([
    run({ issue: 1, job: "refine", firedAt: NOW - HOUR }),
    run({ issue: 1, run: 2, job: "fix", firedAt: NOW - HOUR }),
    run({ issue: 2 }),
    run({ issue: 3, firedAt: NOW - HOUR }, "other/tool"),
    fact(1, NOW - HOUR, 0, "other/tool"),
  ]);
  const body = await read(6);
  expect(body.repository).toBe(REPOSITORY);
  expect(body.fires.current).toBe(2);
  expect(body.auto_merges.current).toBe(0);
});

it("マージが 1 件も無い期間の率は、0% でなく null", async () => {
  await fact(1, NOW - 7 * HOUR, 1).run();
  const { auto_merge_rate, unattended_rate } = await read(6);
  const none = { rate: null, count: 0, total: 0 };
  const zero = { rate: 0, count: 0, total: 1 };
  expect(auto_merge_rate).toEqual({ current: none, previous: zero });
  expect(unattended_rate).toEqual({ current: none, previous: zero });
});

it("自動マージと自動実装の数が、queries/pull-kpi.sql の答えと一致する", async () => {
  const at = NOW - HOUR;
  await env.DB.batch([
    fact(1, at), // 回が作り、別の回が直した
    run({ issue: 1 }),
    run({ issue: 1, run: 2, job: "fix" }),
    revision(1, 1, 1),
    revision(1, 2, 2),
    fact(2, at, 1), // 人が作り、回が直しただけ
    run({ issue: 2, job: "fix" }),
    revision(2, 1, null),
    revision(2, 2, 1),
    fact(3, at), // 作り直しの回
    run({ issue: 3, job: "reassess" }),
    revision(3, 1, 1),
    fact(4, at), // 記録の無い PR
    fact(5, at), // 先の commit は、綴りの違う別の行にある
    run({ issue: 5, job: "fix" }, FACTS),
    revision(5, 1, 1, FACTS),
    run({ issue: 5, run: 2 }),
    revision(5, 2, 2),
    fact(6, at, 1), // 回の行が無い
    revision(6, 1, 1),
    fact(7, at, 0, RUNS), // 事実の綴りも混ざる
    run({ issue: 7 }),
    revision(7, 1, 1),
  ]);
  const kpi = await env.DB.prepare(pullKpi).all<{ auto: number; unattended: number }>();
  const count = (name: "auto" | "unattended") => kpi.results.filter((r) => r[name] === 1).length;
  expect([kpi.results.length, count("auto"), count("unattended")]).toEqual([7, 5, 3]);
  const { auto_merge_rate, unattended_rate } = await read(24);
  expect(auto_merge_rate.current).toEqual({ rate: 5 / 7, count: count("auto"), total: 7 });
  expect(unattended_rate.current).toEqual({ rate: 3 / 7, count: count("unattended"), total: 7 });
});

it("GitHub で見られないリポジトリは、台帳に無いリポジトリと同じ答えにする", async () => {
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
  )
    .bind(HIDDEN)
    .run();
  expect((await ask("code-a", { repository: HIDDEN, hours: "6" })).status).toBe(200);
  const answers = await Promise.all(
    [HIDDEN, "Acme/missing"].map(async (repository) => {
      const response = await ask("code-external", { repository, hours: "6" });
      return [response.status, await response.text()];
    }),
  );
  expect(answers[0]).toEqual(answers[1]);
  expect(answers[0]?.[0]).toBe(400);
});

it("決めた長さのほかの期間・名指しの無い要求・書き込みは断る", async () => {
  for (const hours of ["7", "", "06", "6.0"]) {
    expect((await ask("code-a", { repository: REPOSITORY, hours })).status, hours).toBe(400);
  }
  expect((await ask("code-a", { repository: REPOSITORY })).status).toBe(400);
  expect((await ask("code-a", { hours: "6" })).status).toBe(400);
  const who = await signIn("code-a");
  expect((await call(ACTIVITY, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
