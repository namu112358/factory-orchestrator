/**
 * 作られた Issue に見立てのラベルを付ける受け手（src/dispatch/issue-label.ts）。GitHub も Claude API も偽物で、キーは作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleIssueLabelBatch } from "../../src/dispatch/issue-label.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";

const REPO = "Acme/app";
const API_KEY = "sk-ant-test-not-a-real-key-QX77";
const NOW = 1_800_000_000_000;
const BODY = "本文-SECRET-MARK";
const CHOSEN = { risk: "risk:moderate", effort: "effort:medium", priority: "priority:p2" };
const LABELS = Object.values(CHOSEN);

type Call = { url: string; method: string; headers: Headers; body: any };

type World = {
  /** Issue を読むたびの、付いているラベル（最後のものを使い続ける） */
  labels?: string[][];
  claude?: (call: Call) => Response;
  /** ラベルを付ける呼び出しの答え（順に） */
  writes?: number[];
  issue?: Record<string, unknown>;
};

const answered = (over: Record<string, unknown> = {}): Response =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-6",
    content: [{ type: "text", text: JSON.stringify(CHOSEN) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1200, output_tokens: 80 },
    ...over,
  });

const OWN_LIMIT =
  "You have reached your specified API usage limits. You will regain access on 2027-01-01.";

const failed =
  (status: number, headers: Record<string, string> = {}) =>
  (): Response =>
    Response.json(
      { type: "error", error: { type: "x", message: `echo ${BODY}` } },
      { status, headers },
    );

function world(w: World = {}) {
  const calls: Call[] = [];
  const reads = [...(w.labels ?? [[]])];
  const writes = [...(w.writes ?? [])];
  const answer = (call: Call): Response => {
    if (call.url.startsWith("https://api.anthropic.com/"))
      return (w.claude ?? (() => answered()))(call);
    if (call.method === "POST") return Response.json([], { status: writes.shift() ?? 200 });
    const labels = (reads.length > 1 ? reads.shift() : reads[0]) ?? [];
    return Response.json({
      state: "open",
      title: "題",
      body: BODY,
      labels: labels.map((name) => ({ name })),
      ...w.issue,
    });
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const text = await request.text();
    const call = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: text === "" ? null : JSON.parse(text),
    };
    calls.push(call);
    return answer(call);
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    asked: () => calls.filter((c) => c.url.startsWith("https://api.anthropic.com/")),
    added: () => calls.filter((c) => c.url.endsWith("/labels")).map((c) => c.body.labels),
    calls,
  };
}

let privateJwk = "";
let publicJwk = "";

const LIVE = { DIRECTOR_MODE: "live", ISSUE_LABEL_WRITE: "true" };

async function run(
  w: ReturnType<typeof world>,
  over: Record<string, string> = LIVE,
  { issue = 7, attempts = 1, now = NOW } = {},
) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body: { kind: "issue-label", issue },
    ack: () => {
      state.acked = true;
    },
    retry: (o?: { delaySeconds?: number }) => {
      state.retried = o?.delaySeconds ?? 0;
    },
  };
  const scoped = {
    ...env,
    GITHUB_REPOSITORY: REPO,
    FIRE_PORTS_PRIVATE_KEY: privateJwk,
    ...over,
  } as unknown as Env;
  await handleIssueLabelBatch({ messages: [message] } as unknown as MessageBatch<unknown>, scoped, {
    fetch: w.fetch,
    now: () => now,
  });
  return state;
}

const row = (issue = 7) =>
  env.DB.prepare("SELECT * FROM issue_label_runs WHERE issue = ?").bind(issue).first();

const DONE = { acked: true, retried: null };

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  const key = await newKey();
  ({ privateJwk, publicJwk } = key);
  await storeClaudeKeys(publicJwk, "acme", API_KEY);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM claude_keys");
});

