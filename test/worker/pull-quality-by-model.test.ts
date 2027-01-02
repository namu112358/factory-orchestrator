/**
 * モデルごとの、自動の回が作った PR の通過率と突き返し率（queries/pull-quality-by-model.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import pullLedger from "../../queries/pull-ledger.sql?raw";
import pullQuality from "../../queries/pull-quality-by-model.sql?raw";
import pullStages from "../../queries/pull-stages.sql?raw";
import type { Job } from "../../src/flow/core/types.ts";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { labels, outcome, revision, run } from "./support/pull-rows.ts";
import { MIN, nextId, run as query } from "./support/queries.ts";
import { clearRecords } from "./support/records.ts";

const DAY = 86_400_000;
const NOW = Math.floor(Date.now() / MIN) * MIN;
/** pull-stages.sql は 14 日の内に動いた PR だけを出すので、答えを比べる行はその中に置く */
const RECENT = NOW - 2 * DAY;
const OLD = NOW - 30 * DAY;
const BIG = "model-big";
const SMALL = "model-small";

const mondayOf = (at: number) =>
  new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);

beforeEach(clearRecords);
afterEach(clearRecords);

const insert = (table: string, row: Record<string, string | number | null>) =>
  env.DB.prepare(
    `INSERT INTO ${table} (${Object.keys(row).join(", ")})
     VALUES (${Object.keys(row).map(() => "?")})`,
  ).bind(...Object.values(row));

let checkId = 0;
/** PR の版（[PR, 何番目の版]）に付いたチェックの結果（名前 → 結論） */
const checks = ([pr, seq]: [number, number], results: Record<string, string>) =>
  Object.entries(results).map(([name, conclusion]) =>
    insert("check_results", {
      repository: REPO,
      id: ++checkId,
      pr,
      sha: `s${seq}`,
      name,
      conclusion,
      started_at: RECENT,
      completed_at: RECENT + MIN,
    }),
  );

/** 取られた回（[Issue, 回]）と、そのセッション。費用は [モデル, 米ドル, サブエージェントか] */
const claimed = (
  [issue, n]: [number, number],
  job: Job,
  costs: [string, number, boolean?][],
  at = RECENT,
) => {
  const session = `r${issue}-${n}`;
  return [
    run(issue, n, job, at),
    insert("routine_claims", {
      repository: REPO,
      id: nextId(),
      issue,
      run: n,
      claimed: 1,
      session_id: session,
      received_at: at,
    }),
    ...(costs.length > 0
      ? [
          insert("sessions", { repository: REPO, session_id: session, issue, run: n }),
          ...costs.map(([model, usd, sub]) =>
            insert("otel_events", {
              repository: REPO,
              id: nextId(),
              received_at: 1,
              session_id: session,
              at: RECENT,
              name: "claude_code.api_request",
              model,
              cost_usd: usd,
              resource: "{}",
              resource_keys: "[]",
              attributes: "{}",
              attribute_keys: sub ? '["agent_id"]' : "[]",
            }),
          ),
        ]
      : []),
  ];
};

const pull = (
  pr: number,
  end: { merged?: number; closed?: number },
  o: { opened?: number; issue?: number; head?: string } = {},
) =>
  insert("pull_requests", {
    repository: REPO,
    pr,
    issue: o.issue ?? pr,
    head_ref: o.head ?? `claude/issue-${o.issue ?? pr}`,
    opened_at: o.opened ?? RECENT,
    merged_at: end.merged ?? null,
    closed_at: end.merged ?? end.closed ?? null,
  });

/** 回（[Issue, 回]）の終わりの知らせと、push の前のレビューの [回数, 差し戻し] */
const done = ([issue, n]: [number, number], [rounds, rejections]: [number | null, number | null]) =>
  insert("routine_dones", {
    repository: REPO,
    id: nextId(),
    issue,
    run: n,
    outcome: rejections === 3 ? "blocked" : "pr-created",
    result: "accepted",
    received_at: RECENT,
    prereview_rounds: rounds,
    prereview_rejections: rejections,
  });

