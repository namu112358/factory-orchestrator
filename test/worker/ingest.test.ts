import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AI_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { forwardPending } from "../../src/ingest/forward.ts";
import { handleGithub, handleSignal } from "../../src/ingest/ingest.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { GO, start } from "./support/plan-flow.ts";
import { clearRecords, count as countRows } from "./support/records.ts";

const URL_BASE = "https://worker.example";
const encoder = new TextEncoder();

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

let deliverySeq = 0;
const newDelivery = () => `delivery-${Date.now()}-${++deliverySeq}`;

async function postGithub(
  event: string,
  payload: unknown,
  o: { delivery?: string; secret?: string; signature?: string | null } = {},
) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": o.delivery ?? newDelivery(),
  };
  const signature =
    o.signature === undefined
      ? await sign(o.secret ?? env.GITHUB_WEBHOOK_SECRET, body)
      : o.signature;
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  return exports.default.fetch(`${URL_BASE}/github`, { method: "POST", headers, body });
}

function postSignal(payload: unknown, key: string | null = env.SIGNAL_KEY) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== null) headers.authorization = `Bearer ${key}`;
  return exports.default.fetch(`${URL_BASE}/signal`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

const countEvents = async (delivery: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM github_events WHERE delivery_id = ?")
    .bind(delivery)
    .first<{ n: number }>())!.n;

const SECRET_TEXT = "本文に書いた秘密の文-ZQX81";

const labeledIssue = (issue: number) => ({
  action: "labeled",
  issue: {
    number: issue,
    title: `題-${SECRET_TEXT}`,
    body: SECRET_TEXT,
    labels: [{ name: "next:implement" }, { name: "type:feat" }, { name: "risk:low" }],
  },
  label: { name: "next:implement", description: SECRET_TEXT },
  sender: { login: "someone" },
});

describe("POST /github", () => {
  it("署名が合えば、残す項目だけを 1 行入れ、タスクのラベルを写す", async () => {
    const delivery = newDelivery();
    const response = await postGithub("issues", labeledIssue(101), { delivery });

    expect(response.status, "状態が 200 である").toBe(200);
    expect(await response.json()).toEqual({ stored: true });
    const row = await env.DB.prepare("SELECT * FROM github_events WHERE delivery_id = ?")
      .bind(delivery)
      .first();
    expect(row, "出来事の行").toMatchObject({
      delivery_id: delivery,
      event: "issues",
      action: "labeled",
      issue: 101,
      pr: null,
      label: "next:implement",
      sender: "someone",
    });
    expect(typeof row?.received_at, "受けた時刻がある").toBe("number");
    const task = await env.DB.prepare("SELECT * FROM tasks WHERE delivery_id = ?")
      .bind(delivery)
      .first();
    expect(task, "タスクの行").toMatchObject({
      issue: 101,
      type: "feat",
      risk: "low",
      difficulty: null,
    });
  });

  it("チェックの名前と結論、PR の番号を残す", async () => {
    const delivery = newDelivery();
    const response = await postGithub(
      "check_run",
      {
        action: "completed",
        check_run: {
          name: "check",
          conclusion: "failure",
          output: { summary: SECRET_TEXT },
          pull_requests: [
            {
              number: 12,
              head: { ref: "claude/issue-101-x", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            },
          ],
        },
        sender: { login: "ci-bot" },
      },
      { delivery },
    );

    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT pr, check_name, check_conclusion FROM github_events WHERE delivery_id = ?",
    )
      .bind(delivery)
      .first();
    expect(row).toEqual({ pr: 12, check_name: "check", check_conclusion: "failure" });
  });

  it("番にも事実にもならず、捨てた理由も無い出来事（チェックの途中経過・check_suite・コメント）は書かない（Issue #271）", async () => {
    const pr = {
      number: 14,
      head: { ref: "claude/issue-106-x", repo: { id: 1 } },
      base: { repo: { id: 1 } },
    };
    const skipped = [
      [
        "check_run",
        { action: "created", check_run: { id: 901, name: "check", pull_requests: [pr] } },
      ],
      [
        "check_run",
        { action: "in_progress", check_run: { id: 901, name: "check", pull_requests: [pr] } },
      ],
      ["check_suite", { action: "completed", check_suite: { id: 902, head_sha: "abc" } }],
      ["issue_comment", { action: "created", issue: { number: 106 }, comment: { body: "x" } }],
      // 土台が進んだ合図はオーケストレーターへ渡すが、D1 には書かない（見直しは test/worker/plan-270.test.ts）
      ["push", { ref: "refs/heads/main", deleted: false }],
    ] as const;
    for (const [event, payload] of skipped) {
      const delivery = newDelivery();
      const response = await postGithub(event, payload, { delivery });
      expect(response.status, event).toBe(200);
      expect(await response.json(), event).toEqual({ stored: false, skipped: true });
      expect(await countEvents(delivery), `${event} は書かない`).toBe(0);
    }

    // 番の出来事にならなくても、事実（終わったチェック）は書く（queries/rebuild-check-results.sql が読む）
    const delivery = newDelivery();
    await postGithub(
      "check_run",
      {
        action: "completed",
        check_run: {
          id: 903,
          name: "lint",
          conclusion: "success",
          head_sha: "abc",
          pull_requests: [pr],
        },
      },
      { delivery },
    );
    expect(await countEvents(delivery), "終わったチェックは書く").toBe(1);
  });

  it("署名が合わなければ 401 で、何も入れない", async () => {
    const delivery = newDelivery();
    const response = await postGithub("issues", labeledIssue(102), {
      delivery,
      secret: "another-secret",
    });

    expect(response.status, "状態が 401 である").toBe(401);
    expect(await countEvents(delivery), "出来事の行が無い").toBe(0);
    const tasks = await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE delivery_id = ?")
      .bind(delivery)
      .first<{ n: number }>();
    expect(tasks?.n, "タスクの行が無い").toBe(0);
  });

  it("署名が無い・形が違うときも 401 で、何も入れない", async () => {
    for (const signature of [null, "sha256=00", "sha1=abc", `sha256=${"0".repeat(64)}`]) {
      const delivery = newDelivery();
      const response = await postGithub("issues", labeledIssue(103), { delivery, signature });

      expect(response.status, `署名 ${signature} で 401`).toBe(401);
      expect(await countEvents(delivery), `署名 ${signature} で行が無い`).toBe(0);
    }
  });

  it("同じ配送の ID が 2 回届いたら、2 回めは入れずに 200 を返す", async () => {
    const delivery = newDelivery();
    const first = await postGithub("issues", labeledIssue(104), { delivery });
    const second = await postGithub("issues", labeledIssue(104), { delivery });

    expect(first.status).toBe(200);
    expect(second.status, "2 回めも 200").toBe(200);
    expect(await second.json(), "2 回めは入れない").toEqual({ stored: false, duplicate: true });
    expect(await countEvents(delivery), "行は 1 つ").toBe(1);
  });

  it("本文・タイトル・コメントの文を残さない", async () => {
    const deliveries = [newDelivery(), newDelivery(), newDelivery()];
    await postGithub("issues", labeledIssue(105), { delivery: deliveries[0] });
    await postGithub(
      "issue_comment",
      {
        action: "created",
        issue: { number: 105, title: SECRET_TEXT, body: SECRET_TEXT, labels: [] },
        comment: { body: SECRET_TEXT },
        sender: { login: "someone" },
      },
      { delivery: deliveries[1] },
    );
    await postGithub(
      "pull_request_review",
      {
        action: "submitted",
        review: { id: 7001, state: "changes_requested", body: SECRET_TEXT },
        pull_request: { number: 13, title: SECRET_TEXT, body: SECRET_TEXT, head: { ref: "x" } },
        sender: { login: "reviewer" },
      },
      { delivery: deliveries[2] },
    );

    for (const table of ["github_events", "tasks", "session_signals"]) {
      const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(results), `${table} に本文が無い`).not.toContain("ZQX81");
    }
    expect(
      await countEvents(deliveries[1]),
      "コメントの出来事は、番にも事実にもならないので書かない（Issue #271）",
    ).toBe(0);
    const review = await env.DB.prepare(
      "SELECT pr, review_state FROM github_events WHERE delivery_id = ?",
    )
      .bind(deliveries[2])
      .first();
    expect(review).toEqual({ pr: 13, review_state: "changes_requested" });
  });

  it("署名が合っても、配送の ID が無ければ 400 で、本文が JSON でなければ 400", async () => {
    const body = "{";
    const response = await exports.default.fetch(`${URL_BASE}/github`, {
      method: "POST",
      headers: {
        "x-github-event": "issues",
        "x-github-delivery": newDelivery(),
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, body),
      },
      body,
    });
    expect(response.status, "JSON でない本文").toBe(400);

    const noDelivery = await exports.default.fetch(`${URL_BASE}/github`, {
      method: "POST",
      headers: {
        "x-github-event": "issues",
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, "{}"),
      },
      body: "{}",
    });
    expect(noDelivery.status, "配送の ID が無い").toBe(400);
  });

  it("GET は 405 を返す", async () => {
    const response = await exports.default.fetch(`${URL_BASE}/github`);
    expect(response.status).toBe(405);
  });
});

