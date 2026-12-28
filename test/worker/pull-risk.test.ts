/**
 * PR の危なさの判定（src/dispatch/pull-risk.ts）。GitHub も Claude API も偽物で、キーは作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import compare from "../../queries/pull-risk.sql?raw";
import { handleIssueLabelBatch } from "../../src/dispatch/issue-label.ts";
import { clearRecords, Factory, pullRequest } from "./support/factory.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";

const REPO = "Acme/app";
const NOW = 1_800_000_000_000;
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const LIMIT =
  "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01.";

type Json = Record<string, any>;
type Call = { url: URL; method: string; accept: string; key: string; body: Json };

const reply = (over: Json = {}, risk = "minor"): Response =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: JSON.stringify({ risk, reasons: ["理由"] }) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 50 },
    ...over,
  });
const limited = () =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message: LIMIT } },
    { status: 400 },
  );
const reading = (path: string) =>
  reply({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path } }],
  });

type World = {
  /** false なら、基準のファイルが無い */
  criteria?: false;
  pull?: Json;
  files?: Record<string, string>;
  changed?: string[];
  diff?: Response;
  claude?: (call: Call, nth: number) => Response | Promise<Response>;
};

const CRITERIA = ".github/risk/criteria.md";

const plain = (text: string) =>
  new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });

function world(w: World = {}) {
  const calls: Call[] = [];
  const files: Record<string, string> = {
    ...(w.criteria === false ? {} : { [CRITERIA]: "基準の文" }),
    ...w.files,
  };
  const claudeCalls = () => calls.filter((c) => c.url.host === "api.anthropic.com");
  const contents = (name: string): Response => {
    const text = files[name];
    if (text === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    return text === "LISTING"
      ? Response.json([{ name: "a.ts", download_url: "https://example.test/a.ts?token=x" }])
      : plain(text);
  };
  const pull = {
    number: 7,
    state: "open",
    draft: false,
    title: "題",
    body: "Closes #3",
    changed_files: 1,
    head: { ref: "dev/x", sha: SHA },
    base: { ref: "main", sha: BASE },
    ...w.pull,
  };
  const changed = (w.changed ?? ["src/a.ts"]).map((filename) => ({ filename, status: "modified" }));
  const routes = new Map<string, () => Response>([
    ["pulls/7", () => Response.json(pull)],
    ["pulls/7.diff", () => w.diff ?? plain("差分の中身")],
    ["pulls/7/files", () => Response.json(changed)],
    ["issues/3", () => Response.json({ number: 3, title: "頼みの題", body: "頼みの本文" })],
    ["issues/404", () => Response.json({ message: "無い" }, { status: 404 })],
    ["issues/410", () => Response.json({ message: "無い" }, { status: 410 })],
  ]);
  const github = ({ url, accept }: Call): Response => {
    const path = decodeURIComponent(url.pathname).replace(`/repos/${REPO}/`, "");
    if (path.startsWith("contents/")) return contents(path.slice("contents/".length));
    const route = routes.get(accept.includes("diff") ? `${path}.diff` : path);
    if (route === undefined) throw new Error(`知らない口: ${path}`);
    return route();
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const text = await request.text();
    const call = {
      url: new URL(request.url),
      method: request.method,
      accept: request.headers.get("accept") ?? "",
      key: request.headers.get("authorization") ?? "",
      body: text === "" ? {} : (JSON.parse(text) as Json),
    };
    calls.push(call);
    if (call.url.host !== "api.anthropic.com") return github(call);
    return (w.claude ?? (() => reply()))(call, claudeCalls().length);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, asked: claudeCalls };
}

let privateJwk = "";
let publicJwk = "";
const DONE = { acked: true, retried: null };

async function run(
  w: ReturnType<typeof world>,
  { sha = SHA, attempts = 1, now = NOW, over = {} } = {},
) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body: { kind: "pull-risk", pr: 7, sha },
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  const scoped = {
    ...env,
    GITHUB_REPOSITORY: REPO,
    DIRECTOR_MODE: "live",
    FIRE_PORTS_PRIVATE_KEY: privateJwk,
    ...over,
  } as unknown as Env;
  await handleIssueLabelBatch({ messages: [message] } as unknown as MessageBatch<unknown>, scoped, {
    fetch: w.fetch,
    now: () => now,
  });
  return state;
}

const rows = async () => (await env.DB.prepare("SELECT * FROM pull_risk_runs").all()).results;