describe("Issue のラベル付け", () => {
  it("題と本文を Claude API に送り、選んだ 3 つを付ける。記録に本文とキーを残さない", async () => {
    const w = world();
    expect(await run(w)).toEqual(DONE);
    const [asked] = w.asked();
    expect(asked?.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(asked?.body).toMatchObject({ model: "claude-sonnet-5-6", fallbacks: "default" });
    expect(asked?.body.tools, "道具は渡さない").toBeUndefined();
    expect(asked?.body.system).toContain("risk:critical");
    expect(JSON.parse(asked?.body.messages[0].content)).toMatchObject({ title: "題", body: BODY });
    expect(w.added()).toEqual([LABELS]);
    const saved = await row();
    expect(saved).toMatchObject({
      repository: REPO,
      result: "written",
      labels: LABELS.join(","),
      added: LABELS.join(","),
      model: "claude-sonnet-5-6",
      calls: 1,
      input_tokens: 1200,
      output_tokens: 80,
      http_status: null,
    });
    expect(JSON.stringify(saved)).not.toContain(BODY);
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
  });

  it("管理画面で足した指示を、共通の基準の後に渡す。ほかのリポジトリの指示は渡さない", async () => {
    await env.DB.exec(
      "INSERT INTO label_instructions (repository, instructions, changed_by, changed_at) VALUES ('acme/app', '前の指示', 'boss', 0), ('acme/app', '決済は重く見る', 'boss', 1), ('acme/two', '別の指示', 'boss', 2)",
    );
    try {
      const w = world();
      await run(w);
      const system = String(w.asked()[0]?.body.system);
      expect(system).toMatch(
        /risk:critical[\s\S]*追加の指示[\s\S]*決済は重く見る[\s\S]*<\/criteria>/u,
      );
      expect(system).not.toMatch(/前の指示|別の指示/u);
    } finally {
      await env.DB.exec("DELETE FROM label_instructions");
    }
  });

  it("聞いている間に人が付けた種類は変えず、無い種類だけに付ける", async () => {
    const w = world({ labels: [[], ["priority:p0", "risk:critical"]] });
    await run(w);
    expect(w.added()).toEqual([["effort:medium"]]);
    expect(await row()).toMatchObject({ result: "written", added: "effort:medium" });
    const all = world({ labels: [[], ["priority:p1", "risk:minor", "effort:low"]] });
    await run(all, LIVE, { issue: 8 });
    expect(all.added()).toEqual([]);
    expect(await row(8)).toMatchObject({ result: "unchanged" });
  });

  it("もうそろっている・閉じた・PR なら、Claude API を呼ばない", async () => {
    for (const w of [
      world({ labels: [["priority:p1", "risk:minor", "effort:low"]] }),
      world({ issue: { state: "closed" } }),
      world({ issue: { pull_request: {} } }),
    ]) {
      expect(await run(w)).toEqual(DONE);
      expect(w.asked()).toEqual([]);
    }
  });

  it("影のとき・書く設定が無いときは、選んだものを記録するだけ", async () => {
    for (const [issue, over] of [
      [7, { ...LIVE, DIRECTOR_MODE: "shadow" }],
      [8, { DIRECTOR_MODE: "live" }],
    ] as const) {
      const w = world();
      expect(await run(w, over, { issue })).toEqual(DONE);
      expect(w.added()).toEqual([]);
      expect(await row(issue)).toMatchObject({ result: "recorded", labels: LABELS.join(",") });
    }
  });

  it("止め札・キーの無いアカウント・開けないキーでは、外へ何も出さない", async () => {
    const paused = world();
    expect(await run(paused, { ...LIVE, DIRECTOR_MODE: "paused" })).toEqual(DONE);
    const other = world();
    expect(await run(other, { ...LIVE, GITHUB_REPOSITORY: "else/app" })).toEqual(DONE);
    const locked = world();
    expect(await run(locked, { ...LIVE, FIRE_PORTS_PRIVATE_KEY: "" })).toEqual(DONE);
    expect([...paused.calls, ...other.calls, ...locked.calls]).toEqual([]);
    expect(await row()).toBeNull();
  });

  it("同じ Issue の頼みが 2 回届いても、1 回しか聞かない", async () => {
    await run(world());
    const again = world();
    expect(await run(again)).toEqual(DONE);
    expect(again.calls).toEqual([]);
  });

  it("GitHub に書けずに受け直しても、もう一度は聞かず、前に選んだものを付ける", async () => {
    const down = world({ writes: [502] });
    const first = await run(down);
    expect(first.acked).toBe(false);
    expect(first.retried).toBeGreaterThan(0);
    const back = world();
    expect(await run(back, LIVE, { attempts: 2 })).toEqual(DONE);
    expect(back.asked()).toEqual([]);
    expect(back.added()).toEqual([LABELS]);
    expect(await row()).toMatchObject({ result: "written", calls: 1 });
  });

  it("前の 1 日の回数の上限（50 回）を超えても聞く（費用の上限は、Claude Console で持つ）", async () => {
    await env.DB.prepare(
      `INSERT INTO issue_label_runs (repository, issue, result, calls, called_at, updated_at)
       VALUES (?1, 900, 'written', 50, ?2, ?2)`,
    )
      .bind(REPO, NOW)
      .run();
    const w = world();
    expect(await run(w)).toEqual(DONE);
    expect(w.added()).toEqual([LABELS]);
  });

  it("設定したモデルで聞く。Haiku には、別のモデルに回す指定を付けない", async () => {
    const w = world();
    await run(w, { ...LIVE, ISSUE_LABEL_MODEL: "claude-haiku-5-5" });
    const [asked] = w.asked();
    expect(asked?.body.model).toBe("claude-haiku-5-5");
    expect(asked?.body.fallbacks).toBeUndefined();
  });
});

describe("Claude API の答えと誤り", () => {
  it("Claude API の上限は Retry-After を待って受け直し、続けばあきらめる", async () => {
    const limited = world({ claude: failed(429, { "retry-after": "600" }) });
    expect(await run(limited)).toEqual({ acked: false, retried: 600 });
    expect(limited.asked(), "SDK の中でやり直さない").toHaveLength(1);
    expect(await row()).toMatchObject({ result: "retry", http_status: 429 });
    expect(await run(limited, LIVE, { attempts: 10 })).toEqual(DONE);
    expect(await row()).toMatchObject({ result: "gave-up", http_status: 429, calls: 2 });
  });

  it("受け直しの間に人がラベルをそろえたら、聞き直さず、記録を終わりにする", async () => {
    await run(world({ claude: failed(529) }), LIVE, { issue: 13 });
    expect(await row(13)).toMatchObject({ result: "retry" });
    const w = world({ labels: [["risk:low", "effort:s", "priority:p2"]] });
    expect(await run(w, LIVE, { issue: 13 })).toEqual(DONE);
    expect(w.asked()).toEqual([]);
    expect(await row(13)).toMatchObject({ result: "unchanged" });
  });

  it("断られたキー・要求は受け直さず、番号を残す。誤りの文（本文を含みうる）は記録に出さない", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [issue, status, result] of [
      [7, 401, "bad-key"],
      [8, 402, "billing"],
      [9, 400, "rejected"],
    ] as const) {
      const w = world({ claude: failed(status) });
      expect(await run(w, LIVE, { issue })).toEqual(DONE);
      expect(w.added()).toEqual([]);
      expect(await row(issue)).toMatchObject({ result, http_status: status });
    }
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain(BODY);
    expect(logged).not.toContain(API_KEY);
  });

  it.each([
    OWN_LIMIT,
    "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01.",
  ])("自分で決めた月の上限の 400 は、受け直さず、月の上限と残す: %s", async (message) => {
    const error = { type: "invalid_request_error", message };
    const w = world({ claude: () => Response.json({ type: "error", error }, { status: 400 }) });
    expect(await run(w)).toEqual(DONE);
    expect(w.added()).toEqual([]);
    expect(await row()).toMatchObject({ result: "spend-limit", http_status: 400 });
    expect(await env.DB.prepare("SELECT failure FROM claude_keys").first()).toEqual({
      failure: "spend-limit",
    });
  });

  it("断り・途中で切れた答え・一覧の外の値は使わない。形が合わなかっただけなら聞き直す", async () => {
    const wrong = [{ type: "text", text: JSON.stringify({ ...CHOSEN, priority: "priority:p0" }) }];
    for (const [issue, over] of [
      [7, { stop_reason: "refusal", content: [] }],
      [8, { stop_reason: "max_tokens" }],
      [9, { content: wrong }],
    ] as const) {
      const w = world({ claude: () => answered(over) });
      expect(await run(w, LIVE, { issue })).toEqual(DONE);
      expect(w.added()).toEqual([]);
      expect(await row(issue)).toMatchObject({ result: "unusable", input_tokens: 1200 });
    }
    const again = world({
      claude: () => answered({ stop_reason: "schema_enforcement_failed", content: [] }),
    });
    expect((await run(again, LIVE, { issue: 10 })).retried).toBeGreaterThan(0);
  });

  it("200 でも JSON でない答えは受け直し、答えの断片をログに出さない", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const headers = { "content-type": "application/json" };
    const w = world({ claude: () => new Response(BODY, { headers }) });
    expect((await run(w, LIVE, { issue: 12 })).retried).toBeGreaterThan(0);
    expect(errors.mock.calls.map((call) => call.map(String).join(" ")).join("\n")).not.toContain(
      BODY.slice(0, 8),
    );
  });

  it("断ったモデルの書きかけが前に残っていても、代わりのモデルの答えを読む", async () => {
    const content = [
      { type: "text", text: '{"risk":' },
      {
        type: "fallback",
        from: { model: "claude-sonnet-5-6" },
        to: { model: "claude-opus-4-8" },
        trigger: { type: "refusal" },
      },
      { type: "text", text: JSON.stringify(CHOSEN) },
    ];
    const w = world({ claude: () => answered({ content, model: "claude-opus-4-8" }) });
    expect(await run(w, LIVE, { issue: 11 })).toEqual(DONE);
    expect(w.added()).not.toEqual([]);
  });
});