describe("POST /signal", () => {
  const signal = (o: Record<string, unknown> = {}) => ({
    kind: "alive",
    session_id: `session-${Date.now()}-${++deliverySeq}`,
    hook: "PostToolUse",
    tool: "Bash",
    at: "2026-12-15T01:02:03.456Z",
    issue: 7,
    round: 2,
    ...o,
  });
  const countSignals = async (sessionId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM session_signals WHERE session_id = ?")
      .bind(sessionId)
      .first<{ n: number }>())!.n;

  it("鍵が合えば、知らせを 1 行入れる", async () => {
    const s = signal();
    const response = await postSignal(s);

    expect(response.status, "状態が 200 である").toBe(200);
    const row = await env.DB.prepare("SELECT * FROM session_signals WHERE session_id = ?")
      .bind(s.session_id)
      .first();
    expect(row).toMatchObject({
      kind: "alive",
      hook: "PostToolUse",
      tool: "Bash",
      issue: 7,
      run: 2,
      at: Date.parse("2026-12-15T01:02:03.456Z"),
    });
  });

  it("Issue と回が無い知らせも入れる", async () => {
    const s = signal({
      kind: "stop",
      hook: "Stop",
      tool: undefined,
      issue: undefined,
      round: undefined,
    });
    const response = await postSignal(s);

    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT kind, tool, issue, run FROM session_signals WHERE session_id = ?",
    )
      .bind(s.session_id)
      .first();
    expect(row).toEqual({ kind: "stop", tool: null, issue: null, run: null });
  });

  it("鍵が合わない・無いときは 401 で、何も入れない", async () => {
    for (const key of ["wrong-key", "", null]) {
      const s = signal();
      const response = await postSignal(s, key);

      expect(response.status, `鍵 ${key} で 401`).toBe(401);
      expect(await countSignals(s.session_id), `鍵 ${key} で行が無い`).toBe(0);
    }
  });

  it("形が合わない知らせは 400 で、何も入れない", async () => {
    const s = signal({ kind: "stop" });
    const response = await postSignal(s);

    expect(response.status).toBe(400);
    expect(await countSignals(s.session_id)).toBe(0);
  });
});