type Row = Record<string, string | number | null>;
const quality = () => query<Row>(pullQuality);
const sum = (rows: Row[], key: string) => rows.reduce((n, row) => n + Number(row[key]), 0);

/** 大きいモデルの PR 1〜4 と、小さいモデルの PR 5・6。どれも手間は low */
const twoModels = () => [
  ...[1, 2, 3, 4, 5, 6].flatMap((n) => labels(`l${n}`, n, "minor", RECENT - 1)),
  // PR 1: 1 度の差し戻しの後に push し、突き返されずにマージ。60 分・3 ドル
  pull(1, { merged: RECENT + 60 * MIN }),
  ...claimed([1, 1], "implement", [
    [BIG, 2],
    [SMALL, 1, true],
  ]),
  revision(1, 1, 1, 1),
  ...checks([1, 1], { check: "success", "pullfrog-approval": "success" }),
  done([1, 1], [2, 1]),
  // PR 2: CI とレビューに突き返され、小さいモデルの回が直してマージし、後で戻された。120 分・6 ドル
  pull(2, { merged: RECENT + 120 * MIN }),
  ...claimed([2, 1], "implement", [[BIG, 4]]),
  ...claimed([2, 2], "fix", [[SMALL, 2]], RECENT + 60 * MIN),
  revision(2, 2, 1, 1),
  revision(2, 2, 2, 2),
  ...checks([2, 1], { check: "failure", "pullfrog-approval": "failure" }),
  ...checks([2, 2], { check: "success" }),
  done([2, 1], [1, 0]),
  done([2, 2], [1, 0]),
  outcome(2, "reverted", 91, RECENT + DAY),
  // PR 3: SonarQube Cloud に突き返されて閉じた
  pull(3, { closed: RECENT + 30 * MIN }),
  ...claimed([3, 1], "implement", [[BIG, 8]]),
  revision(3, 3, 1, 1),
  ...checks([3, 1], { check: "success", "SonarCloud Code Analysis": "failure" }),
  // PR 4: まだ開いている
  pull(4, {}),
  ...claimed([4, 1], "implement", [[BIG, 16]]),
  revision(4, 4, 1, 1),
  ...checks([4, 1], { check: "success" }),
  // PR 5: 突き返されずにマージし、直しの原因と指された。30 分・0.5 ドル
  pull(5, { merged: RECENT + 30 * MIN }),
  ...claimed([5, 1], "implement", [[SMALL, 0.5]]),
  revision(5, 5, 1, 1),
  ...checks([5, 1], { check: "success" }),
  done([5, 1], [3, 2]),
  outcome(5, "caused-fix", 92, RECENT + DAY),
  // PR 6: CI に 2 度突き返されてからマージ。90 分・1.5 ドル
  pull(6, { merged: RECENT + 90 * MIN }),
  ...claimed([6, 1], "implement", [[SMALL, 1]]),
  ...claimed([6, 2], "fix", [[SMALL, 0.5]], RECENT + 40 * MIN),
  revision(6, 6, 1, 1),
  revision(6, 6, 2, 2),
  ...checks([6, 1], { check: "failure" }),
  ...checks([6, 2], { check: "failure" }),
];