const levels = async () => Object.fromEntries((await rows()).map((r) => [r["sha"], r["level"]]));

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  ({ privateJwk, publicJwk } = await newKey());
  await storeClaudeKeys(publicJwk, "acme", "sk-ant-test-first-AAAA");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM claude_keys");
});

describe("PR の危なさの判定", () => {
  it("向き先の基準と、差分・閉じる Issue を渡し、答えを残す。PR には何も書かない", async () => {
    const w = world();
    expect(await run(w)).toEqual(DONE);
    const [asked] = w.asked();
    expect(asked?.body["system"]).toContain("基準の文");
    expect(JSON.parse(asked?.body["messages"][0].content)).toEqual({
      pull: { number: 7, title: "題", body: "Closes #3" },
      issues: [{ number: 3, title: "頼みの題", body: "頼みの本文" }],
      files: [{ filename: "src/a.ts", status: "modified" }],
      diff: "差分の中身",
    });
    expect(await rows()).toMatchObject([
      {
        repository: REPO,
        pr: 7,
        sha: SHA,
        result: "judged",
        level: "minor",
        source: "claude",
        reasons: '["理由"]',
        key_tail: "AAAA",
        input_tokens: 1200,
        output_tokens: 50,
      },
    ]);
    const github = w.calls.filter((c) => c.url.host !== "api.anthropic.com");
    expect(github.every((c) => c.method === "GET")).toBe(true);
    const read = github.filter((c) => c.url.pathname.includes("/contents/"));
    expect(read.every((c) => c.url.searchParams.get("ref") === "main")).toBe(true);
    await run(w);
    expect(w.asked(), "同じ commit は 1 度だけ聞く").toHaveLength(1);
  });

  it("1 本のキーが月の上限でも、次のキーで判定する", async () => {
    await storeClaudeKeys(publicJwk, "acme", "sk-ant-test-second-BBBB");
    const w = world({ claude: ({ key }) => (key.endsWith("AAAA") ? limited() : reply()) });
    expect(await run(w)).toEqual(DONE);
    expect(await rows()).toMatchObject([{ result: "judged", key_tail: "BBBB" }]);
  });

  it("どのキーも月の上限なら、受け直さずに理由を残す", async () => {
    const w = world({ claude: limited });
    expect(await run(w)).toEqual(DONE);
    expect(await rows()).toMatchObject([{ result: "spend-limit", level: null, http_status: 400 }]);
  });

  it("サーバーの誤りは受け直し、上限まで続けばあきらめる", async () => {
    const w = world({ claude: () => Response.json({}, { status: 529 }) });
    expect((await run(w)).retried).toBeGreaterThan(0);
    expect(await rows()).toMatchObject([{ result: "retry" }]);
    expect(await run(w, { attempts: 10 })).toEqual(DONE);
    expect(await rows()).toMatchObject([{ result: "gave-up", http_status: 529 }]);
  });

  it("ディレクトリを頼まれても、GitHub の一覧（中身を取る URL を含む）を渡さない", async () => {
    const w = world({
      files: { src: "LISTING" },
      claude: (_, nth) => (nth === 1 ? reading("src") : reply()),
    });
    await run(w);
    const last = w.asked().at(-1)?.body["messages"] as Json[];
    expect(last[2]?.["content"]).toMatchObject([{ is_error: true }]);
    expect(JSON.stringify(last)).not.toContain("download_url");
  });

  it("頼まれたファイルを向き先から読んで渡し、無いものは誤りとして返す", async () => {
    const w = world({
      files: { "src/b.ts": "b の中身" },
      claude: (_, nth) =>
        nth === 1 ? reading("src/b.ts") : nth === 2 ? reading("none.ts") : reply({}, "critical"),
    });
    await run(w);
    const last = w.asked().at(-1)?.body["messages"] as Json[];
    expect(last[2]?.["content"]).toMatchObject([{ content: "b の中身", is_error: false }]);
    const refs = w.calls
      .filter((c) => decodeURIComponent(c.url.pathname).endsWith("/src/b.ts"))
      .map((c) => c.url.search);
    expect(refs, "PR が変える前の中身").toEqual([`?ref=${BASE}`]);
    expect(last[4]?.["content"]).toMatchObject([{ is_error: true }]);
    expect(await rows()).toMatchObject([{ level: "critical", reads: 2, output_tokens: 150 }]);
  });

  it("読み続けても、決めた回数で道具を渡さずに答えさせる", async () => {
    const w = world({ claude: () => reading("none.ts") });
    await run(w);
    expect(w.asked()).toHaveLength(6);
    expect(w.asked().map((c) => c.body["tool_choice"].type)).toEqual([
      ...Array.from({ length: 5 }, () => "auto"),
      "none",
    ]);
    expect(await rows()).toMatchObject([{ level: "severe" }]);
  });

  it("持ち主のいるファイルを変える minor は moderate にする", async () => {
    await run(world({ files: { ".github/CODEOWNERS": "/src/ @acme/ops" } }));
    expect(await rows()).toMatchObject([{ level: "moderate", source: "claude" }]);
  });

  it("severe になった PR は、次の commit では聞かずに同じ段にする", async () => {
    await run(world({ claude: () => reply({}, "severe") }));
    const next = "c".repeat(40);
    const w = world({ pull: { head: { ref: "dev/x", sha: next } } });
    await run(w, { sha: next });
    expect(w.asked()).toEqual([]);
    expect((await rows()).find((r) => r["sha"] === next)).toMatchObject({
      level: "severe",
      source: "kept",
    });
  });

  it("無い Issue の番号は除き、残りの Issue か目的の節があれば聞く。どちらも無ければ severe", async () => {
    const w = world({ pull: { body: "Closes #3\nCloses #404\nCloses #410" } });
    await run(w);
    const { issues } = JSON.parse(w.asked()[0]?.body["messages"][0].content);
    expect(issues).toMatchObject([{ number: 3 }]);
    await env.DB.exec("DELETE FROM pull_risk_runs");
    await run(world({ pull: { body: "Closes #404" } }));
    expect(await rows()).toMatchObject([{ level: "severe", source: "rule" }]);
  });

  it("GitHub が返さない大きさの差分は、聞かずに severe にする", async () => {
    const w = world({ diff: Response.json({ message: "too large" }, { status: 406 }) });
    await run(w);
    expect(w.asked()).toEqual([]);
    expect(await rows()).toMatchObject([{ level: "severe", source: "rule" }]);
  });

  it("基準の無いリポジトリ・キーの無いアカウント・止め札・先へ進んだ PR では、聞かず、何も残さない", async () => {
    const none = world({ criteria: false });
    expect(await run(none)).toEqual(DONE);
    const w = world();
    expect(await run(w, { over: { DIRECTOR_MODE: "paused" } })).toEqual(DONE);
    expect(await run(w, { sha: "d".repeat(40) })).toEqual(DONE);
    await env.DB.exec("DELETE FROM claude_keys");
    expect(await run(w)).toEqual(DONE);
    expect([...none.asked(), ...w.asked()]).toEqual([]);
    expect(await rows()).toEqual([]);
  });
});

