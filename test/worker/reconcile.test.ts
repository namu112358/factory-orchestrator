import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DONE_LABELS } from "../../src/core/reconcile.ts";
import { MAX_FORWARD_ATTEMPTS } from "../../src/core/retry.ts";
import type { TurnEvent } from "../../src/core/types.ts";
import { DIRECTOR_NAME } from "../../src/director.ts";
import { forwardPending } from "../../src/forward.ts";
import worker from "../../src/index.ts";
import { handleGithub } from "../../src/ingest.ts";
import { type ReconcileEnv, recordReconcile, runReconcile } from "../../src/reconcile.ts";
import { toStored } from "../../src/core/phase.ts";

const MIN = 60_000;
const encoder = new TextEncoder();
const director = () => env.DIRECTOR.getByName(DIRECTOR_NAME);
const stateOf = async (issue: number) => {
  const state = (await director().snapshot()).find((s) => s.issue === issue);
  return state && toStored(state);
};

/** テストだけの秘密の値とリポジトリの名前（本物ではない） */
const reconcileEnv: ReconcileEnv = {
  ...env,
  GITHUB_READ_TOKEN: "test-read-token",
  GITHUB_REPOSITORY: "example-owner/example-repo",
};
const NO_FORWARD = { forwarded: 0, failed: 0, skipped: 0, more: false };

type Route = (url: URL) => Response | undefined;
/** 偽の GitHub の API。外へは出ない。呼ばれた URL を残す */
function fakeGithub(o: {
  issues?: unknown;
  pulls?: unknown;
  checks?: unknown;
  issue?: Record<number, Response>;
  fail?: Route;
}) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    calls.push(`${url.pathname}${url.search}`);
    const failed = o.fail?.(url);
    if (failed) return failed;
    const path = url.pathname.replace("/repos/example-owner/example-repo", "");
    if (path === "/issues") return Response.json(o.issues ?? []);
    if (path === "/pulls") return Response.json(o.pulls ?? []);
    if (path.endsWith("/check-runs")) return Response.json(o.checks ?? { check_runs: [] });
    const one = /^\/issues\/(\d+)$/.exec(path);
    if (one && o.issue?.[Number(one[1])]) return o.issue[Number(one[1])];
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}

let deliverySeq = 0;
const send = (issue: number, event: TurnEvent) =>
  director().receive({ deliveryId: `rc-${Date.now()}-${++deliverySeq}`, issue, event });
const fixesOf = async (issue: number) =>
  (
    await env.DB.prepare(
      "SELECT kind, from_turn, to_turn, reason FROM reconcile_fixes WHERE issue = ? ORDER BY at",
    )
      .bind(issue)
      .all()
  ).results;
const transitionsOf = async (issue: number) =>
  (
    await env.DB.prepare(
      "SELECT from_turn, to_turn, reason FROM turn_transitions WHERE issue = ? ORDER BY rowid",
    )
      .bind(issue)
      .all()
  ).results;
const inboxOf = (deliveryId: string) =>
  env.DB.prepare(
    "SELECT forwarded_at, attempts, last_error, skipped_at FROM director_inbox WHERE delivery_id = ?",
  )
    .bind(deliveryId)
    .first<{
      forwarded_at: number | null;
      attempts: number;
      last_error: string | null;
      skipped_at: number | null;
    }>();

/** 着手の合図（status:ready と implement:auto がそろう。#66） */
const READY_LABELS = [{ name: "status:ready" }, { name: "implement:auto" }];

// 指揮 main はファイルの中で共有される。突き合わせは指揮の Issue を全部見るので、テストごとに空にする
beforeEach(async () => {
  await runInDurableObject(director(), (_instance, state) => {
    state.storage.sql.exec("DELETE FROM issues");
    state.storage.sql.exec("DELETE FROM issue_clock");
  });
});

