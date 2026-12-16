/**
 * 回とセッションの表（runs・sessions）とビュー（run_costs・turn_intervals）（Issue #96）。
 * 受け口から指揮・キュー・/claim・/done まで端から端まで流し、指揮が書いた runs と、記録から作り直した行を比べる。
 * 外は偽の /fire と偽の GitHub だけ（test/worker/support/factory.ts）。値はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import migration from "../../migrations/0019_runs.sql?raw";
import rebuildRunOwners from "../../queries/rebuild-run-owners.sql?raw";
import rebuildRuns from "../../queries/rebuild-runs.sql?raw";
import rebuildSessions from "../../queries/rebuild-sessions.sql?raw";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME, START_DEADLINE_MS } from "../../src/core/rules.ts";
import { handleSignal } from "../../src/ingest.ts";
import { handleOtlpLogs, type OtlpEnv } from "../../src/otlp.ts";
import { RETRY_MS } from "../../src/director.ts";
import {
  clearRecords,
  Factory,
  MIN,
  PLAN_COALESCE_MS,
  pullRequest,
  rows,
} from "./support/factory.ts";
import { checks, GO, label, poke } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);

type RunRow = {
  issue: number;
  run: number;
  job: string | null;
  requested_at: number | null;
  fired_at: number | null;
  claimed_at: number | null;
  ended_at: number | null;
  end_kind: string | null;
  outcome: string | null;
  fire_failures: number | null;
  session_id: string | null;
};

/** runs の列のうち、作り直しの問い合わせ（queries/rebuild-runs.sql）が返す列 */
const RUN_COLUMNS =
  "issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome, fire_failures, session_id";

const runsOf = (issue: number) =>
  rows<RunRow>(`SELECT ${RUN_COLUMNS} FROM runs WHERE issue = ? ORDER BY run`, issue);

/**
 * 指揮が書いた runs と、記録から作り直した行が、同じ中身か。回の持ち主（owner。Issue #125）は、
 * queries/rebuild-run-owners.sql で作り直したものと比べる
 */
async function expectRebuildMatches(): Promise<void> {
  const written = await rows<RunRow>(
    `SELECT repository, ${RUN_COLUMNS} FROM runs ORDER BY repository, issue, run`,
  );
  expect(written.length).toBeGreaterThan(0);
  expect((await env.DB.prepare(rebuildRuns).all<RunRow>()).results).toEqual(written);
  const owners = await rows<{ owner: string | null }>("SELECT owner FROM runs ORDER BY issue, run");
  await env.DB.prepare(rebuildRunOwners).run();
  expect(await rows("SELECT owner FROM runs ORDER BY issue, run")).toEqual(owners);
}