describe("queries/pull-quality-by-model.sql", () => {
  it("2 つのモデルの数・率・費用・時間を、別の行にまとめる", async () => {
    await env.DB.batch(twoModels());
    const group = { repository: REPO, week: mondayOf(RECENT), effort: "low" };
    expect(await quality()).toEqual([
      {
        ...group,
        model: BIG,
        code_model: null,
        prs: 4,
        merged: 2,
        closed: 1,
        open: 1,
        first_pass: 1,
        ended_checked: 3,
        first_pass_pct: 33.3,
        prereview_rejections: 1,
        prereview_rounds: 4,
        prereview_rejected_pct: 25,
        stopped: 2,
        checked: 4,
        stopped_pct: 50,
        fix_runs: 1,
        reverted: 1,
        caused_fix: 0,
        settled: 0,
        cost_usd_median: 4.5,
        cost_prs: 2,
        cost_partial_prs: 0,
        lead_minutes_median: 90,
        lead_prs: 2,
      },
      {
        ...group,
        model: SMALL,
        code_model: null,
        prs: 2,
        merged: 2,
        closed: 0,
        open: 0,
        first_pass: 1,
        ended_checked: 2,
        first_pass_pct: 50,
        prereview_rejections: 2,
        prereview_rounds: 3,
        prereview_rejected_pct: 66.7,
        stopped: 1,
        checked: 2,
        stopped_pct: 50,
        fix_runs: 1,
        reverted: 0,
        caused_fix: 1,
        settled: 0,
        cost_usd_median: 1,
        cost_prs: 2,
        cost_partial_prs: 0,
        lead_minutes_median: 60,
        lead_prs: 2,
      },
    ]);
  });

  it("突き返し・直しの回・戻された数・費用が、pull-stages.sql と pull-ledger.sql の答えと合う", async () => {
    await env.DB.batch(twoModels());
    const rows = await quality();
    const stages = await query<Row>(pullStages);
    const ledger = await query<Row>(pullLedger);
    const stops = ["ci_stops", "pullfrog_stops", "sonar_stops"];
    expect(stages).toHaveLength(6);
    expect(sum(rows, "stopped")).toBe(
      stages.filter((row) => stops.some((key) => Number(row[key]) > 0)).length,
    );
    expect(sum(rows, "merged")).toBe(ledger.length);
    for (const key of ["fix_runs", "reverted", "caused_fix"]) {
      expect(sum(rows, key), key).toBe(sum(ledger, key));
    }
    const costs = ledger.filter(({ pr }) => pr === 5 || pr === 6);
    expect(rows[1]?.["cost_usd_median"]).toBe(sum(costs, "cost_usd") / 2);
  });

  it("本体のモデルは、呼んだ回数でなく費用で選び、サブエージェントと直しの回を見ない", async () => {
    await env.DB.batch([
      pull(1, {}),
      ...claimed([1, 1], "implement", [
        [SMALL, 0.1],
        [SMALL, 0.1],
        [SMALL, 0.1],
        [BIG, 1],
        [SMALL, 50, true],
      ]),
      ...claimed([1, 2], "fix", [[SMALL, 50]]),
      revision(1, 1, 1, 1),
      revision(1, 1, 2, 2),
    ]);
    expect(await quality()).toMatchObject([{ model: BIG, prs: 1, fix_runs: 1 }]);
  });
});