describe("毎時の突き合わせ", () => {
  it("終わった Issue が一覧で開いていても、読み直して閉じていれば終わりから出さず、起動もしない（Issue #126 の R6）", async () => {
    const t = Date.now();
    await send(2601, { type: "closed", at: t - 10 * MIN });
    await send(2602, { type: "closed", at: t - 10 * MIN });
    const github = fakeGithub({
      issues: [
        { number: 2601, labels: READY_LABELS, title: "題", body: "本文" },
        { number: 2602, labels: READY_LABELS, title: "題", body: "本文" },
      ],
      issue: {
        // 一覧を読んだ後に閉じた（読み直すと閉じている）
        2601: Response.json({ number: 2601, state: "closed", labels: READY_LABELS }),
        // 本当に開き直した
        2602: Response.json({ number: 2602, state: "open", labels: READY_LABELS }),
      },
    });
    const result = await runReconcile(reconcileEnv, t, github.fetcher);
    expect(result.findings.map((f) => [f.issue, f.kind, f.reason])).toEqual([
      [2601, "record", "reopened-unverified"],
      [2602, "fix", "reopened"],
    ]);
    expect((await stateOf(2601))?.turn, "閉じた Issue は終わりのまま").toBe("done");
    expect((await stateOf(2602))?.turn, "開き直した Issue は待ちを経て関門を通る").toBe("ai");
    const fires = await env.DB.prepare(
      "SELECT issue FROM director_actions WHERE type = 'fire' AND issue IN (2601, 2602)",
    ).all();
    expect(fires.results, "閉じた Issue では起動しない").toEqual([{ issue: 2602 }]);
  });

  it("取りこぼした status:ready が戻る。同じ時間帯にもう一度回しても 2 回は直さない", async () => {
    const t = Date.now();
    const github = fakeGithub({
      issues: [{ number: 2001, labels: READY_LABELS, title: "題", body: "本文" }],
    });

    const result = await runReconcile(reconcileEnv, t, github.fetcher);
    expect(result.status).toBe("ok");
    expect(result.findings.map((f) => [f.issue, f.kind, f.reason])).toEqual([
      [2001, "fix", "ready"],
    ]);
    // 同じ一覧から、人の番のまとめ（Issue #71）に使う題と対応する人を読む（本文は読まない）
    expect(result.issueMeta).toEqual([{ issue: 2001, title: "題", people: [], open: true }]);
    expect((await stateOf(2001))?.turn, "指揮に ready が届き、関門を通った").toBe("ai");
    expect(await transitionsOf(2001)).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready" },
      { from_turn: "waiting", to_turn: "ai", reason: "gate" },
    ]);
    await recordReconcile(env, t, t, result, NO_FORWARD);
    expect(await fixesOf(2001)).toEqual([
      { kind: "fix", from_turn: "human", to_turn: "waiting", reason: "ready" },
    ]);

    // 同じ時間帯にもう一度（AI の番なので、食い違いは無い）
    const again = await runReconcile(reconcileEnv, t + MIN, github.fetcher);
    expect(again.findings).toEqual([]);
    expect(await transitionsOf(2001), "移りは増えない").toHaveLength(2);
  });

  it("同じ食い違いの出来事を同じ時間帯に 2 回渡しても、指揮は 2 回めを捨てる", async () => {
    const t = Date.now();
    const github = fakeGithub({ issues: [{ number: 2002, labels: READY_LABELS }] });
    await runReconcile(reconcileEnv, t, github.fetcher);
    // 指揮の状態を巻き戻して（直したことが伝わっていないことにする）、同じ時間帯にもう一度
    await runInDurableObject(director(), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM issues WHERE issue = 2002");
      state.storage.sql.exec("DELETE FROM issue_clock WHERE issue = 2002");
    });
    const again = await runReconcile(reconcileEnv, t, github.fetcher);
    expect(again.findings.map((f) => f.reason)).toEqual(["ready"]);
    expect(await stateOf(2002), "同じ配送の ID なので、指揮は受けない").toBeUndefined();
    expect(await transitionsOf(2002)).toHaveLength(2);
  });

  it("取りこぼしたマージが戻る（外の番 → 終わり）", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2003, { type: "ready", at: t });
    await send(2003, { type: "pr-opened", at: t + MIN });
    expect((await stateOf(2003))?.turn).toBe("outside");

    const github = fakeGithub({
      issues: [{ number: 2003, labels: [] }],
      pulls: [
        {
          number: 31,
          state: "closed",
          draft: false,
          merged_at: new Date(t + 2 * MIN).toISOString(),
          head: { ref: "claude/issue-2003", sha: "sha-2003", repo: { full_name: "o/r" } },
          base: { repo: { full_name: "o/r" } },
        },
      ],
    });
    const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
    expect(result.findings.map((f) => [f.kind, f.reason, f.from, f.to])).toEqual([
      ["fix", "merged", "outside", "done"],
    ]);
    expect((await stateOf(2003))?.turn).toBe("done");
    expect((await transitionsOf(2003)).at(-1)).toEqual({
      from_turn: "outside",
      to_turn: "done",
      reason: "merged",
    });
  });

  it("食い違いが無ければ、Issue ごとの記録を何も書かない（回の記録だけ）", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2004, { type: "ready", at: t });
    expect((await stateOf(2004))?.turn).toBe("ai");
    const before = await director().snapshot();
    const github = fakeGithub({
      issues: [
        { number: 2004, labels: [{ name: "status:ready" }] },
        { number: 2005, labels: [{ name: "type:feat" }] },
      ],
      pulls: [{ number: 40, state: "open", draft: true, head: { ref: "feature/x", sha: "s" } }],
    });

    const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
    expect(result.findings).toEqual([]);
    expect(
      result.apiCalls,
      "Issue の 1 ページと PR の 1 ページと、閉じた Issue をラベルごとに 1 ページ（#97）",
    ).toBe(2 + DONE_LABELS.length);
    const runId = await recordReconcile(env, Date.now(), Date.now(), result, NO_FORWARD);
    expect(await director().snapshot()).toEqual(before);
    const fixes = await env.DB.prepare("SELECT COUNT(*) AS n FROM reconcile_fixes WHERE run_id = ?")
      .bind(runId)
      .first<{ n: number }>();
    expect(fixes?.n).toBe(0);
    const run = await env.DB.prepare(
      "SELECT status, api_calls, issues, prs, fixes, records FROM reconcile_runs WHERE id = ?",
    )
      .bind(runId)
      .first();
    expect(run).toEqual({
      status: "ok",
      api_calls: 2 + DONE_LABELS.length,
      issues: 2,
      prs: 0,
      fixes: 0,
      records: 0,
    });
  });

  it("外の番は、CI の結論を読んで、失敗していても記録だけにする（巻き戻さない）", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2006, { type: "ready", at: t });
    await send(2006, { type: "pr-opened", at: t + MIN });
    const before = await director().snapshot();
    const github = fakeGithub({
      issues: [{ number: 2006, labels: [] }],
      pulls: [
        {
          number: 60,
          state: "open",
          draft: false,
          head: { ref: "claude/issue-2006", sha: "s6", repo: { full_name: "o/r" } },
          base: { repo: { full_name: "o/r" } },
        },
      ],
      checks: { check_runs: [{ name: "check", status: "completed", conclusion: "failure" }] },
    });
    const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
    expect(github.calls.some((c) => c.includes("/commits/s6/check-runs"))).toBe(true);
    expect(result.findings.map((f) => [f.kind, f.reason])).toEqual([["record", "ci-failed"]]);
    expect(await director().snapshot(), "指揮は変わらない").toEqual(before);
  });

  it("GitHub の API が失敗した・上限に当たったら、その回を諦め、指揮の状態を変えない", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2007, { type: "ready", at: t });
    await send(2007, { type: "pr-opened", at: t + MIN });
    const before = await director().snapshot();
    const merged = {
      issues: [{ number: 2008, labels: [{ name: "status:ready" }] }],
      pulls: [
        {
          number: 70,
          state: "closed",
          merged_at: new Date(t).toISOString(),
          head: { ref: "claude/issue-2007", sha: "s7", repo: { full_name: "o/r" } },
          base: { repo: { full_name: "o/r" } },
        },
      ],
    };
    const cases = [
      {
        status: "failed",
        fail: (url: URL) =>
          url.pathname.endsWith("/pulls") ? new Response("x", { status: 502 }) : undefined,
      },
      {
        status: "rate-limited",
        fail: (url: URL) =>
          url.pathname.endsWith("/pulls")
            ? new Response("x", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
            : undefined,
      },
      { status: "rate-limited", fail: () => new Response("x", { status: 429 }) },
    ];
    for (const c of cases) {
      const github = fakeGithub({ ...merged, fail: c.fail });
      const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
      expect(result.status).toBe(c.status);
      expect(result.findings).toEqual([]);
      expect(result.apiCalls, "呼んだ回数を数える").toBe(github.calls.length);
      const runId = await recordReconcile(env, Date.now(), Date.now(), result, NO_FORWARD);
      const run = await env.DB.prepare("SELECT status, api_calls FROM reconcile_runs WHERE id = ?")
        .bind(runId)
        .first();
      expect(run).toEqual({ status: c.status, api_calls: github.calls.length });
    }
    expect(await director().snapshot(), "指揮の状態が変わらない").toEqual(before);
    expect(await stateOf(2008), "直す出来事を渡していない").toBeUndefined();
  });

  it("200 でも答えが一覧（配列）でなければ、その回を諦め、何も閉じず、状態を変えない", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2501, { type: "ready", at: t });
    await send(2501, { type: "pr-opened", at: t + MIN });
    const before = await director().snapshot();
    for (const github of [
      fakeGithub({ issues: { message: "何か" } }),
      fakeGithub({ issues: [], pulls: { message: "何か" } }),
    ]) {
      const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
      expect(result.status).toBe("failed");
      expect(result.findings).toEqual([]);
      expect(
        github.calls.some((c) => c.startsWith("/repos/example-owner/example-repo/issues/")),
      ).toBe(false);
    }
    expect(await director().snapshot(), "閉じていない").toEqual(before);
  });

  it("開いている一覧に無いだけでは閉じない。Issue ごとに読み直して、閉じていると確かめたものだけを閉じる", async () => {
    const t = Date.now() - 10 * MIN;
    for (const issue of [2511, 2512, 2513]) {
      await send(issue, { type: "ready", at: t });
      await send(issue, { type: "pr-opened", at: t + MIN });
    }
    // 2511 はページ送りで一覧から抜けた（開いている）、2512 は閉じた、2513 は読み直しに失敗した
    const github = fakeGithub({
      issues: [],
      issue: {
        2511: Response.json({ number: 2511, state: "open" }),
        2512: Response.json({ number: 2512, state: "closed" }),
        2513: new Response("x", { status: 502 }),
      },
    });
    const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
    expect(result.status, "1 件の読み直しの失敗では、回を諦めない").toBe("ok");
    expect(result.findings.map((f) => [f.issue, f.kind, f.reason])).toEqual([
      [2512, "fix", "closed"],
    ]);
    expect((await stateOf(2511))?.turn, "開いているので閉じない").toBe("outside");
    expect((await stateOf(2512))?.turn).toBe("done");
    expect((await stateOf(2513))?.turn, "読めなければ閉じない").toBe("outside");
    expect(
      result.apiCalls,
      "一覧 2 回と読み直し 3 回と、閉じた Issue をラベルごとに 1 ページ（#97）",
    ).toBe(5 + DONE_LABELS.length);
  });

  it("読み直しが上限に当たったら、その回を諦める", async () => {
    const t = Date.now() - 10 * MIN;
    await send(2521, { type: "ready", at: t });
    const before = await director().snapshot();
    const github = fakeGithub({ issues: [], issue: { 2521: new Response("x", { status: 429 }) } });
    const result = await runReconcile(reconcileEnv, Date.now(), github.fetcher);
    expect(result.status).toBe("rate-limited");
    expect(await director().snapshot()).toEqual(before);
  });

  it("秘密の値が無いときは、GitHub を読まずに飛ばし、記録に残す（Cron の入り口から）", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM reconcile_runs").first<{
      n: number;
    }>();
    const controller = createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" });
    await worker.scheduled(controller, env);

    const rows = await env.DB.prepare(
      "SELECT status, detail, api_calls FROM reconcile_runs ORDER BY started_at DESC, rowid DESC",
    ).all<{ status: string; detail: string; api_calls: number }>();
    expect(rows.results.length).toBe(before!.n + 1);
    expect(rows.results[0]).toMatchObject({ status: "skipped", api_calls: 0 });
    expect(rows.results[0].detail).toContain("GITHUB_READ_TOKEN");

    const noRepo = await runReconcile({ ...reconcileEnv, GITHUB_REPOSITORY: "" }, Date.now());
    expect(noRepo).toMatchObject({ status: "skipped", apiCalls: 0 });
  });
});

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.GITHUB_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}
async function issueLabelRequest(
  delivery: string,
  issue: number,
  action: string,
  updatedAt: number,
) {
  const body = JSON.stringify({
    action,
    // 付けた後のラベル（人が先に付けた implement:auto と、付けたなら status:ready。着手の合図はそろうこと。#66）
    issue: {
      number: issue,
      labels: [
        { name: "implement:auto" },
        ...(action === "labeled" ? [{ name: "status:ready" }] : []),
      ],
      updated_at: new Date(updatedAt).toISOString(),
    },
    label: { name: "status:ready" },
  });
  return new Request("https://worker.example/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": delivery,
      "x-hub-signature-256": await sign(body),
    },
    body,
  });
}
const brokenDirector = {
  ...env,
  DIRECTOR: {
    getByName: () => ({
      receive: async () => {
        throw new Error("指揮に届かない（テストで起こす）");
      },
    }),
  } as unknown as Env["DIRECTOR"],
};