describe("PR の危なさの判定が重なったとき", () => {
  it.each([
    ["minor", "severe"],
    ["severe", "critical"],
  ])(
    "後の commit が %s で終わった後に、先の commit が %s で終わっても、後の commit と、その次に効く",
    async (light, heavy) => {
      const [second, third] = ["c".repeat(40), "d".repeat(40)];
      const at = (sha: string) => ({ pull: { head: { ref: "dev/x", sha } } });
      const first = world({
        claude: async () => {
          await run(world({ ...at(second), claude: () => reply({}, light) }), {
            sha: second,
            now: NOW + 1,
          });
          expect(await levels()).toMatchObject({ [second]: light });
          return reply({}, heavy);
        },
      });
      await run(first);
      expect(await levels()).toEqual({ [SHA]: heavy, [second]: heavy });
      const w = world(at(third));
      await run(w, { sha: third, now: NOW + 2 });
      expect(w.asked()).toEqual([]);
      expect(await levels()).toMatchObject({ [third]: heavy });
    },
  );

  it("後の commit が severe になっても、先の commit の軽い段は書き換えない", async () => {
    await run(world());
    const next = "c".repeat(40);
    const w = world({
      pull: { head: { ref: "dev/x", sha: next } },
      claude: () => reply({}, "severe"),
    });
    await run(w, { sha: next, now: NOW + 1 });
    expect(await levels()).toEqual({ [SHA]: "minor", [next]: "severe" });
  });

  it.each([
    ["軽い段", () => reply()],
    ["失敗", limited],
  ])("同じ commit の依頼が重なっても、severe を%sで消さない", async (_, late) => {
    const w = world({
      claude: async () => {
        await run(world({ claude: () => reply({}, "severe") }));
        return late();
      },
    });
    await run(w);
    expect(await rows()).toMatchObject([{ result: "judged", level: "severe" }]);
  });

  it("受け直すまでに先へ進んだ commit の、途中の行を残さない", async () => {
    await run(world({ claude: () => Response.json({}, { status: 529 }) }));
    await run(world({ pull: { head: { ref: "dev/x", sha: "c".repeat(40) } } }), { attempts: 2 });
    expect(await rows(), "聞いた回数は、上限の数えに残す").toMatchObject([
      { result: "moved-on", level: null, runs: 1 },
    ]);
    const w = world();
    await run(w, { attempts: 1 });
    expect(w.asked(), "同じ commit に戻れば聞き直す").toHaveLength(1);
    expect(await rows()).toMatchObject([{ result: "judged", runs: 2 }]);
  });
});