describe("queries/pull-quality-by-model.sql: 入れる PR と、行の分け方", () => {
  it("分母が 0 の率と値の無い中央値は NULL にし、記録の無い PR も行に残す", async () => {
    await env.DB.batch([
      // チェックの名前が違うリポジトリの PR は、通ったと数えない
      pull(1, { merged: RECENT + MIN }),
      run(1, 1, "implement", null),
      revision(1, 1, 1, 1),
      ...checks([1, 1], { build: "failure" }),
    ]);
    expect(await quality()).toMatchObject([
      {
        model: null,
        effort: null,
        prs: 1,
        merged: 1,
        first_pass: 0,
        ended_checked: 0,
        first_pass_pct: null,
        prereview_rounds: 0,
        prereview_rejected_pct: null,
        checked: 0,
        stopped_pct: null,
        cost_usd_median: null,
        cost_prs: 0,
        lead_minutes_median: null,
        lead_prs: 0,
      },
    ]);
  });

  it("人と進めた PR と、版・依存の更新・マージの列の PR を入れない", async () => {
    const others = ["release-please--branches--main", "dependabot/npm/x", "mergify/merge-queue/x"];
    await env.DB.batch([
      pull(1, { merged: RECENT + MIN }, { head: "feat/a" }), // 回が 1 つも積んでいない
      revision(1, 1, 1, null),
      pull(2, { merged: RECENT + MIN }, { head: "feat/b" }), // 直しの回だけが積んだ
      ...claimed([2, 1], "fix", [[BIG, 1]]),
      revision(2, 2, 1, null),
      revision(2, 2, 2, 1),
      ...others.flatMap((head, i) => [
        pull(i + 3, { merged: RECENT + MIN }, { head }),
        ...claimed([i + 3, 1], "implement", [[BIG, 1]]),
        revision(i + 3, i + 3, 1, 1),
      ]),
      pull(9, { merged: RECENT + MIN }), // 見直しの回が作った
      ...claimed([9, 1], "reassess", [[BIG, 1]]),
      revision(9, 9, 1, 1),
    ]);
    expect(await quality()).toMatchObject([{ model: BIG, prs: 1, cost_usd_median: 1 }]);
  });

  it("手間と週の違う PR を、別の行にする", async () => {
    await env.DB.batch([
      ...[OLD, RECENT, RECENT].flatMap((opened, i) => [
        pull(i + 1, { merged: opened + MIN }, { opened }),
        ...claimed([i + 1, 1], "implement", [[BIG, 1]], opened),
        revision(i + 1, i + 1, 1, 1),
      ]),
      ...labels("a", 1, "minor", OLD - 1),
      ...labels("b", 2, "minor", RECENT - 1),
      ...labels("c", 3, "minor", RECENT - 1),
      env.DB.prepare("UPDATE tasks SET difficulty = 'effort:high' WHERE issue = 3"),
      // 終わりより後に付いたラベルは使わない
      ...labels("d", 3, "minor", RECENT + DAY),
      // 14 日より後に指されたものは数えない
      outcome(1, "reverted", 91, OLD + 15 * DAY),
    ]);
    const [recent, old] = [mondayOf(RECENT), mondayOf(OLD)];
    expect(await quality()).toMatchObject([
      { week: recent, effort: "high", prs: 1, settled: 0 },
      { week: recent, effort: "low", prs: 1, settled: 0 },
      { week: old, effort: "low", prs: 1, settled: 1, reverted: 0 },
    ]);
  });
});

/** 役かコマンドの記録（local_activities）と、それを結ぶ OTel の行 */
const activity = (
  session: string,
  kind: "agent" | "bash",
  word: string,
  [model, usd]: [string | null, number | null] = [null, null],
) => {
  const id = nextId();
  return [
    insert("local_activities", {
      repository: REPO,
      pr: 1,
      clone: "c",
      kind,
      id,
      word,
      received_at: 1,
    }),
    insert("otel_events", {
      repository: REPO,
      id: nextId(),
      received_at: 1,
      session_id: session,
      at: RECENT,
      name: kind === "agent" ? "claude_code.api_request" : "claude_code.tool_result",
      model,
      cost_usd: usd,
      resource: "{}",
      resource_keys: "[]",
      attributes: JSON.stringify(kind === "agent" ? { agent_id: id } : { tool_use_id: id }),
      attribute_keys: kind === "agent" ? '["agent_id"]' : '["tool_use_id"]',
    }),
  ];
};