describe("古い出来事と渡し直し", () => {
  it("ready（t0）を渡せず、unready（t1）が先に届いても、渡し直した ready で番が巻き戻らない", async () => {
    const t0 = Date.now() - 10 * MIN;
    const ready = `stale-ready-${t0}`;
    const failed = await handleGithub(
      await issueLabelRequest(ready, 2101, "labeled", t0),
      brokenDirector,
    );
    expect(failed.status, "指揮へ渡せず 500").toBe(500);

    const unready = await handleGithub(
      await issueLabelRequest(`stale-unready-${t0}`, 2101, "unlabeled", t0 + MIN),
      env,
    );
    expect(unready.status).toBe(200);

    await forwardPending(env);
    expect((await inboxOf(ready))?.forwarded_at, "渡し直した").not.toBeNull();
    const state = await stateOf(2101);
    expect(state?.turn ?? "human", "待ちにも AI の番にもならない").toBe("human");
    expect(await transitionsOf(2101), "移りが無い").toEqual([]);
    const stale = await env.DB.prepare(
      "SELECT event_type, event_at, last_at, delivery_id FROM director_stale_events WHERE issue = ?",
    )
      .bind(2101)
      .all();
    expect(stale.results, "古い出来事として記録だけ残す").toEqual([
      { event_type: "ready", event_at: t0, last_at: t0 + MIN, delivery_id: ready },
    ]);
  });

  it("移りとすることに、指揮が処理した時刻（processed_at）を残す。遅れて渡された出来事でも処理した順に並ぶ", async () => {
    const late = Date.now() - 60 * MIN;
    const before = Date.now();
    await send(2401, { type: "ready", at: late });
    const after = Date.now();
    const rows = (
      await env.DB.prepare(
        "SELECT reason, at, processed_at FROM turn_transitions WHERE issue = ? ORDER BY processed_at, rowid",
      )
        .bind(2401)
        .all<{ reason: string; at: number; processed_at: number }>()
    ).results;
    expect(rows.map((r) => r.reason)).toEqual(["ready", "gate"]);
    expect(rows[0].at, "出来事の行の at は出来事の時刻").toBe(late);
    for (const r of rows) {
      expect(r.processed_at).toBeGreaterThanOrEqual(before);
      expect(r.processed_at).toBeLessThanOrEqual(after);
    }
    expect(rows[0].processed_at, "出来事と関門は同じ処理").toBe(rows[1].processed_at);
    const action = await env.DB.prepare(
      "SELECT processed_at FROM director_actions WHERE issue = ? AND reason = 'gate'",
    )
      .bind(2401)
      .first<{ processed_at: number }>();
    expect(action?.processed_at).toBe(rows[1].processed_at);
  });

  it("いつも失敗する 1 件があっても後の出来事が渡り、失敗が続いたものは飛ばして記録に残す", async () => {
    const t = Date.now();
    const broken = `broken-${t}`;
    const good = [`good-${t}-1`, `good-${t}-2`];
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO director_inbox (delivery_id, issue, event, received_at) VALUES (?, 2201, '{', ?)",
      ).bind(broken, 1),
      ...good.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO director_inbox (delivery_id, issue, event, received_at) VALUES (?, ?, ?, ?)",
        ).bind(id, 2202 + i, JSON.stringify({ type: "ready", at: t }), 2 + i),
      ),
    ]);

    // 1 ページ 1 行でも、失敗した行の先のページへ進む
    const first = await forwardPending(env, { pageSize: 1 });
    expect(first).toMatchObject({ failed: 1, skipped: 0 });
    for (const id of good) expect((await inboxOf(id))?.forwarded_at, id).not.toBeNull();
    expect(await inboxOf(broken)).toMatchObject({
      forwarded_at: null,
      attempts: 1,
      skipped_at: null,
    });

    for (let i = 2; i < MAX_FORWARD_ATTEMPTS; i++) await forwardPending(env);
    const last = await forwardPending(env);
    expect(last).toMatchObject({ failed: 0, skipped: 1 });
    const row = await inboxOf(broken);
    expect(row).toMatchObject({ forwarded_at: null, attempts: MAX_FORWARD_ATTEMPTS });
    expect(row?.skipped_at, "飛ばした印").not.toBeNull();
    expect(row?.last_error, "失敗の理由").toBeTruthy();
    expect(await forwardPending(env), "飛ばしたものはもう試さない").toEqual(NO_FORWARD);
  });

  it("1 回に試す行の数の上限で止め、残りがあることを返す", async () => {
    const t = Date.now();
    const ids = [1, 2, 3].map((i) => `limit-${t}-${i}`);
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare(
          "INSERT INTO director_inbox (delivery_id, issue, event, received_at) VALUES (?, ?, ?, ?)",
        ).bind(id, 2301 + i, JSON.stringify({ type: "ready", at: t }), 10 + i),
      ),
    );
    expect(await forwardPending(env, { pageSize: 1, maxRows: 2 })).toEqual({
      forwarded: 2,
      failed: 0,
      skipped: 0,
      more: true,
    });
    expect((await inboxOf(ids[2]))?.forwarded_at, "残りは次の回").toBeNull();
    expect(await forwardPending(env)).toMatchObject({ forwarded: 1, more: false });
  });
});

