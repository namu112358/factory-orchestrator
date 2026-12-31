/**
 * PR ごとの段階の時間と費用（queries/pull-stages.sql）と、1 つの PR の出来事（queries/pull-timeline.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import pullStages from "../../queries/pull-stages.sql?raw";
import pullTimeline from "../../queries/pull-timeline.sql?raw";
import { MIN, run } from "./support/queries.ts";

const REPOSITORY = "owner/repo";
/** 問い合わせは、今から 14 日の内に動いた PR だけを読む */
const START = Math.floor(Date.now() / MIN) * MIN - 120 * MIN;
const at = (minutes: number) => START + minutes * MIN;

const TABLES = [
  "pull_requests",
  "pull_facts",
  "pr_revisions",
  "check_results",
  "github_events",
  "runs",
  "routine_claims",
  "session_pulls",
  "session_works",
  "otel_events",
  "local_findings",
  "local_activities",
];
afterEach(() => env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`))));

const insert = (table: string, row: Record<string, string | number | null>) =>
  env.DB.prepare(
    `INSERT INTO ${table} (${Object.keys(row).join(", ")})
     VALUES (${Object.keys(row).map(() => "?")})`,
  ).bind(...Object.values(row));

let seq = 0;
const nextId = () => `row-${++seq}`;

const pull = (pr: number, headRef: string, opened: number, merged: number) =>
  insert("pull_requests", {
    repository: REPOSITORY,
    pr,
    issue: pr + 1000,
    head_ref: headRef,
    opened_at: at(opened),
    merged_at: at(merged),
    closed_at: at(merged),
  });

const push = (pr: number, n: number, minute: number) =>
  insert("pr_revisions", {
    repository: REPOSITORY,
    pr,
    sha: `sha${n}`,
    seq: n,
    first_seen_at: at(minute),
  });

const checkOf =
  (name: string) =>
  (pr: number, n: number, [from, to]: number[], conclusion: string) =>
    insert("check_results", {
      repository: REPOSITORY,
      id: ++seq,
      pr,
      sha: `sha${n}`,
      name,
      conclusion,
      started_at: at(from ?? 0),
      completed_at: at(to ?? 0),
    });

const check = checkOf("check");

type Event = { name?: string; tool?: string; usd?: number; sub?: boolean; ids?: object };

const event = (session: string, [from, to]: number[], o: Event = {}) =>
  insert("otel_events", {
    id: nextId(),
    received_at: 1,
    session_id: session,
    at: at(to ?? 0),
    name: `claude_code.${o.name ?? "api_request"}`,
    tool_name: o.tool ?? null,
    duration_ms: ((to ?? 0) - (from ?? 0)) * MIN,
    cost_usd: o.usd ?? null,
    resource: "{}",
    resource_keys: "[]",
    attributes: JSON.stringify(o.ids ?? {}),
    attribute_keys: o.sub ? '["agent_id"]' : "[]",
  });

const made = (session: string, pr: number, minute: number) =>
  insert("session_pulls", {
    repository: REPOSITORY,
    session_id: session,
    pr,
    title: `PR ${pr}`,
    at: at(minute),
  });

const work = (session: string, minute: number, pr: number | null = null) =>
  insert("session_works", {
    repository: REPOSITORY,
    session_id: session,
    at: at(minute),
    kind: "build",
    title: "仕事",
    pr,
  });

/** 役かコマンドの種類の記録。pr は、その ID が最初に届いた PR */
const activity = (pr: number, kind: "agent" | "bash", id: string, word: string) =>
  insert("local_activities", {
    repository: REPOSITORY,
    pr,
    clone: "clone",
    kind,
    id,
    word,
    received_at: 1,
  });

/** 手元のレビューの記録。at は終わりの何分か */
const review = (pr: number, name: string, verdict: "stop" | "pass", minute: number) =>
  insert("local_findings", {
    repository: REPOSITORY,
    pr,
    clone: "clone",
    kind: "review",
    name,
    verdict,
    head: "abc1234",
    output: "x",
    at: at(minute),
    received_at: 1,
  });

/** 起動 0 → 実装 1〜11 → サブエージェント 11〜14 → push 15 → CI 15〜20（落ちる）→ 直し 20〜22 → push 22 → CI 22〜26 → 列 27〜31 */
const autoPull = () => [
  pull(1, "claude/issue-1001", 15, 31),
  insert("pull_facts", {
    repository: REPOSITORY,
    pr: 1,
    merged_at: at(31),
    by_person: 0,
    title: "feat: 題",
    review_failed: 0,
    sonar_failed: 0,
    returned: 0,
  }),
  insert("runs", {
    repository: REPOSITORY,
    issue: 1001,
    run: 1,
    job: "implement",
    requested_at: at(0),
    claimed_at: at(1),
    ended_at: at(15),
  }),
  insert("routine_claims", {
    id: nextId(),
    repository: REPOSITORY,
    issue: 1001,
    run: 1,
    claimed: 1,
    session_id: "auto",
    received_at: at(1),
  }),
  event("auto", [1, 6], { usd: 1 }),
  event("auto", [6, 11], { name: "tool_result", tool: "Bash" }),
  event("auto", [11, 14], { name: "subagent_completed" }),
  event("auto", [11, 13], { usd: 0.5, sub: true }),
  event("auto", [14, 15], { usd: 0.25 }),
  event("auto", [20, 22], { usd: 0.75 }),
  push(1, 1, 15),
  push(1, 2, 22),
  check(1, 1, [15, 20], "failure"),
  check(1, 2, [22, 26], "success"),
  insert("github_events", {
    delivery_id: nextId(),
    event: "pull_request",
    action: "labeled",
    label: "queued",
    repository: REPOSITORY,
    pr: 1,
    received_at: at(27),
  }),
];

describe("queries/pull-stages.sql", () => {
  it("1 つの瞬間を 1 つの段階だけに数え、費用と突き返しを段階ごとに出す", async () => {
    await env.DB.batch(autoPull());
    const rows = await run(pullStages);
    expect(rows).toMatchObject([
      {
        pr: 1,
        title: "feat: 題",
        made_by: "auto",
        state: "merged",
        record: "all",
        total_s: 31 * 60,
        plan_s: 0,
        build_s: 11 * 60,
        verify_s: 3 * 60,
        fix_s: 2 * 60,
        // 起動を待つ 1 分と、CI の後にマージの列に入るまでの 1 分
        ci_s: 9 * 60,
        queue_s: 4 * 60,
        wait_s: 2 * 60,
        total_usd: 2.5,
        build_usd: 1.25,
        verify_usd: 0.5,
        fix_usd: 0.75,
        pushes: 2,
        ci_stops: 1,
        pullfrog_stops: 0,
        lost_s: 7 * 60,
      },
    ]);
  });

  it("自己レビューの突き返しを、local_stops に数えない", async () => {
    await env.DB.batch([
      ...autoPull(),
      review(1, "prereview", "stop", 14),
      review(1, "self-review", "stop", 12),
    ]);
    expect(await run(pullStages)).toMatchObject([{ pr: 1, local_stops: 1 }]);
  });

  it("人と進めたセッションの費用を、session_requests と同じ決め方で PR に分ける", async () => {
    await env.DB.batch([
      pull(1, "feat/a", 10, 100),
      pull(2, "feat/b", 30, 100),
      pull(3, "feat/c", 60, 100),
      made("told", 1, 10),
      made("told", 2, 30),
      made("told", 3, 60),
      work("told", 2),
      work("told", 40, 1), // PR 1 に戻って直す
      work("told", 45), // PR を作らない調査。次の PR 3 の分
      work("told", 50),
      ...[1, 5, 20, 35, 42, 47, 55, 70].map((minute, i) =>
        event("told", [minute - 0.5, minute], { usd: 2 ** i }),
      ),
      pull(4, "feat/d", 10, 100),
      made("silent", 4, 10),
      event("silent", [4, 5], { usd: 1000 }),
      event("silent", [19, 20], { usd: 2000 }),
    ]);
    const rows = await run<{ pr: number; total_usd: number }>(pullStages);
    const costs = rows.map(({ pr, total_usd }) => ({ pr, cost_usd: total_usd }));
    const expected = await run("SELECT pr, cost_usd FROM session_pull_costs ORDER BY pr");
    expect(costs.toSorted((a, b) => a.pr - b.pr)).toEqual(expected);
    expect(expected).toEqual([
      { pr: 1, cost_usd: 1 + 2 + 16 },
      { pr: 2, cost_usd: 4 + 8 },
      { pr: 3, cost_usd: 32 + 64 + 128 },
      { pr: 4, cost_usd: 3000 },
    ]);
  });

  it("整える回は、受け取る前・終えた後の応答と、間の短い空きも plan に数える", async () => {
    const planned = (n: number, job: string, [requested, claimed, ended]: number[]) =>
      insert("runs", {
        repository: REPOSITORY,
        issue: 1006,
        run: n,
        job,
        requested_at: at(requested ?? 0),
        claimed_at: at(claimed ?? 0),
        ended_at: at(ended ?? 0),
      });
    const claim = (n: number, session: string) =>
      insert("routine_claims", {
        id: nextId(),
        repository: REPOSITORY,
        issue: 1006,
        run: n,
        claimed: 1,
        session_id: session,
        received_at: at(0),
      });
    await env.DB.batch([
      pull(6, "claude/issue-1006", 10, 12),
      planned(1, "refine", [0, 1, 3]),
      planned(2, "implement", [5, 6, 10]),
      claim(1, "refine"),
      claim(2, "implement"),
      event("refine", [0, 2], { usd: 1 }),
      // 2 秒の空き
      event("refine", [2 + 2 / 60, 4], { usd: 1 }),
      event("implement", [5, 10], { usd: 4 }),
      push(6, 1, 10),
    ]);
    expect(await run(pullStages)).toMatchObject([
      { pr: 6, total_s: 720, plan_s: 240, build_s: 300, wait_s: 180, plan_usd: 2, build_usd: 4 },
    ]);
  });

  it("費用の記録が無い PR は、GitHub から分かる時間だけを出す", async () => {
    await env.DB.batch([pull(5, "feat/e", 0, 10), push(5, 1, 0), check(5, 1, [0, 4], "success")]);
    expect(await run(pullStages)).toMatchObject([
      { pr: 5, made_by: "attended", record: "none", ci_s: 240, wait_s: 360, total_usd: null },
    ]);
  });
});

describe("分けた CI のジョブ", () => {
  const split = [
    pull(6, "feat/f", 0, 10),
    push(6, 1, 0),
    checkOf("check-static")(6, 1, [1, 4], "failure"),
    checkOf("check-worker-1")(6, 1, [2, 5], "success"),
    check(6, 1, [5, 6], "failure"),
  ];

  it("重なりを 1 度だけ数えて CI の時間にし、突き返しはまとめの check だけで数える", async () => {
    await env.DB.batch(split);
    expect(await run(pullStages)).toMatchObject([{ pr: 6, ci_s: 5 * 60, ci_stops: 1 }]);
  });
});

describe("queries/pull-timeline.sql", () => {
  const timelineOf = (pr: number) =>
    run(pullTimeline.replace(/\(VALUES \('[^']+', \d+\)\)/u, `(VALUES ('${REPOSITORY}', ${pr}))`));

  it("target の PR の出来事を、始まりの順に、費用と失敗の印を付けて出す", async () => {
    await env.DB.batch(autoPull());
    const rows = await timelineOf(1);
    const events = rows.filter(({ lane }) => lane !== "stage");
    expect(events).toMatchObject([
      { lane: "ai", what: "request", start_s: 60, end_s: 360, usd: 1 },
      { lane: "tool", what: "Bash", start_s: 360, end_s: 660, usd: null },
      { lane: "sub", what: "review", start_s: 660, end_s: 840, usd: 0.5 },
      { lane: "ai", start_s: 840, end_s: 900 },
      { lane: "mark", what: "push 1", start_s: 900 },
      { lane: "ci", what: "check", start_s: 900, end_s: 1200, note: "fail" },
      { lane: "ai", start_s: 1200, end_s: 1320 },
      { lane: "mark", what: "push 2", start_s: 1320 },
      { lane: "ci", what: "check", start_s: 1320, end_s: 1560, note: null },
    ]);
    expect(await timelineOf(2)).toEqual([]);
  });

  it("自己レビューの記録があっても、サブエージェントの行（役と合否）が変わらない", async () => {
    await env.DB.batch([...autoPull(), review(1, "self-review", "stop", 14)]);
    const alone = await timelineOf(1);
    await review(1, "prereview", "stop", 14).run();
    const rejected = await timelineOf(1);
    await env.DB.prepare("DELETE FROM local_findings").run();
    const none = await timelineOf(1);
    expect(alone).toEqual(none);
    expect(rejected).not.toEqual(none);
    await env.DB.batch([review(1, "prereview", "stop", 14), review(1, "self-review", "pass", 14)]);
    expect(await timelineOf(1)).toEqual(rejected);
  });

  /** autoPull に、ID の付いたコマンド 2 つとサブエージェント 2 体を足す */
  const withIds = () => [
    ...autoPull(),
    event("auto", [15, 16], { name: "tool_result", tool: "Bash", ids: { tool_use_id: "t-1" } }),
    event("auto", [16, 17], { name: "tool_result", tool: "Bash", ids: { tool_use_id: "t-2" } }),
    event("auto", [17, 18], { name: "tool_result", tool: "Read", ids: { tool_use_id: "t-3" } }),
    event("auto", [18, 19], { name: "subagent_completed", ids: { agent_id: "a-1" } }),
    event("auto", [19, 20], { name: "subagent_completed", ids: { agent_id: "a-2" } }),
  ];
  const namesOf = async (pr: number) =>
    (await timelineOf(pr))
      .filter(({ lane }) => lane === "tool" || lane === "sub")
      .map((row) => [row["what"], row["start_s"], row["end_s"]]);

  it("記録のある PR では、役とコマンドの種類を出し、結べない分は other と混ぜずに不明と出す", async () => {
    await env.DB.batch([
      ...withIds(),
      activity(1, "bash", "t-1", "test"),
      activity(1, "bash", "t-2", "other"),
      activity(1, "agent", "a-1", "classify"),
    ]);
    expect(await namesOf(1)).toEqual([
      ["Bash:不明", 360, 660],
      ["不明", 660, 840],
      ["Bash:test", 900, 960],
      ["Bash:other", 960, 1020],
      ["Read", 1020, 1080],
      ["classify", 1080, 1140],
      ["不明", 1140, 1200],
    ]);
  });

  it("記録が 1 行も無い PR では、ID があっても、ほかの PR に記録があっても、出る行と値が変わらない", async () => {
    await env.DB.batch([...withIds(), activity(2, "bash", "other-session", "test")]);
    expect(await namesOf(1)).toEqual([
      ["Bash", 360, 660],
      ["review", 660, 840],
      ["Bash", 900, 960],
      ["Bash", 960, 1020],
      ["Read", 1020, 1080],
      ["verify", 1080, 1140],
      ["verify", 1140, 1200],
    ]);
  });

  it("記録がほかの PR に付いていても、ID が結べれば、記録のある PR として読む", async () => {
    await env.DB.batch([...withIds(), activity(2, "bash", "t-1", "check")]);
    const names = (await namesOf(1)).map(([what]) => what);
    expect(names).toContain("Bash:check");
    expect(names).not.toContain("verify");
  });

  it("続いた同じ段階は 1 行にまとめ、間にほかの段階があれば分ける", async () => {
    await env.DB.batch(autoPull());
    const stages = (await timelineOf(1)).filter(({ lane }) => lane === "stage");
    expect(stages.map((row) => [row["what"], row["start_s"], row["end_s"]])).toEqual([
      ["wait", 0, 60],
      ["build", 60, 660],
      ["verify", 660, 840],
      ["build", 840, 900],
      ["ci", 900, 1200],
      ["fix", 1200, 1320],
      ["ci", 1320, 1560],
      ["wait", 1560, 1620],
      ["queue", 1620, 1860],
    ]);
  });

  it("段階の分け方は、pull-stages.sql と同じ文", () => {
    const shared = (sql: string) => /^run_ AS[\s\S]+?^seg AS[\s\S]+?^\),$/mu.exec(sql)?.[0];
    expect(shared(pullTimeline)).toBeDefined();
    expect(shared(pullTimeline)).toBe(shared(pullStages));
  });
});