describe("Claude に聞く回数と費用の上限", () => {
  const shaOf = (n: number) => String(n).repeat(40);
  const push = async (n: number, { over = {}, now = NOW, claude = () => reply() } = {}) => {
    const w = world({ pull: { head: { ref: "dev/x", sha: shaOf(n) } }, claude });
    expect(await run(w, { sha: shaOf(n), now, over })).toEqual(DONE);
    return w.asked().length;
  };
  const results = async () =>
    Object.fromEntries((await rows()).map((r) => [String(r["sha"])[0], r["result"]]));

  it("1 つの PR の上限（既定 5）に達したら、聞かずに理由を残す", async () => {
    for (const n of [1, 2, 3, 4, 5]) expect(await push(n, { now: NOW + n })).toBe(1);
    expect(await push(6, { now: NOW + 6 })).toBe(0);
    expect((await rows()).find((r) => r["sha"] === shaOf(6))).toMatchObject({
      result: "pull-cap",
      level: null,
      runs: 0,
    });
    const more = { PULL_RISK_RUNS_PER_PULL: "6" };
    expect(await push(6, { now: NOW + 7, over: more }), "設定で増やせる").toBe(1);
  });

  it("1 日の上限は、ほかのリポジトリの分も合わせて数え、日本時間の次の日に戻る", async () => {
    const over = { PULL_RISK_RUNS_PER_DAY: "2" };
    await env.DB.prepare(
      `INSERT INTO pull_risk_runs (repository, pr, sha, result, runs, ran_at, asked_at, updated_at)
       VALUES ('Acme/other', 1, 'x', 'gave-up', 1, ?1, ?1, ?1)`,
    )
      .bind(NOW)
      .run();
    expect(await push(1, { over })).toBe(1);
    expect(await push(2, { over })).toBe(0);
    expect(await push(3, { over, now: NOW + 24 * 3_600_000 })).toBe(1);
    expect(await results()).toMatchObject({ 1: "judged", 2: "daily-cap", 3: "judged" });
  });

  it("失敗して受け直した分も数える", async () => {
    const over = { PULL_RISK_RUNS_PER_PULL: "1" };
    const failing = world({ claude: () => Response.json({}, { status: 529 }) });
    expect((await run(failing, { over })).retried).toBeGreaterThan(0);
    const w = world();
    expect(await run(w, { over, attempts: 2 })).toEqual(DONE);
    expect(w.asked()).toEqual([]);
    expect(await rows()).toMatchObject([{ result: "pull-cap", runs: 1 }]);
  });

  it("上限に達しても、前の commit の重い段は引き継ぐ", async () => {
    const over = { PULL_RISK_RUNS_PER_PULL: "1" };
    await push(1, { over, claude: () => reply({}, "severe") });
    expect(await push(2, { over, now: NOW + 1 })).toBe(0);
    expect(await levels()).toMatchObject({ [shaOf(2)]: "severe" });
  });

  it("先の commit の答えを待つ間に上限に達した commit にも、後から重い段を当てる", async () => {
    const over = { PULL_RISK_RUNS_PER_PULL: "1" };
    const claude = async () => {
      expect(await push(2, { over, now: NOW + 1 })).toBe(0);
      expect(await results()).toMatchObject({ 2: "pull-cap" });
      return reply({}, "severe");
    };
    const w = world({ pull: { head: { ref: "dev/x", sha: shaOf(1) } }, claude });
    await run(w, { sha: shaOf(1), over });
    expect((await rows()).find((r) => r["sha"] === shaOf(2))).toMatchObject({
      result: "judged",
      level: "severe",
      source: "kept",
    });
  });

  it("同時に始まっても、上限を超えて聞かない", async () => {
    const over = { PULL_RISK_RUNS_PER_DAY: "1" };
    const asked = await Promise.all([push(1, { over }), push(2, { over }), push(3, { over })]);
    expect(asked.reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  const cost = async (n: number) =>
    (await rows()).find((r) => r["sha"] === shaOf(n))?.["cost_micros"];

  it("聞き終わったら、費用をかかった額に直す。断られたら 0、届かなければ見積もりのまま", async () => {
    await push(1);
    // 1000 × 4 + 200 × 0.2 + 50 × 20
    expect(await cost(1)).toBe(5040);
    await push(2, { now: NOW + 1, claude: limited });
    expect(await cost(2)).toBe(0);
    const lost = world({
      pull: { head: { ref: "dev/x", sha: shaOf(3) } },
      claude: () => Promise.reject(new TypeError("切れた")),
    });
    expect((await run(lost, { sha: shaOf(3), now: NOW + 2 })).retried).toBeGreaterThan(0);
    expect(await cost(3)).toBeGreaterThan(1_000_000);
  });

  it("途中の問いまで答えて断られたら、それまでの費用を残す", async () => {
    const w = world({ claude: (_, nth) => (nth === 1 ? reading("none.ts") : limited()) });
    await run(w);
    expect(await rows()).toMatchObject([{ result: "spend-limit", cost_micros: 5040 }]);
  });

  it("その日の費用に、これから使いうる分を足して上限を超えるなら聞かず、次の日に戻る", async () => {
    const over = { PULL_RISK_USD_PER_DAY: "20" };
    await env.DB.prepare(
      `INSERT INTO pull_risk_runs
         (repository, pr, sha, result, cost_micros, ran_at, asked_at, updated_at)
       VALUES ('Acme/other', 1, 'x', 'judged', 19000000, ?1, ?1, ?1)`,
    )
      .bind(NOW)
      .run();
    expect(await push(1, { over })).toBe(0);
    expect(await results()).toMatchObject({ 1: "daily-cap" });
    expect(await push(2, { over, now: NOW + 24 * 3_600_000 })).toBe(1);
  });

  it("同時に始まった判定は、取り置いた費用で止まる", async () => {
    const over = { PULL_RISK_USD_PER_DAY: "6" };
    const asked = await Promise.all([push(1, { over }), push(2, { over }), push(3, { over })]);
    expect(asked.reduce((sum, n) => sum + n, 0)).toBe(1);
  });
});

describe("受け口", () => {
  it("draft でない PR の Webhook で、番号と commit を積む", async () => {
    const f = await Factory.create("live");
    await f.webhook(pullRequest(3, 7, NOW, "opened"));
    await f.webhook(pullRequest(3, 7, NOW, "closed"));
    expect(f.labelRequests).toEqual([{ kind: "pull-risk", pr: 7, sha: "sha-7" }]);
  });
});

describe("今の判定との比べ（queries/pull-risk.sql）", () => {
  it("判定できた commit だけを組にし、軽く外したものに印を付ける", async () => {
    const check = (id: number, sha: string, name: string, conclusion: string) =>
      env.DB.prepare(
        `INSERT INTO check_results (id, repository, pr, sha, name, app_slug, conclusion, completed_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(id, REPO, sha, name, name === "risk" ? "judge" : "github-actions", conclusion, id);
    const mine = (pr: number, sha: string, level: string) =>
      env.DB.prepare(
        `INSERT INTO pull_risk_runs (repository, pr, sha, result, level, source, asked_at, updated_at)
         VALUES (?, ?, ?, 'judged', ?, 'claude', 0, 0)`,
      ).bind(REPO, pr, sha, level);
    await env.DB.prepare("DELETE FROM check_results").run();
    await env.DB.batch([
      check(1, "s1", "risk-classify", "success"),
      check(2, "s1", "risk", "failure"),
      mine(1, "s1", "minor"),
      check(3, "s2", "risk-classify", "failure"),
      check(4, "s2", "risk", "failure"),
      mine(2, "s2", "minor"),
      // 落ちた後に流し直して通ったら、後の結果を使う
      check(5, "s3", "risk-classify", "failure"),
      check(6, "s3", "risk", "failure"),
      check(7, "s3", "risk-classify", "success"),
      check(8, "s3", "risk", "success"),
      mine(3, "s3", "minor"),
      // 同じ PR の番号で例を埋めない
      check(9, "s4", "risk-classify", "success"),
      check(10, "s4", "risk", "success"),
      mine(3, "s4", "minor"),
    ]);
    const { results } = await env.DB.prepare(compare).all();
    const pair = { repository: REPO, level: "minor", source: "claude", commits: 1, pulls: 1 };
    expect(results).toEqual([
      { ...pair, current: "success", commits: 2, lighter: 0, examples: "#3" },
      { ...pair, current: "failure", lighter: 1, examples: "#1" },
    ]);
  });
});