describe("毎時の突き合わせの既定の fetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("既定の fetch を、this に依らない形で呼ぶ（Workers の fetch は、別の this で呼ぶと Illegal invocation になる）", async () => {
    // workerd のグローバルの fetch は、別の this（オブジェクトのプロパティとして呼ぶなど）で呼ぶと、外へ出る前に
    // 「TypeError: Illegal invocation」を投げる。本物の GitHub に出ないよう、同じ確かめをする偽の fetch に置き換える
    const calls: string[] = [];
    function strictFetch(this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        return Promise.reject(
          new TypeError("Illegal invocation: function called with incorrect `this` reference."),
        );
      }
      calls.push(String(input));
      return Promise.resolve(Response.json([]));
    }
    vi.stubGlobal("fetch", strictFetch);

    const result = await runReconcile(reconcileEnv, Date.now());
    expect(result.detail).toBeNull();
    expect(result.status).toBe("ok");
    expect(
      calls.map((c) => new URL(c).pathname),
      "Issue の 1 ページと PR の 1 ページと、閉じた Issue をラベルごとに 1 ページ（#97）",
    ).toEqual([
      "/repos/example-owner/example-repo/issues",
      "/repos/example-owner/example-repo/pulls",
      ...DONE_LABELS.map(() => "/repos/example-owner/example-repo/issues"),
    ]);
  });
});