describe("秘密の値が置かれていないとき", () => {
  it("POST /github も POST /signal も 401 で、何も入れない", async () => {
    const unset = { ...env, GITHUB_WEBHOOK_SECRET: "", SIGNAL_KEY: "" };
    const delivery = newDelivery();
    const body = JSON.stringify(labeledIssue(106));
    const github = await handleGithub(
      new Request(`${URL_BASE}/github`, {
        method: "POST",
        headers: {
          "x-github-event": "issues",
          "x-github-delivery": delivery,
          // 置かれているときなら通る署名でも通さない
          "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, body),
        },
        body,
      }),
      unset,
    );
    expect(github.status, "/github が 401").toBe(401);
    expect(await countEvents(delivery), "出来事の行が無い").toBe(0);

    const sessionId = `session-unset-${Date.now()}`;
    const signal = await handleSignal(
      new Request(`${URL_BASE}/signal`, {
        method: "POST",
        headers: { authorization: "Bearer ", "content-type": "application/json" },
        body: JSON.stringify({
          kind: "stop",
          session_id: sessionId,
          hook: "Stop",
          at: "2026-12-15T01:02:03Z",
        }),
      }),
      unset,
    );
    expect(signal.status, "/signal が 401").toBe(401);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM session_signals WHERE session_id = ?")
      .bind(sessionId)
      .first<{ n: number }>();
    expect(n?.n, "知らせの行が無い").toBe(0);
  });
});