describe("queries/pull-quality-by-model.sql: コードを書いた役のモデル", () => {
  const made = (pr: number) => [
    pull(pr, { merged: RECENT + pr * MIN }),
    ...claimed([pr, 1], "implement", [[BIG, pr]]),
    revision(pr, pr, 1, 1),
  ];

  it("軽いモデルが書いた PR・本体が書いた PR・役の記録が無い PR を、別の行にする", async () => {
    await env.DB.batch([
      ...[1, 2, 3, 4, 5].flatMap(made),
      // PR 1・2: コードを書く役が動いた。ほかの役の費用のほうが高くても、書いた役のモデルにする
      ...activity("r1-1", "agent", "code", [SMALL, 0.1]),
      ...activity("r1-1", "agent", "review", [BIG, 9]),
      ...activity("r2-1", "agent", "code", [SMALL, 0.1]),
      // PR 3: レビュー役だけ。PR 4: コマンドの記録だけ
      ...activity("r3-1", "agent", "review", [BIG, 9]),
      ...activity("r4-1", "bash", "test"),
      // PR 5: 記録が無い
    ]);
    const rows = await quality();
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: BIG,
          code_model: SMALL,
          prs: 2,
          lead_minutes_median: 1.5,
        }),
        expect.objectContaining({
          model: BIG,
          code_model: "main",
          prs: 2,
          lead_minutes_median: 3.5,
        }),
        expect.objectContaining({ model: BIG, code_model: null, prs: 1, lead_minutes_median: 5 }),
      ]),
    );
  });

  it("直しの回で動いた、コードを書く役は見ない", async () => {
    await env.DB.batch([
      ...made(1),
      ...claimed([1, 2], "fix", [[BIG, 1]]),
      revision(1, 1, 2, 2),
      ...activity("r1-1", "bash", "test"),
      ...activity("r1-2", "agent", "code", [SMALL, 1]),
    ]);
    expect(await quality()).toMatchObject([{ model: BIG, code_model: "main", prs: 1 }]);
  });
});

describe("queries/pull-quality-by-model.sql: 回と Issue の結び方", () => {
  it("積まずに終えた回のレビューを、次に積まれた PR、無ければ直前の PR に入れる", async () => {
    await env.DB.batch([
      pull(1, { closed: RECENT + MIN }, { issue: 7 }),
      pull(2, { merged: RECENT + MIN }, { issue: 7 }),
      ...claimed([7, 1], "implement", [[BIG, 1]]),
      ...claimed([7, 2], "implement", [[SMALL, 1]]),
      ...claimed([7, 3], "implement", [[SMALL, 1]]),
      ...claimed([7, 4], "fix", [[BIG, 1]]),
      revision(1, 7, 1, 1),
      revision(2, 7, 1, 3),
      done([7, 1], [1, 0]),
      done([7, 2], [3, 3]), // 積まずに止まった → 次の PR 2
      done([7, 3], [2, 1]),
      done([7, 4], [3, 3]), // 次が無い → 直前の PR 2
      done([7, 5], [5, null]), // 差し戻しの数が届いていない
      insert("routine_dones", {
        repository: REPO,
        id: nextId(),
        issue: 7,
        run: 3,
        outcome: "failed",
        result: "conflict",
        received_at: RECENT,
        prereview_rounds: 9,
        prereview_rejections: 9,
      }),
    ]);
    expect(await quality()).toMatchObject([
      { model: BIG, prereview_rejections: 0, prereview_rounds: 1, prereview_rejected_pct: 0 },
      { model: SMALL, prereview_rejections: 7, prereview_rounds: 8, prereview_rejected_pct: 87.5 },
    ]);
  });

  it("費用は、同じ Issue からマージした PR で等分し、記録の無い回のある PR を数える", async () => {
    await env.DB.batch([
      pull(1, { merged: RECENT + MIN }, { issue: 7 }),
      pull(2, { merged: RECENT + MIN }, { issue: 7 }),
      ...claimed([7, 1], "refine", [[SMALL, 2]]),
      ...claimed([7, 2], "implement", [[BIG, 4]]),
      ...claimed([7, 3], "rereview", []), // 取られたのに OTel の記録が無い
      revision(1, 7, 1, 2),
      revision(2, 7, 1, 2),
    ]);
    expect(await quality()).toMatchObject([
      { model: BIG, prs: 2, cost_usd_median: 3, cost_prs: 2, cost_partial_prs: 2 },
    ]);
  });
});
