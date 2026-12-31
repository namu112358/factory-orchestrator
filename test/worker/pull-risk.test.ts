/**
 * PR の危なさの判定（src/dispatch/pull-risk.ts）。GitHub も Claude API も偽物で、キーは作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import compare from "../../queries/pull-risk.sql?raw";
import { Factory } from "./support/factory.ts";
import { pullRequest } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";
import {
  type Json,
  BASE,
  limited,
  NOW,
  reading,
  reply,
  REPO,
  riskRows,
  runRisk,
  SHA,
  world,
} from "./support/risk-world.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";

let privateJwk = "";
let publicJwk = "";
const DONE = { acked: true, retried: null };

const run = (w: Parameters<typeof runRisk>[0], given: Parameters<typeof runRisk>[2] = {}) =>
  runRisk(w, privateJwk, given);

const rows = riskRows;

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
    expect(await rows(), "聞いた回数は、記録に残す").toMatchObject([
      { result: "moved-on", level: null, runs: 1 },
    ]);
    const w = world();
    await run(w, { attempts: 1 });
    expect(w.asked(), "同じ commit に戻れば聞き直す").toHaveLength(1);
    expect(await rows()).toMatchObject([{ result: "judged", runs: 2 }]);
  });
});

describe("Claude に聞いた回数と費用", () => {
  const shaOf = (n: number) => n.toString(16).padStart(40, "0");
  const push = async (n: number, { now = NOW, claude = () => reply() } = {}) => {
    const w = world({ pull: { head: { ref: "dev/x", sha: shaOf(n) } }, claude });
    expect(await run(w, { sha: shaOf(n), now })).toEqual(DONE);
    return w.asked().length;
  };
  const row = async (n: number) => (await rows()).find((r) => r["sha"] === shaOf(n));
  const past = (pr: number, given: { result: string; runs: number; cost: number }) =>
    env.DB.prepare(
      `INSERT INTO pull_risk_runs
         (repository, pr, sha, result, runs, cost_micros, ran_at, asked_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?7)`,
    )
      .bind(REPO, pr, shaOf(999), given.result, given.runs, given.cost, NOW - 1)
      .run();

  it("同じ PR の 6 回め・1 日の 31 回めでも聞く", async () => {
    for (let n = 1; n <= 31; n++) expect(await push(n, { now: NOW + n }), `${n} 回め`).toBe(1);
    const all = await rows();
    expect(all).toHaveLength(31);
    expect(all.every((r) => r["result"] === "judged" && r["runs"] === 1)).toBe(true);
  });

  it("その日の費用の合計が 20 ドルを超えた後でも聞く", async () => {
    await past(1, { result: "judged", runs: 1, cost: 25_000_000 });
    expect(await push(1)).toBe(1);
    expect(await row(1)).toMatchObject({ result: "judged", cost_micros: 5040 });
  });

  it.each(["daily-cap", "pull-cap"])(
    "前に %s と残った commit も、もう 1 度頼まれれば聞く",
    async (result) => {
      await past(7, { result, runs: 0, cost: 0 });
      expect(await push(999)).toBe(1);
      expect(await row(999)).toMatchObject({ result: "judged", level: "minor", runs: 1 });
    },
  );

  it("待つ間に同じ commit の判定が済んだら、聞かず、回数も足さない", async () => {
    const w = world();
    const first = w.fetch;
    let done = false;
    w.fetch = async (input, init) => {
      if (!done) {
        done = true;
        await run(world());
      }
      return first(input, init);
    };
    expect(await run(w)).toEqual(DONE);
    expect(w.asked()).toEqual([]);
    expect(await rows()).toMatchObject([{ result: "judged", runs: 1, cost_micros: 5040 }]);
  });

  it("かかった費用を残す。断られたか、届かなければ 0", async () => {
    await push(1);
    // 1000 × 4 + 200 × 0.2 + 50 × 20
    expect(await row(1)).toMatchObject({ cost_micros: 5040 });
    await push(2, { now: NOW + 1, claude: limited });
    expect(await row(2)).toMatchObject({ cost_micros: 0 });
    const lost = world({
      pull: { head: { ref: "dev/x", sha: shaOf(3) } },
      claude: () => Promise.reject(new TypeError("切れた")),
    });
    expect((await run(lost, { sha: shaOf(3), now: NOW + 2 })).retried).toBeGreaterThan(0);
    expect(await row(3)).toMatchObject({ result: "retry", cost_micros: 0 });
  });

  it("途中の問いまで答えて断られたら、それまでの費用を残し、聞き直した分を足す", async () => {
    const lost = () => Response.json({}, { status: 529 });
    const w = world({ claude: (_, nth) => (nth === 1 ? reading("none.ts") : lost()) });
    expect((await run(w)).retried).toBeGreaterThan(0);
    expect(await rows()).toMatchObject([{ result: "retry", runs: 1, cost_micros: 5040 }]);
    await run(world(), { attempts: 2 });
    expect(await rows()).toMatchObject([{ result: "judged", runs: 2, cost_micros: 10_080 }]);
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
  it("比べられる commit を組にして軽く外したものに印を付け、聞いた回数と費用は全部の行で数える", async () => {
    const check = (id: number, sha: string, name: string, conclusion: string) =>
      env.DB.prepare(
        `INSERT INTO check_results (id, repository, pr, sha, name, app_slug, conclusion, completed_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
      ).bind(id, REPO, sha, name, name === "risk" ? "judge" : "github-actions", conclusion, id);
    const mine = (pr: number, sha: string, level: string) =>
      env.DB.prepare(
        `INSERT INTO pull_risk_runs
           (repository, pr, sha, result, level, source, runs, cost_micros, asked_at, updated_at)
         VALUES (?, ?, ?, 'judged', ?, 'claude', 2, 5000, 0, 0)`,
      ).bind(REPO, pr, sha, level);
    const unjudged = (pr: number, sha: string, result: string) =>
      env.DB.prepare(
        `INSERT INTO pull_risk_runs (repository, pr, sha, result, asked_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 0)`,
      ).bind(REPO, pr, sha, result);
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
      // 判定できていない行（前の版が残した上限の行も）と、比べる相手の無い行も、費用に数える
      check(11, "s5", "risk-classify", "success"),
      check(12, "s5", "risk", "failure"),
      unjudged(4, "s5", "daily-cap"),
      unjudged(5, "s6", "pull-cap"),
      unjudged(5, "s7", "spend-limit"),
    ]);
    const { results } = await env.DB.prepare(compare).all();
    const one = { repository: REPO, commits: 1, pulls: 1, lighter: 0 };
    const pair = { ...one, level: "minor", source: "claude", runs: 2, cost_micros: 5000 };
    const none = { ...one, level: null, source: null, runs: 0, cost_micros: 0 };
    expect(results).toEqual([
      { ...none, current: null, commits: 2, examples: "#5" },
      { ...pair, current: "success", commits: 2, runs: 4, cost_micros: 10_000, examples: "#3" },
      { ...pair, current: null, examples: "#2" },
      { ...none, current: "failure", examples: "#4" },
      { ...pair, current: "failure", lighter: 1, examples: "#1" },
    ]);
  });
});