describe("オーケストレーターへ渡す", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await clearRecords();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const inbox = (delivery: string) =>
    env.DB.prepare(
      "SELECT issue, event, change, forwarded_at FROM director_inbox WHERE delivery_id = ?",
    )
      .bind(delivery)
      .first<{
        issue: number;
        event: string;
        change: string | null;
        forwarded_at: number | null;
      }>();
  const reviews = (issue: number) =>
    countRows("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'", issue);
  const labeled = (issue: number) => ({ event: "issues", payload: labeledIssue(issue) });

  /** オーケストレーターへ渡す所だけが失敗する env（D1 はそのまま） */
  const brokenDirector = {
    ...env,
    DIRECTOR: {
      getByName: () => ({
        receive: () => Promise.reject(new Error("オーケストレーターに届かない（テストで起こす）")),
      }),
    } as unknown as Env["DIRECTOR"],
  };
  async function signedRequest(delivery: string, payload: unknown) {
    const body = JSON.stringify(payload);
    return new Request(`${URL_BASE}/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": delivery,
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, body),
      },
      body,
    });
  }

  it("番の出来事をオーケストレーターへ直に渡す（受け箱には入れない）。オーケストレーターは見直しの合図にする", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(1201, new Set(GO));
    const response = await f.webhook(labeled(1201));

    expect(response.status).toBe(200);
    expect(
      await inbox(response.delivery),
      "オーケストレーターに渡せたので受け箱には入れない",
    ).toBeNull();
    await f.settle();
    expect(await reviews(1201), "オーケストレーターが見直した").toBe(1);
    expect(f.fire.fired, "今の姿（合図のラベル）で起動した").toBe(1);
  });

  it("番の出来事に直せない出来事は、受け箱に入れない", async () => {
    const delivery = newDelivery();
    await postGithub(
      "issue_comment",
      { action: "created", issue: { number: 1202, labels: [] }, comment: { body: "x" } },
      { delivery },
    );
    expect(await inbox(delivery)).toBeNull();
  });

  it("保存の後にオーケストレーターへ渡せなければ受け箱に入れて 500。送り直しが重複でも渡し直し、見直しの合図は 1 回だけ", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(1203, new Set(GO));
    f.directorDown = true;
    const failed = await f.webhook(labeled(1203));
    const delivery = failed.delivery;

    expect(failed.status, "オーケストレーターに届かないので 500").toBe(500);
    expect(await countEvents(delivery), "出来事は保存できた").toBe(1);
    const row = await inbox(delivery);
    expect(row?.issue).toBe(1203);
    expect(JSON.parse(row!.event)).toMatchObject({ type: "ready" });
    expect(row?.change, "ラベルの出来事の中身（change）は書かない").toBeNull();
    expect(row?.forwarded_at, "まだ渡せていない").toBeNull();
    await f.settle();
    expect(await f.planOf(1203), "オーケストレーターは知らない").toBeUndefined();
    expect(f.fire.fired).toBe(0);

    f.directorDown = false;
    const resent = await f.webhook(labeled(1203), delivery);
    expect(resent.status, "送り直しは 200").toBe(200);
    expect(resent.body, "重複として答える").toEqual({ stored: false, duplicate: true });
    await f.settle();
    expect(f.fire.fired, "オーケストレーターに届いて起動した").toBe(1);
    const reviewed = await reviews(1203);
    // 受け箱の行は、毎時の渡し直しが渡し（オーケストレーターは重複として捨てる）、渡せた印を付ける
    expect((await forwardPending(f.workerEnv())).forwarded).toBe(1);
    expect((await inbox(delivery))?.forwarded_at, "渡せた印").not.toBeNull();

    const third = await f.webhook(labeled(1203), delivery);
    expect(third.body).toEqual({ stored: false, duplicate: true });
    await f.settle();
    expect(await reviews(1203), "3 回めでは見直さない").toBe(reviewed);
    expect(f.fire.fired).toBe(1);
  });

  it("事実だけの出来事は、オーケストレーターに届かなくても、受け箱に入れられれば 200", async () => {
    const f = await Factory.create("live");
    f.directorDown = true;
    const sent = await f.webhook({
      event: "check_run",
      payload: {
        action: "completed",
        check_run: {
          id: 1208,
          name: "check",
          status: "completed",
          conclusion: "success",
          head_sha: "a".repeat(40),
          app: { slug: "github-actions" },
          pull_requests: [
            {
              number: 1209,
              head: { ref: "feature-x", repo: { id: 1 } },
              base: { repo: { id: 1 } },
            },
          ],
        },
        sender: { login: "github-actions[bot]" },
      },
    });

    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ stored: true });
    const row = await inbox(sent.delivery);
    expect(row?.event, "番の出来事は無い").toBe("null");
    expect(row?.forwarded_at, "まだ渡せていない").toBeNull();
  });

  it("送り直しが来なくても、毎時の渡し直しでオーケストレーターに届く", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(1204, new Set(GO));
    f.directorDown = true;
    const failed = await f.webhook(labeled(1204));
    expect(failed.status).toBe(500);
    f.directorDown = false;

    expect(await forwardPending(f.workerEnv())).toEqual({
      forwarded: 1,
      failed: 0,
      skipped: 0,
      more: false,
    });
    expect((await inbox(failed.delivery))?.forwarded_at).not.toBeNull();
    await f.settle();
    expect(f.fire.fired, "渡し直した合図で起動した").toBe(1);
    expect(await forwardPending(f.workerEnv()), "渡すものが残っていない").toEqual({
      forwarded: 0,
      failed: 0,
      skipped: 0,
      more: false,
    });
  });

  it("渡し直しでオーケストレーターに届かなければ、印を付けず、失敗の回数を数える", async () => {
    const delivery = newDelivery();
    await handleGithub(await signedRequest(delivery, labeledIssue(1205)), brokenDirector);

    expect(await forwardPending(brokenDirector)).toEqual({
      forwarded: 0,
      failed: 1,
      skipped: 0,
      more: false,
    });
    expect((await inbox(delivery))?.forwarded_at).toBeNull();
    const attempts = await env.DB.prepare(
      "SELECT attempts FROM director_inbox WHERE delivery_id = ?",
    )
      .bind(delivery)
      .first<{ attempts: number }>();
    expect(attempts?.attempts).toBe(1);
  });

  it("生存の知らせをオーケストレーターへ渡し、回の生存の時刻を書く。AI の番の期限はその時刻から数える", async () => {
    const f = await Factory.create("live");
    await start(f, 1206);
    const claimedAt = f.now;
    const sessionId = "session-1206-1";

    await f.advance(AI_DEADLINE_MS / 2);
    const aliveAt = f.now;
    expect(await f.heartbeat(1206, 1, sessionId)).toBe(200);
    const signal = await env.DB.prepare("SELECT id FROM session_signals WHERE session_id = ?")
      .bind(sessionId)
      .first<{ id: number }>();
    const row = await inbox(`signal:${signal!.id}`);
    expect(row?.forwarded_at, "知らせの行の id で受け箱に入り、渡せた").not.toBeNull();
    const alive = await runInDurableObject(f.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ alive_at: number | null }>(
          "SELECT alive_at FROM plan_runs WHERE issue = 1206 AND run = 1",
        )
        .one(),
    );
    expect(alive.alive_at, "回の生存の時刻").toBe(aliveAt);

    // 取った時刻からの期限は過ぎても、知らせの時刻からの期限の前なので、出し直さない
    await f.advanceTo(claimedAt + AI_DEADLINE_MS + MIN);
    await f.pump();
    expect(f.fire.fired, "出し直さない").toBe(1);
    expect(await f.planOf(1206)).toMatchObject({ phase: "implementing", run: 1 });
  });
});

describe("POST /signal をオーケストレーターに渡せないとき", () => {
  beforeEach(clearRecords);

  it("生存の知らせをオーケストレーターに渡せなければ 500。知らせの記録と、受け箱の出来事は残る", async () => {
    const f = await Factory.create("live");
    f.directorDown = true;
    const sent = await f.sendAlive(1207, 1, "session-1207");

    expect(sent).toEqual({
      status: 500,
      body: { error: "オーケストレーターへ渡せませんでした" },
    });
    expect(
      await countRows(
        "SELECT COUNT(*) AS n FROM session_signals WHERE session_id = ?",
        "session-1207",
      ),
      "知らせの記録",
    ).toBe(1);
    const { results } = await env.DB.prepare(
      "SELECT issue, event, forwarded_at FROM director_inbox WHERE delivery_id LIKE 'signal:%'",
    ).all<{ issue: number; event: string; forwarded_at: number | null }>();
    expect(results, "受け箱に 1 行").toHaveLength(1);
    expect(results[0]).toMatchObject({ issue: 1207, forwarded_at: null });
    expect(JSON.parse(results[0]!.event)).toMatchObject({ type: "heartbeat", run: 1 });
  });
});

describe("POST /signal の鍵のヘッダ", () => {
  const OTLP_KEY = "test-otlp-key-injected-by-proxy";
  const send = (headers: Record<string, string>) =>
    exports.default.fetch(`${URL_BASE}/signal`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        kind: "stop",
        session_id: `session-header-${Date.now()}-${++deliverySeq}`,
        hook: "Stop",
        at: new Date().toISOString(),
      }),
    });

  it("X-Factory-Signal-Key があれば、それだけで決まる（Authorization に別の口の鍵があっても通り、正しい鍵があっても断る）", async () => {
    expect(
      (await send({ "x-factory-signal-key": env.SIGNAL_KEY, authorization: `Bearer ${OTLP_KEY}` }))
        .status,
    ).toBe(200);
    expect(
      (await send({ "x-factory-signal-key": OTLP_KEY, authorization: `Bearer ${env.SIGNAL_KEY}` }))
        .status,
    ).toBe(401);
    expect(
      (await send({ "x-factory-signal-key": "", authorization: `Bearer ${env.SIGNAL_KEY}` }))
        .status,
    ).toBe(401);
    expect(
      (await send({ authorization: `Bearer ${env.SIGNAL_KEY}` })).status,
      "無ければ Authorization",
    ).toBe(200);
  });
});