/** GitHub の Webhook の本文（チェックが終わった）。ブランチは `claude/issue-<番号>` */
const checkRun = (
  issue: number,
  pr: number,
  name: string,
  slug: string,
  at: number,
  sha: string,
) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name,
      conclusion: name === "check" && sha === SHA1 ? "failure" : "success",
      status: "completed",
      head_sha: sha,
      completed_at: new Date(at).toISOString(),
      app: { slug },
      pull_requests: [
        {
          number: pr,
          head: { ref: `claude/issue-${issue}`, sha, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${slug}[bot]` },
  },
});

describe("runs（回の表）", () => {
  it("起票 → 整える → 人が着手の合図 → 実装 → PR → チェックが落ちる → 直し → 通る → マージ で、回が 3 行になり、時刻と終わり方が出来事と合う", async () => {
    const f = await Factory.create("live");
    const issue = 9601;
    const pr = 961;

    // 起票（refine を付けて開いた）→ 見直し（合図をまとめる間の後）→ 整えの回 1
    const t1 = f.now;
    await label(f, issue, ["refine"]);
    await f.advance(PLAN_COALESCE_MS);
    const requested1 = t1 + PLAN_COALESCE_MS;
    expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 1, job: "refine" });
    await f.advance(MIN);
    const fired1 = f.now;
    await f.pump();
    await f.advance(MIN);
    const claimed1 = f.now;
    const refine = await f.claim(issue, 1, "session-refine");
    expect(refine).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    await f.advance(MIN);
    const done1 = f.now;
    expect(await f.done(issue, 1, "refined", refine.token as string)).toBe(200);
    await f.settle();
    // 係は implement:auto を書き、status:ready は人が付けるまで待つ（足りないものの人待ち）
    expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", wait: "missing" });
    expect(f.github.labelsOf(issue)).toEqual(["implement:auto"]);

    // 人が status:ready を付けた → 実装の回 2
    await f.advance(MIN);
    const t2 = f.now;
    await label(f, issue, GO);
    await f.advance(PLAN_COALESCE_MS);
    const requested2 = t2 + PLAN_COALESCE_MS;
    expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    await f.advance(MIN);
    const fired2 = f.now;
    await f.pump();
    await f.advance(MIN);
    const claimed2 = f.now;
    const implement = await f.claim(issue, 2, "session-implement");
    expect(implement).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();
    f.github.pulls.push({
      number: pr,
      ref: `claude/issue-${issue}`,
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    await f.advance(MIN);
    await f.webhook(pullRequest(issue, pr, f.now, "opened"));
    await f.settle();
    await f.advance(MIN);
    const done2 = f.now;
    expect(await f.done(issue, 2, "pr-created", implement.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait", run: null });

    // CI が落ちる → 直しの回 3
    await f.advance(MIN);
    const failed = f.now;
    checks(f, SHA1, "failure", "success");
    await f.webhook(checkRun(issue, pr, "check", "github-actions", failed, SHA1));
    await f.advance(PLAN_COALESCE_MS);
    const requested3 = failed + PLAN_COALESCE_MS;
    expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 3, job: "fix" });
    await f.advance(MIN);
    const fired3 = f.now;
    await f.pump();
    await f.advance(MIN);
    const claimed3 = f.now;
    const fix = await f.claim(issue, 3, "session-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    await f.settle();
    const pull = f.github.pulls.find((p) => p.number === pr);
    if (pull) pull.sha = SHA2;
    await f.advance(MIN);
    const done3 = f.now;
    expect(await f.done(issue, 3, "fixed", fix.token as string)).toBe(200);
    await f.settle();

    // 通る → Ready → マージ
    await f.advance(MIN);
    checks(f, SHA2, "success");
    await f.webhook(checkRun(issue, pr, "check", "github-actions", f.now, SHA2));
    await f.webhook(
      checkRun(issue, pr, PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG, f.now + 1000, SHA2),
    );
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait", turn: "outside" });
    await f.advance(MIN);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date(f.now).toISOString();
    }
    f.github.close(issue);
    await f.webhook(pullRequest(issue, pr, f.now, "merged"));
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "done", turn: "done" });

    const session = expect.stringMatching(/./);
    expect(await runsOf(issue)).toEqual([
      {
        issue,
        run: 1,
        job: "refine",
        requested_at: requested1,
        fired_at: fired1,
        claimed_at: claimed1,
        ended_at: done1,
        end_kind: "done",
        outcome: "refined",
        fire_failures: 0,
        session_id: session,
      },
      {
        issue,
        run: 2,
        job: "implement",
        requested_at: requested2,
        fired_at: fired2,
        claimed_at: claimed2,
        ended_at: done2,
        end_kind: "done",
        outcome: "pr-created",
        fire_failures: 0,
        session_id: session,
      },
      {
        issue,
        run: 3,
        job: "fix",
        requested_at: requested3,
        fired_at: fired3,
        claimed_at: claimed3,
        ended_at: done3,
        end_kind: "done",
        outcome: "fixed",
        fire_failures: 0,
        session_id: session,
      },
    ]);
    await expectRebuildMatches();

    // 番の区間: 隣り合う 2 つの移りで 1 行。いちばん新しい移り（終わりの番）の後は、出ていない区間
    const intervals = await rows<{
      turn: string;
      run: number;
      to_at: number | null;
      ms: number | null;
      enter_reason: string;
      exit_reason: string | null;
    }>(
      "SELECT turn, run, to_at, ms, enter_reason, exit_reason FROM turn_intervals WHERE issue = ? ORDER BY from_at",
      issue,
    );
    const moves = await rows<{ n: number }>(
      "SELECT COUNT(*) AS n FROM turn_transitions WHERE issue = ?",
      issue,
    );
    expect(intervals).toHaveLength(moves[0].n);
    // 最初の区間: 整えの回 1 を頼んだ見直しから、/done の refined の後の見直し（足りないものの人待ち）まで
    expect(intervals[0]).toEqual({
      turn: "ai",
      run: 1,
      to_at: done1 + PLAN_COALESCE_MS,
      ms: done1 - t1,
      enter_reason: "plan:refine-wait",
      exit_reason: "plan:human-wait",
    });
    expect(intervals.at(-1)).toMatchObject({
      turn: "done",
      to_at: null,
      ms: null,
      exit_reason: null,
    });
  });

  it("取られずに期限が切れて出し直した回は expired", async () => {
    const f = await Factory.create("live");
    const t = f.now;
    await label(f, 9602, GO);
    await f.settle();
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(9602)).toMatchObject({ turn: "ai", run: 2 });
    const [first, second] = await runsOf(9602);
    expect(first).toMatchObject({
      run: 1,
      job: "implement",
      requested_at: t + PLAN_COALESCE_MS,
      claimed_at: null,
      end_kind: "expired",
      outcome: null,
    });
    expect(first.ended_at).toBe(second.requested_at);
    expect(second).toMatchObject({ run: 2, job: "implement", end_kind: null, ended_at: null });
    // 作り直しの問い合わせ（queries/rebuild-runs.sql）は、見直しの記録の end-run から期限切れを作り直す（Issue #217）
    await expectRebuildMatches();
  });

  it("起動をあきらめた回は fire-failed（5xx の回数を fire_failures に持つ）", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "server-error";
    await label(f, 9603, GO);
    for (let i = 0; i < 30 && (await f.planOf(9603))?.phase !== "human-wait"; i++) {
      await f.settle();
      await f.advance(10 * MIN);
    }
    expect(await f.planOf(9603)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    const [run] = await runsOf(9603);
    expect(run).toMatchObject({
      run: 1,
      fired_at: null,
      end_kind: "fire-failed",
      session_id: null,
    });
    expect(run.fire_failures).toBeGreaterThan(0);
    // 作り直しの問い合わせは、起動した試みが無く wait = fire-failed になった見直しの記録から、起動の失敗を作り直す（Issue #217）
    await expectRebuildMatches();
  });

  it("人が止めた回（取られる前に人が needs:help を付けた）は superseded", async () => {
    const f = await Factory.create("live");
    await label(f, 9604, GO);
    await f.settle();
    await f.advance(MIN);
    const stopped = f.now;
    f.github.addLabel(9604, "needs:help");
    await poke(f, 9604);
    await f.settle();
    expect(await f.planOf(9604)).toMatchObject({ phase: "human-wait", wait: "human", run: null });
    expect(await runsOf(9604)).toEqual([
      expect.objectContaining({
        run: 1,
        end_kind: "superseded",
        ended_at: stopped + PLAN_COALESCE_MS,
      }),
    ]);
    await expectRebuildMatches();
  });

  it("受け手が /fire を呼んだ時刻が、指揮が始めてよいと決めた時刻より後でも、fired_at は作り直しと同じ（呼んだ時刻）", async () => {
    const f = await Factory.create("live");
    await label(f, 9606, GO);
    await f.advance(PLAN_COALESCE_MS);
    const request = { issue: 9606, run: 1, job: "implement" as const };
    expect(f.fireQueue.map((m) => m.body)).toEqual([request]);
    const begin = await f.stub.beginFire(request);
    expect(begin).toMatchObject({ go: true });
    const begunAt = f.now;
    // 受け手が /fire を呼ぶのは、始めてよいと答えを受けた少し後（本物では Worker と指揮の時計も違う）
    vi.setSystemTime(begunAt + 1000);
    const calledAt = begunAt + 700;
    await f.stub.fireResult(request, {
      kind: "fired",
      sessionId: "session-skew",
      sessionUrl: null,
      calledAt,
      httpStatus: 200,
      attemptId: begin.go ? begin.attemptId : undefined,
    });
    expect(await runsOf(9606)).toEqual([
      expect.objectContaining({ run: 1, fired_at: calledAt, session_id: "session-skew" }),
    ]);
    expect(
      await rows("SELECT result, called_at FROM routine_fire_attempts WHERE issue = 9606"),
      "結果を受けたら、試みの行の called_at も呼んだ時刻に書き直す",
    ).toEqual([{ result: "fired", called_at: calledAt }]);
    await expectRebuildMatches();
  });

  it("D1 に書けない間も起動は送り、書けるようになったら回の行を書く（記録が「すること」を待たせない）", async () => {
    const f = await Factory.create("live");
    f.directorDbDown = true;
    await label(f, 9605, GO);
    await f.advance(PLAN_COALESCE_MS);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 9605, run: 1, job: "implement" }]);
    expect(await runsOf(9605)).toEqual([]);
    f.directorDbDown = false;
    await f.advance(RETRY_MS);
    expect(await runsOf(9605)).toEqual([
      expect.objectContaining({ run: 1, job: "implement", end_kind: null }),
    ]);
  });

  it("マイグレーション 0019 の、runs・sessions を埋める文は、作り直しの問い合わせとリポジトリの列のほかは同じ行を返す", async () => {
    // 作り直しの問い合わせは、リポジトリの列（Issue #135。migrations/0025_repository.sql）を足した。0019 は当てた後なので変えない
    const f = await Factory.create("live");
    await label(f, 9606, GO);
    await f.settle();
    expect(await rows(`SELECT ${RUN_COLUMNS} FROM runs WHERE issue = 9606`)).not.toEqual([]);
    const withoutRepository = (r: Record<string, unknown>) => {
      const { repository: _, ...rest } = r;
      return rest;
    };
    const runs = migration.slice(migration.indexOf("\nWITH\n") + 1);
    const sessions = migration.slice(migration.indexOf("INSERT INTO sessions"));
    const embedded = {
      runs: runs.slice(0, runs.indexOf(";")),
      sessions: sessions.slice(sessions.indexOf("\nSELECT\n") + 1, sessions.indexOf(";")),
    };
    expect((await env.DB.prepare(embedded.runs).all()).results).toEqual(
      (await env.DB.prepare(rebuildRuns).all()).results.map(withoutRepository),
    );
    expect((await env.DB.prepare(embedded.sessions).all()).results).toEqual(
      (await env.DB.prepare(rebuildSessions).all()).results.map(withoutRepository),
    );
  });
});

// ---- OTel の記録 ----

const OTLP_KEY = "test-otlp-key-runs";
const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
let sequence = 0;

type LogRecord = {
  name: string;
  at: number;
  model?: string;
  cost?: number;
  input?: number;
  output?: number;
  success?: boolean;
};

/** OTLP の logs を受け口に届ける。resource に factory.issue・factory.round を付けるときは round を渡す */
async function postLogs(
  sessionId: string,
  records: LogRecord[],
  resource: { issue: number; round: number } | null,
): Promise<number> {
  const logRecords = records.map((r) => ({
    timeUnixNano: `${r.at}000000`,
    body: { stringValue: `claude_code.${r.name}` },
    attributes: [
      str("event.name", r.name),
      str("session.id", sessionId),
      int("event.sequence", ++sequence),
      ...(r.model ? [str("model", r.model)] : []),
      ...(r.cost === undefined ? [] : [{ key: "cost_usd", value: { doubleValue: r.cost } }]),
      ...(r.input === undefined ? [] : [int("input_tokens", r.input)]),
      ...(r.output === undefined ? [] : [int("output_tokens", r.output)]),
      ...(r.success === undefined ? [] : [str("success", String(r.success))]),
      ...(r.name === "tool_result" ? [str("tool_name", "Bash")] : []),
    ],
  }));
  const body = {
    resourceLogs: [
      {
        resource: {
          attributes: [
            str("service.name", "claude-code"),
            ...(resource
              ? [int("factory.issue", resource.issue), int("factory.round", resource.round)]
              : []),
          ],
        },
        scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords }],
      },
    ],
  };
  const request = new Request("https://worker.example/otlp/v1/logs", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OTLP_KEY}` },
    body: JSON.stringify(body),
  });
  const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };
  return (await handleOtlpLogs(request, otlpEnv)).status;
}

