import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DIRECTOR_NAME } from "../../src/director.ts";
import { AI_DEADLINE_MS } from "../../src/core/rules.ts";
import { forwardPending } from "../../src/forward.ts";
import { handleGithub, handleSignal } from "../../src/ingest.ts";
import { toStored } from "../../src/core/phase.ts";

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
    labels: [
      { name: "status:ready" },
      { name: "implement:auto" },
      { name: "type:feat" },
      { name: "risk:low" },
    ],
  },
  label: { name: "status:ready", description: SECRET_TEXT },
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
      label: "status:ready",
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
        review: { state: "changes_requested", body: SECRET_TEXT },
        pull_request: { number: 13, title: SECRET_TEXT, body: SECRET_TEXT, head: { ref: "x" } },
        sender: { login: "reviewer" },
      },
      { delivery: deliveries[2] },
    );

    for (const table of ["github_events", "tasks", "session_signals"]) {
      const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
      expect(JSON.stringify(results), `${table} に本文が無い`).not.toContain("ZQX81");
    }
    expect(await countEvents(deliveries[1]), "コメントの出来事も 1 行ある").toBe(1);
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

describe("指揮へ渡す", () => {
  const director = () => env.DIRECTOR.getByName(DIRECTOR_NAME);
  const stateOf = async (issue: number) => {
    const state = (await director().snapshot()).find((s) => s.issue === issue);
    return state && toStored(state);
  };
  const inbox = (delivery: string) =>
    env.DB.prepare("SELECT issue, event, forwarded_at FROM director_inbox WHERE delivery_id = ?")
      .bind(delivery)
      .first<{ issue: number; event: string; forwarded_at: number | null }>();
  const transitionCount = async (issue: number) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM turn_transitions WHERE issue = ?")
      .bind(issue)
      .first<{ n: number }>())!.n;

  /** 指揮へ渡す所だけが失敗する env（D1 はそのまま） */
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

  it("番の出来事を受け箱に入れて指揮へ渡し、渡せた印を付ける", async () => {
    const delivery = newDelivery();
    const response = await postGithub("issues", labeledIssue(1201), { delivery });

    expect(response.status).toBe(200);
    const row = await inbox(delivery);
    expect(row?.issue).toBe(1201);
    expect(JSON.parse(row!.event)).toMatchObject({ type: "ready" });
    expect(row?.forwarded_at, "渡せた印").not.toBeNull();
    expect((await stateOf(1201))?.turn, "指揮で番が移った").toMatch(/^(ai|waiting)$/);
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

  it("保存の後に指揮へ渡せなければ 500。送り直しが重複でも渡し直し、状態は 1 回だけ変わる", async () => {
    const delivery = newDelivery();
    const failed = await handleGithub(
      await signedRequest(delivery, labeledIssue(1203)),
      brokenDirector,
    );

    expect(failed.status, "指揮に届かないので 500").toBe(500);
    expect(await countEvents(delivery), "出来事は保存できた").toBe(1);
    expect((await inbox(delivery))?.forwarded_at, "まだ渡せていない").toBeNull();
    expect(await stateOf(1203), "指揮は知らない").toBeUndefined();

    const resent = await postGithub("issues", labeledIssue(1203), { delivery });
    expect(resent.status, "送り直しは 200").toBe(200);
    expect(await resent.json(), "重複として答える").toEqual({ stored: false, duplicate: true });
    expect((await inbox(delivery))?.forwarded_at, "渡せた印").not.toBeNull();
    expect((await stateOf(1203))?.turn, "指揮に届いた").toMatch(/^(ai|waiting)$/);
    const count = await transitionCount(1203);

    const third = await postGithub("issues", labeledIssue(1203), { delivery });
    expect(await third.json()).toEqual({ stored: false, duplicate: true });
    expect(await transitionCount(1203), "3 回めでは移らない").toBe(count);
  });

  it("送り直しが来なくても、毎時の渡し直しで指揮に届く", async () => {
    const delivery = newDelivery();
    const failed = await handleGithub(
      await signedRequest(delivery, labeledIssue(1204)),
      brokenDirector,
    );
    expect(failed.status).toBe(500);

    const result = await forwardPending(env);
    expect(result.failed).toBe(0);
    expect(result.forwarded).toBeGreaterThanOrEqual(1);
    expect((await inbox(delivery))?.forwarded_at).not.toBeNull();
    expect((await stateOf(1204))?.turn).toMatch(/^(ai|waiting)$/);
    expect(await forwardPending(env), "渡すものが残っていない").toEqual({
      forwarded: 0,
      failed: 0,
      skipped: 0,
      more: false,
    });
  });

  it("渡し直しで指揮に届かなければ、印を付けず、失敗の回数を数える", async () => {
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
    await forwardPending(env);
  });

  it("生存の知らせを指揮へ渡し、AI の番の期限を延ばす", async () => {
    const t = Date.now();
    // 指揮 main はほかのテストと共有で、関門の枠が埋まっていることがあるので、回を取った AI の番を直に置く
    // 今の期限は、知らせで延びた後の期限（受けた時刻 + AI_DEADLINE_MS）より前に置く
    const before = t + AI_DEADLINE_MS / 2;
    await runInDurableObject(director(), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
         VALUES (1206, 'ai', ?, 0, 1, 1, NULL)`,
        before,
      );
    });

    const response = await postSignal({
      kind: "alive",
      session_id: `session-heartbeat-${t}`,
      hook: "PostToolUse",
      tool: "Bash",
      at: new Date(t).toISOString(),
      issue: 1206,
      round: 1,
    });
    expect(response.status).toBe(200);
    const signal = await env.DB.prepare("SELECT id FROM session_signals WHERE session_id = ?")
      .bind(`session-heartbeat-${t}`)
      .first<{ id: number }>();
    const row = await inbox(`signal:${signal!.id}`);
    expect(row?.forwarded_at, "知らせの行の id で受け箱に入り、渡せた").not.toBeNull();
    expect((await stateOf(1206))!.deadline!, "期限が延びた").toBeGreaterThan(before);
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
