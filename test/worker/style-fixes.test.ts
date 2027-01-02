/** 書き方の検査だけが落ちた直しの回の、進め方ごとの比べ（queries/style-fixes.sql） */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it } from "vitest";

import styleFixes from "../../queries/style-fixes.sql?raw";
import { GATE_CHECKS } from "../../src/flow/core/rules.ts";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { MIN, nextId, run as query } from "./support/queries.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(clearRecords);
afterEach(clearRecords);

const H = 60 * MIN;
const T = Date.UTC(2027, 0, 5);
const CODESCENE = "CodeScene Code Health Review (main)";
const CODACY = "Codacy Static Code Analysis";
const SONAR = "SonarCloud Code Analysis";
const APPS = new Map(GATE_CHECKS.map((g) => [g.name, g.appSlug])).set(
  "merge-approval",
  "n-factory-orchestrator",
);

const insert = (table: string, row: Record<string, string | number | null>) =>
  env.DB.prepare(
    `INSERT INTO ${table} (repository, ${Object.keys(row).join(", ")})
     VALUES (?, ${Object.keys(row).map(() => "?")})`,
  ).bind(REPO, ...Object.values(row));

let checkId = 0;
/** 版（[Issue と PR の番号, 何番目, 積んだ回]）に付いたチェック（名前 → 結論） */
const checks = ([n = 0, seq]: number[], from: number, results: Record<string, string>, to = from) =>
  Object.entries(results).map(([name, conclusion]) =>
    insert("check_results", {
      id: ++checkId,
      pr: n,
      sha: `s${n}-${seq}`,
      name,
      app_slug: APPS.get(name) ?? "github-actions",
      conclusion,
      started_at: from,
      completed_at: to,
    }),
  );
const revision = (at: number, version: number[], results: Record<string, string>) => {
  const [n = 0, seq = 0, run = 0] = version;
  const row = { pr: n, sha: `s${n}-${seq}`, seq, issue: n, run, first_seen_at: at };
  return [insert("pr_revisions", row), ...checks(version, at, results)];
};

const spent = (session: string, usd: number, attributes: Record<string, string>) =>
  env.DB.prepare(
    `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes,
       attribute_keys, resource, resource_keys, received_at)
     VALUES (?, ?, 'claude_code.api_request', 1, ?, ?, ?, '[]', '{}', '[]', 1)`,
  ).bind(REPO, nextId(), session, usd, JSON.stringify(attributes));

/** 回（[Issue, 回]）。cost は本体とサブエージェントが半分ずつ使い、role がサブエージェントの役の記録に残る */
const run = (
  at: number,
  [issue, n]: [number, number],
  { job = "fix", outcome = "fixed", cost = 0, role = "review" } = {},
) => {
  const session = `r${issue}-${n}`;
  const agent = { pr: issue, clone: "c", kind: "agent", id: session, word: role, received_at: at };
  return [
    insert("runs", { issue, run: n, job, claimed_at: at, outcome }),
    insert("sessions", { session_id: session, issue, run: n }),
    insert("local_activities", agent),
    ...(cost > 0
      ? [spent(session, cost / 2, {}), spent(session, cost / 2, { agent_id: session })]
      : []),
  ];
};

/** 値だけを、列の順（repository・path・runs・cost_usd_avg・cost_runs・fixed・next_fix・率・rechecked・same_check・率）で */
const answer = async (sql = styleFixes) => (await query(sql)).map((row) => Object.values(row));

it("短い進め方と今までの進め方に分け、費用と、また落ちた割合を出す", async () => {
  await env.DB.batch([
    // 1: 短い。直って終わり
    ...revision(T, [1, 1, 1], { [CODESCENE]: "failure", check: "success" }),
    ...run(T + H, [1, 2], { cost: 2, role: "code" }),
    ...revision(T + 2 * H, [1, 2, 2], { [CODESCENE]: "success" }),
    // 2: 短い。同じ検査がまた落ち、次は今までの進め方の直し
    ...revision(T, [2, 1, 1], { [CODACY]: "action_required", [SONAR]: "failure" }),
    ...run(T + H, [2, 2], { cost: 1, role: "code" }),
    ...revision(T + 2 * H, [2, 2, 2], { [CODACY]: "action_required", [SONAR]: "success" }),
    ...run(T + 3 * H, [2, 3], { cost: 4 }),
    ...revision(T + 4 * H, [2, 3, 3], { [CODACY]: "success" }),
    // 3: 今までの進め方。別の検査が落ちて、次は見直し
    ...revision(T, [3, 1, 1], { [SONAR]: "failure" }),
    ...run(T + H, [3, 2], { cost: 6 }),
    ...revision(T + 2 * H, [3, 2, 2], { [SONAR]: "success", check: "failure" }),
    ...run(T + 3 * H, [3, 3], { job: "reassess" }),
    // 4: 直せずに止まった（率に入れない）。費用の記録は無い
    ...revision(T, [4, 1, 1], { [CODESCENE]: "failure" }),
    ...run(T + H, [4, 2], { outcome: "blocked" }),
    ...run(T + 2 * H, [4, 3], { job: "reassess" }),
  ]);
  expect(await answer()).toEqual([
    [REPO, "short", 2, 1.5, 2, 2, 1, 50, 2, 1, 50],
    [REPO, "usual", 3, 5, 2, 2, 1, 50, 2, 0, 0],
  ]);
});

it("ほかのチェックも落ちていた回・前の版だけが落ちていた回・直しでない回は数えない", async () => {
  await env.DB.batch([
    ...revision(T, [1, 1, 1], { [CODESCENE]: "failure", check: "failure" }),
    ...run(T + H, [1, 2]),
    ...revision(T, [2, 1, 1], { [CODESCENE]: "failure" }),
    ...revision(T + MIN, [2, 2, 1], { [CODESCENE]: "success" }),
    ...run(T + H, [2, 2]),
    ...revision(T, [3, 1, 1], { [CODESCENE]: "failure" }),
    ...run(T + H, [3, 2], { job: "reassess" }),
  ]);
  expect(await answer()).toEqual([]);
});

it("数えないチェック・回を取った後に付いた結果・流し直しの前の失敗は、理由に数えない", async () => {
  await env.DB.batch([
    ...revision(T, [1, 1, 1], { [CODESCENE]: "failure", "merge-approval": "failure" }),
    ...checks([1, 1], T, { check: "failure" }, T + 2 * H),
    ...checks([1, 1], T, { "pr-title": "failure" }),
    ...checks([1, 1], T + 1, { "pr-title": "success" }),
    ...run(T + H, [1, 2]),
  ]);
  expect(await answer()).toEqual([[REPO, "usual", 1, null, 0, 1, 0, 0, 0, 0, null]]);
});

it("period の始まりの日から、終わりの日の前までに取られた回だけを数える", async () => {
  await env.DB.batch(
    [T - 1, T, T + 24 * H - 1, T + 24 * H].flatMap((at, n) => [
      ...revision(at - H, [n + 1, 1, 1], { [CODESCENE]: "failure" }),
      ...run(at, [n + 1, 2]),
    ]),
  );
  const day = styleFixes.replace("'2000-01-01', '9999-12-31'", "'2027-01-05', '2027-01-06'");
  expect(await query(day)).toMatchObject([{ path: "usual", runs: 2 }]);
});