describe("sessions（セッションの表）と run_costs", () => {
  it("1 つの回に 2 つのセッションの記録が届くと sessions が 2 行になり、run_costs は 2 つを足す", async () => {
    const t = Date.UTC(2031, 0, 6, 10, 0);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO runs (repository, issue, run, job, requested_at, end_kind)
         VALUES (?, 9701, 1, 'implement', ?, 'expired')`,
      ).bind(env.GITHUB_REPOSITORY, t),
      env.DB.prepare(
        "INSERT INTO runs (repository, issue, run, job, requested_at) VALUES (?, 9701, 2, 'implement', ?)",
      ).bind(env.GITHUB_REPOSITORY, t + 1000),
      // Issue と回の属性の無いセッションは、/claim で名乗った ID で回に結ぶ
      env.DB.prepare(
        `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, session_id, received_at)
         VALUES (?, 'claim-9701-2', 9701, 2, 'implement', 1, 'otel-session-c', ?)`,
      ).bind(env.GITHUB_REPOSITORY, t + 2000),
    ]);

    // 回 1: 出し直した古い回の居残り（a）と、回 1 を名乗るもう 1 つのセッション（b）
    expect(
      await postLogs(
        "otel-session-a",
        [
          { name: "api_request", at: t + 10, model: "model-a", cost: 0.1, input: 100, output: 10 },
          { name: "api_request", at: t + 20, model: "model-a", cost: 0.1, input: 50, output: 5 },
          { name: "tool_result", at: t + 30, success: false },
        ],
        { issue: 9701, round: 1 },
      ),
    ).toBe(200);
    expect(
      await postLogs(
        "otel-session-b",
        [
          { name: "api_request", at: t + 40, model: "model-b", cost: 0.25, input: 70, output: 7 },
          { name: "tool_result", at: t + 50, success: true },
        ],
        { issue: 9701, round: 1 },
      ),
    ).toBe(200);
    // 同じセッションの続きの記録は、行を書き直す
    expect(
      await postLogs(
        "otel-session-b",
        [{ name: "api_request", at: t + 60, model: "model-b", cost: 0.05, input: 1, output: 1 }],
        { issue: 9701, round: 1 },
      ),
    ).toBe(200);
    expect(
      await postLogs(
        "otel-session-c",
        [{ name: "api_request", at: t + 70, model: "model-c", cost: 0.5, input: 9, output: 9 }],
        null,
      ),
    ).toBe(200);

    const sessions = await rows("SELECT * FROM sessions ORDER BY session_id");
    expect(sessions).toEqual([
      {
        session_id: "otel-session-a",
        issue: 9701,
        run: 1,
        ccr_session_id: null,
        model: "model-a",
        first_at: t + 10,
        last_at: t + 30,
        repository: "test-owner/test-repo",
      },
      {
        session_id: "otel-session-b",
        issue: 9701,
        run: 1,
        ccr_session_id: null,
        model: "model-b",
        first_at: t + 40,
        last_at: t + 60,
        repository: "test-owner/test-repo",
      },
      {
        session_id: "otel-session-c",
        issue: null,
        run: null,
        ccr_session_id: null,
        model: "model-c",
        first_at: t + 70,
        last_at: t + 70,
        repository: "test-owner/test-repo",
      },
    ]);
    expect((await env.DB.prepare(rebuildSessions).all()).results).toEqual(sessions);

    expect(
      await rows(
        `SELECT run, end_kind, sessions, tool_calls, tool_failures, api_requests, input_tokens,
                output_tokens, cost_usd, model
         FROM run_costs WHERE issue = 9701 ORDER BY run`,
      ),
    ).toEqual([
      {
        run: 1,
        end_kind: "expired",
        sessions: 2,
        tool_calls: 2,
        tool_failures: 1,
        api_requests: 4,
        input_tokens: 221,
        output_tokens: 23,
        cost_usd: 0.5,
        // 2 つのセッションをまたいで、いちばん多く API を呼んだモデル（同じ数なら名前の順）
        model: "model-a",
      },
      {
        run: 2,
        end_kind: null,
        sessions: 1,
        tool_calls: 0,
        tool_failures: 0,
        api_requests: 1,
        input_tokens: 9,
        output_tokens: 9,
        cost_usd: 0.5,
        model: "model-c",
      },
    ]);
  });
});

describe("回の列を run にそろえた後も、外から届く round を受ける", () => {
  it("マイグレーション 0019 の前の D1（列が round・sessions が無い）でも、受け口は落ちずに round の列へ書く", async () => {
    await env.DB.batch([
      env.DB.prepare("ALTER TABLE session_signals RENAME COLUMN run TO round"),
      env.DB.prepare("ALTER TABLE otel_events RENAME COLUMN run TO round"),
      env.DB.prepare("ALTER TABLE sessions RENAME TO sessions_hidden"),
    ]);
    try {
      const signal = new Request("https://worker.example/signal", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.SIGNAL_KEY}` },
        body: JSON.stringify({
          kind: "stop",
          session_id: "old-schema-session",
          hook: "Stop",
          at: new Date(Date.UTC(2031, 0, 6)).toISOString(),
          issue: 9801,
          round: 3,
        }),
      });
      expect((await handleSignal(signal, env)).status).toBe(200);
      expect(
        await rows(
          "SELECT issue, round FROM session_signals WHERE session_id = 'old-schema-session'",
        ),
      ).toEqual([{ issue: 9801, round: 3 }]);

      const t = Date.UTC(2031, 0, 6, 11, 0);
      expect(
        await postLogs("old-schema-otel", [{ name: "tool_result", at: t, success: true }], {
          issue: 9801,
          round: 3,
        }),
      ).toBe(200);
      expect(
        await rows("SELECT issue, round FROM otel_events WHERE session_id = 'old-schema-otel'"),
      ).toEqual([{ issue: 9801, round: 3 }]);
    } finally {
      await env.DB.batch([
        env.DB.prepare("ALTER TABLE session_signals RENAME COLUMN round TO run"),
        env.DB.prepare("ALTER TABLE otel_events RENAME COLUMN round TO run"),
        env.DB.prepare("ALTER TABLE sessions_hidden RENAME TO sessions"),
      ]);
    }
    // 当てた後の D1 では run の列へ書く
    expect(await rows("SELECT run FROM otel_events WHERE session_id = 'old-schema-otel'")).toEqual([
      { run: 3 },
    ]);
  });
});

describe("withRunColumn", () => {
  it("round での書き直しも落ちたら、両方の誤りを残す", async () => {
    const { withRunColumn } = await import("../../src/run-column.ts");
    const first = new Error("D1_ERROR: table otel_events has no column named run: SQLITE_ERROR");
    const second = new Error("D1_ERROR: network connection lost");
    const thrown = await withRunColumn(async (column) => {
      throw column === "run" ? first : second;
    }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([first, second]);
  });

  it("マイグレーションの前の誤りでなければ、書き直さずにそのまま投げる", async () => {
    const { withRunColumn } = await import("../../src/run-column.ts");
    const other = new Error("D1_ERROR: network connection lost");
    const columns: string[] = [];
    await expect(
      withRunColumn(async (column) => {
        columns.push(column);
        throw other;
      }),
    ).rejects.toBe(other);
    expect(columns).toEqual(["run"]);
  });
});