describe("受け口", () => {
  it("Issue が作られたら、番号だけを積む（ほかの出来事では積まない）", async () => {
    const f = await Factory.create("live");
    const issue = { number: 7, title: "題", body: BODY, state: "open", labels: [] };
    const payload = { action: "opened", issue, sender: { login: "someone" } };
    expect((await f.webhook({ event: "issues", payload })).status).toBe(200);
    await f.webhook({ event: "issues", payload: { ...payload, action: "edited" } });
    expect(f.labelRequests).toEqual([{ kind: "issue-label", issue: 7 }]);
  });
});

const SECOND = "sk-ant-test-not-a-real-key-ZW88";
const HOUR = 60 * 60 * 1000;

const states = async () =>
  (
    await env.DB.prepare(
      "SELECT key_tail, failure, failed_status, rest_until, used_at FROM claude_keys ORDER BY rank, id",
    ).all()
  ).results;

describe("Claude API のキーを順に使う", () => {
  const keyIn = (headers: Headers) => (headers.get("authorization") ?? "").slice("Bearer ".length);
  /** キーごとの答え。無いキーは通る */
  const byKey = (answers: Record<string, () => Response>) =>
    world({ claude: ({ headers }) => (answers[keyIn(headers)] ?? answered)() });
  const used = (w: ReturnType<typeof world>) => w.asked().map((c) => keyIn(c.headers));
  const spent = (): Response =>
    Response.json(
      {
        type: "error",
        error: {
          type: "rate_limit_error",
          message: "x",
          details: { error_code: "enforced_spend_limit_reached" },
        },
      },
      { status: 429 },
    );

  const ownLimit = (): Response =>
    Response.json(
      { type: "error", error: { type: "invalid_request_error", message: OWN_LIMIT } },
      { status: 400 },
    );
  beforeEach(() => storeClaudeKeys(publicJwk, "acme", SECOND));

  it("1 番めが通れば、2 番めは使わない", async () => {
    const w = byKey({});
    await run(w);
    expect(used(w)).toEqual([API_KEY]);
    expect(await row()).toMatchObject({ result: "written", key_tail: "QX77" });
    expect(await states()).toMatchObject([
      { failure: null, used_at: NOW },
      { failure: null, used_at: null },
    ]);
  });

  it.each([
    ["無効", failed(401), "bad-key", HOUR],
    ["残高不足", failed(402), "billing", HOUR],
    ["組織の上限", spent, "spend-limit", HOUR],
    ["自分で決めた月の上限", ownLimit, "spend-limit", HOUR],
    ["回数の上限", failed(429, { "retry-after": "90" }), "rate-limited", 90_000],
    ["ほかの断り", failed(400), "refused", HOUR],
  ])(
    "1 番めが%sなら 2 番めで 1 回だけ付け、理由と休ませる間を残す",
    async (_, answer, failure, rest) => {
      const w = byKey({ [API_KEY]: answer });
      expect(await run(w)).toEqual(DONE);
      expect(used(w)).toEqual([API_KEY, SECOND]);
      expect(w.added()).toEqual([LABELS]);
      expect(await row()).toMatchObject({ result: "written", key_tail: "ZW88" });
      expect(await states()).toMatchObject([
        { key_tail: "QX77", failure, rest_until: NOW + rest },
        { key_tail: "ZW88", failure: null, used_at: NOW },
      ]);
    },
  );

  it("休ませている間は 2 番めから使い、明ければ 1 番めに戻る", async () => {
    await run(byKey({ [API_KEY]: failed(402) }));
    const resting = byKey({});
    await run(resting, LIVE, { issue: 8 });
    expect(used(resting)).toEqual([SECOND]);
    const back = byKey({});
    await run(back, LIVE, { issue: 9, now: NOW + HOUR });
    expect(used(back)).toEqual([API_KEY]);
    expect((await states())[0]).toMatchObject({ failure: null, rest_until: null });
  });

  it("サーバーの誤りでは次のキーに回さず、受け直す", async () => {
    const w = byKey({ [API_KEY]: failed(529) });
    expect((await run(w)).acked).toBe(false);
    expect(used(w)).toEqual([API_KEY]);
    expect(await states()).toMatchObject([{ failure: null }, { failure: null }]);
  });

  it("どれも同じ 400 なら問いの誤りと読み、キーを休ませない", async () => {
    const w = byKey({ [API_KEY]: failed(400), [SECOND]: failed(400) });
    expect(await run(w)).toEqual(DONE);
    expect(await row()).toMatchObject({ result: "rejected", key_tail: null });
    expect(await states()).toMatchObject([{ failure: null }, { failure: null }]);
  });

  it("どれも使えなくても、待てば通るものがあれば受け直す", async () => {
    const w = byKey({ [API_KEY]: failed(401), [SECOND]: failed(429, { "retry-after": "90" }) });
    expect(await run(w)).toEqual({ acked: false, retried: 90 });
    expect(w.added()).toEqual([]);
  });
});
