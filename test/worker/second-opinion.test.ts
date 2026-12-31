/**
 * リファインメントの後の 2 つめの見立て（src/dispatch/second-opinion.ts）。`/done` からオーケストレーター・キュー・偽の GitHub まで通し、
 * Claude API だけを偽にする
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleDone } from "../../src/dispatch/routine.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";

const SEEN = { risk: "risk:minor", effort: "effort:medium", priority: "priority:p2" };
const HEAVY = { risk: "risk:severe", effort: "effort:low", priority: "priority:p1" };
const RAISED = ["risk:severe", "effort:medium", "priority:p2"];
const [ACCOUNT = ""] = FAKE_REPOSITORY.split("/");
const API_KEY = "sk-ant-test-not-a-real-key";
const WRITES = { ISSUE_LABEL_WRITE: "true" };

const answered = (chosen: unknown) => () =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-6",
    content: [{ type: "text", text: JSON.stringify(chosen) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 900, output_tokens: 40 },
  });
const failed = (status: number) => () =>
  Response.json({ type: "error", error: { type: "x", message: "x" } }, { status });

let privateJwk = "";
let publicJwk = "";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  await env.DB.exec("DELETE FROM label_reviews");
  ({ privateJwk, publicJwk } = await newKey());
  await storeClaudeKeys(publicJwk, ACCOUNT, API_KEY);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await env.DB.exec("DELETE FROM claude_keys");
});

/** 整えの回を取り、終わりを知らせる。claude は Claude API の答え */
async function refine(
  issue: number,
  claude: (signal: AbortSignal) => Response | Promise<Response>,
  {
    over = WRITES as Record<string, string>,
    labels = [] as string[],
    times = 1,
    together = false,
    before = undefined as undefined | ((f: Factory) => unknown),
  } = {},
) {
  const f = await Factory.create("live");
  await label(f, issue, [...labels, "next:refine"]);
  await f.settle();
  f.github.bodies.set(issue, "整えた後の本文");
  const claim = await f.claim(issue, 1, `session-${issue}`);
  await f.settle();
  await before?.(f);
  const asked: { model: string; messages: { content: string }[] }[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (!request.url.startsWith("https://api.anthropic.com/")) return f.github.fetch(request);
    expect(f.github.labelsOf(issue), "答えの前に実装へ進めない").not.toContain("next:implement");
    asked.push(await request.json());
    return claude(init?.signal ?? request.signal);
  };
  const done = () =>
    handleDone(
      new Request("https://worker.example/done", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-factory-done-token": claim.token as string,
        },
        body: JSON.stringify({ issue, run: 1, outcome: "refined", ...SEEN }),
      }),
      { ...f.workerEnv(), FIRE_PORTS_PRIVATE_KEY: privateJwk, ...over } as unknown as Env,
      { fetch: fetcher, now: () => Date.now() },
    );
  if (together) {
    for (const answer of await Promise.all([done(), done()])) expect(answer.status).toBe(200);
  } else for (let i = 0; i < times; i += 1) expect((await done()).status).toBe(200);
  await f.settle();
  return { asked, labels: f.github.labelsOf(issue).toSorted(byCodeUnit) };
}

const recorded = () =>
  env.DB.prepare(
    "SELECT result, refined, opinion, adopted, model, calls, http_status FROM label_reviews",
  ).first();
const list = (labels: Record<string, string>) => Object.values(labels).join(",");
const sorted = (...labels: string[]) => labels.toSorted(byCodeUnit);

describe("リファインメントの後の 2 つめの見立て", () => {
  it("重いほうを採って確定し、自動の範囲を越えれば実装に回さず人に渡す。両方の見立てを残す", async () => {
    const { asked, labels } = await refine(71001, answered(HEAVY));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.model).toBe("claude-sonnet-5-6");
    expect(asked[0]?.messages[0]?.content).toContain("整えた後の本文");
    expect(labels).toEqual(sorted("next:human", ...RAISED));
    expect(await recorded()).toEqual({
      result: "raised",
      refined: list(SEEN),
      opinion: list(HEAVY),
      adopted: RAISED.join(","),
      model: "claude-sonnet-5-6",
      calls: 1,
      http_status: null,
    });
  });

  it("危険度も手間も重くなければ、リファインメントの見立てで実装に進む", async () => {
    const light = { risk: "risk:minor", effort: "effort:low", priority: "priority:p1" };
    const { labels } = await refine(71002, answered(light));
    expect(labels).toEqual(expect.arrayContaining(["next:implement", ...Object.values(SEEN)]));
    expect(await recorded()).toMatchObject({ result: "agreed", adopted: list(SEEN) });
  });

  it("人の priority:p0 には触らず、重くなっても実装に進む", async () => {
    const { labels } = await refine(71003, answered(HEAVY), { labels: ["priority:p0"] });
    expect(labels).toEqual(expect.arrayContaining(["next:implement", "priority:p0", HEAVY.risk]));
    expect(labels).not.toContain(SEEN.priority);
  });

  it("「記録だけ」のリポジトリでは採らず、食い違いを残す", async () => {
    const { labels } = await refine(71004, answered(HEAVY), { over: {} });
    expect(labels).toEqual(expect.arrayContaining(["next:implement", SEEN.risk]));
    expect(await recorded()).toMatchObject({
      result: "ignored",
      opinion: list(HEAVY),
      adopted: list(SEEN),
    });
  });

  it("同じ /done を 2 回受けても、もう一度は聞かない", async () => {
    const { asked, labels } = await refine(71005, answered(HEAVY), { times: 2 });
    expect(asked).toHaveLength(1);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
  });

  it("もう確定した Issue では、答えを使わないので聞かず、採ったと残さない", async () => {
    const { asked } = await refine(71012, answered(HEAVY), {
      before: (f) =>
        runInDurableObject(f.stub, (_, state) => {
          state.storage.sql.exec("UPDATE plan_issues SET assessed_at = 1 WHERE issue = 71012");
        }),
    });
    expect(asked).toEqual([]);
    expect(await recorded()).toBeNull();
  });

  it("止めている間は聞かず、聞かなかったことを残す", async () => {
    const { asked } = await refine(71011, answered(HEAVY), {
      over: { ...WRITES, DIRECTOR_MODE: "paused" },
    });
    expect(asked).toEqual([]);
    expect(await recorded()).toMatchObject({ result: "paused", adopted: list(SEEN), calls: 0 });
  });

  it.each([
    ["支払いの問題", failed(402), "billing", 402],
    ["断られたキー", failed(401), "bad-key", 401],
    ["混み合い", failed(529), "unreachable", 529],
    ["一覧の外の答え", answered({ ...HEAVY, risk: "risk:none" }), "unusable", null],
  ])("%sなら、リファインメントの見立てで進め、理由を残す", async (_, claude, result, status) => {
    const { labels } = await refine(71006, claude);
    expect(labels).toEqual(expect.arrayContaining(["next:implement", ...Object.values(SEEN)]));
    expect(await recorded()).toMatchObject({
      result,
      opinion: "",
      adopted: list(SEEN),
      http_status: status,
    });
  });

  it("キーを開けなければ、聞かずに進め、理由を残す", async () => {
    const { asked, labels } = await refine(71007, answered(HEAVY), {
      over: { ...WRITES, FIRE_PORTS_PRIVATE_KEY: "" },
    });
    expect(asked).toEqual([]);
    expect(labels).toContain("next:implement");
    expect(await recorded()).toMatchObject({ result: "no-key", calls: 0 });
  });

  it("前の 1 日の回数の上限（50 回）を超えても聞く", async () => {
    const { asked, labels } = await refine(71013, answered(HEAVY), {
      before: (f) =>
        env.DB.prepare(
          `INSERT INTO label_reviews (repository, issue, run, result, refined, adopted, calls, updated_at)
           VALUES (?, 900, 1, 'agreed', '', '', 50, ?)`,
        )
          .bind(f.workerEnv().GITHUB_REPOSITORY, Date.now())
          .run(),
    });
    expect(asked).toHaveLength(1);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
  });

  it("答えの記録を残せなくても、重いほうを採る", async () => {
    await env.DB.exec(
      "CREATE TRIGGER no_note BEFORE UPDATE ON label_reviews BEGIN SELECT RAISE(ABORT, 'x'); END",
    );
    try {
      expect((await refine(71009, answered(HEAVY))).labels).toEqual(
        sorted("next:human", ...RAISED),
      );
    } finally {
      await env.DB.exec("DROP TRIGGER no_note");
    }
  });

  it("記録の表が無くても、回の終わりは落とさない", async () => {
    await env.DB.exec("ALTER TABLE label_reviews RENAME TO label_reviews_later");
    try {
      expect((await refine(71008, answered(HEAVY))).labels).toContain("next:implement");
    } finally {
      await env.DB.exec("ALTER TABLE label_reviews_later RENAME TO label_reviews");
    }
  });
});

describe("同じ /done が重なったとき", () => {
  /** GitHub の読みを、呼んだ順に遅らせる。status が 200 でなければ、読めない */
  const readsOf =
    (issue: number, ...plans: { after: number; status?: number }[]) =>
    (f: Factory) => {
      const real = f.github.fetch;
      vi.spyOn(f.github, "fetch").mockImplementation(async (input, init) => {
        const { url, method } = new Request(input, init);
        const plan =
          method === "GET" && url.endsWith(`/issues/${issue}`) ? plans.shift() : undefined;
        await scheduler.wait(plan?.after ?? 0);
        return plan?.status === undefined ? real(input, init) : Response.json({}, plan);
      });
    };

  it("答えを待つ間に同じ /done が重なっても、聞くのは 1 度で、記録と確定した見立てが合う", async () => {
    const slow = async () => {
      await scheduler.wait(300);
      return answered(HEAVY)();
    };
    const { asked, labels } = await refine(71010, slow, { together: true });
    expect(asked).toHaveLength(1);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
    expect(await recorded()).toMatchObject({ result: "raised", calls: 1 });
  });

  it("重なった /done の片方が GitHub を読めなくても、聞いているほうの答えを待つ", async () => {
    const slow = async () => {
      await scheduler.wait(300);
      return answered(HEAVY)();
    };
    const { asked, labels } = await refine(71013, slow, {
      together: true,
      before: readsOf(71013, { after: 0 }, { after: 100, status: 500 }),
    });
    expect(asked).toHaveLength(1);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
    expect(await recorded()).toMatchObject({ result: "raised", adopted: RAISED.join(",") });
  });

  /** 期限まで 1 秒の「途中」の記録を置き、0.5 秒後に期限を過ぎさせる */
  const dyingCall = (issue: number) => async () => {
    await env.DB.prepare(
      `INSERT INTO label_reviews (repository, issue, run, result, refined, adopted, calls, updated_at)
       VALUES (?2, ?4, 1, 'calling', ?1, ?1, 1, ?3)`,
    )
      .bind(list(SEEN), FAKE_REPOSITORY, Date.now() - 69_000, issue)
      .run();
    setTimeout(() => vi.setSystemTime(Date.now() + 2_000), 500);
  };

  it("落ちたと見て書く直前に、もう片方が決めていたら、上書きせずにそれを使う", async () => {
    const real = env.DB;
    const decide = () =>
      real
        .prepare("UPDATE label_reviews SET result = 'raised', adopted = ? WHERE issue = 71016")
        .bind(RAISED.join(","))
        .run();
    const racing = {
      prepare: (sql: string) => {
        const statement = real.prepare(sql);
        if (!sql.includes("INSERT INTO label_reviews")) return statement;
        return {
          bind: (...values: unknown[]) => ({
            run: () => decide().then(() => statement.bind(...values).run()),
          }),
        };
      },
      batch: (statements: D1PreparedStatement[]) => real.batch(statements),
    };
    const { asked, labels } = await refine(71016, answered(HEAVY), {
      before: dyingCall(71016),
      over: { ...WRITES, DB: racing as unknown as string },
    });
    expect(asked).toEqual([]);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
    expect(await recorded()).toMatchObject({ result: "raised", adopted: RAISED.join(",") });
  });

  it("聞いていたほうが途中で落ちていたら、待った後に、聞き直さず理由を残して進める", async () => {
    const { asked, labels } = await refine(71014, answered(HEAVY), {
      before: dyingCall(71014),
    });
    expect(asked).toEqual([]);
    expect(labels).toContain("next:implement");
    expect(await recorded()).toMatchObject({ result: "unreachable", adopted: list(SEEN) });
  });

  const LIGHT = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };

  it.each([
    [
      "GitHub を読めない",
      [{ after: 50, status: 500 }, { after: 600 }],
      [answered(HEAVY)],
      { result: "unreachable", calls: 0 },
    ],
    [
      "答えが 500",
      [{ after: 50 }, { after: 600 }],
      [failed(500), answered(HEAVY)],
      { result: "unreachable", calls: 1 },
    ],
    [
      "答えが軽い",
      [{ after: 50 }, { after: 600 }],
      [answered(LIGHT), answered(HEAVY)],
      { result: "agreed", calls: 1 },
    ],
  ])(
    "先のほうが決めた後に読み終わっても、聞き直さない（先のほうは%s）",
    async (_, reads, answers, recordedAs) => {
      const queue = [...answers];
      const { asked, labels } = await refine(71015, () => (queue.shift() ?? failed(500))(), {
        together: true,
        before: readsOf(71015, ...reads),
      });
      expect(asked).toHaveLength(recordedAs.calls);
      expect(labels).toEqual(expect.arrayContaining(["next:implement", ...Object.values(SEEN)]));
      expect(await recorded()).toMatchObject({ ...recordedAs, adopted: list(SEEN) });
    },
  );
});

describe("キーを複数登録したとき", () => {
  beforeEach(() => storeClaudeKeys(publicJwk, ACCOUNT, "sk-ant-test-not-a-real-key-ZW88"));
  const keyTail = () => env.DB.prepare("SELECT key_tail FROM label_reviews").first("key_tail");

  it("1 番めが使えなければ、次のキーの答えで重いほうを採り、答えたキーを残す", async () => {
    const queue = [failed(402), answered(HEAVY)];
    const { asked, labels } = await refine(71017, () => (queue.shift() ?? failed(500))());
    expect(asked).toHaveLength(2);
    expect(labels).toEqual(sorted("next:human", ...RAISED));
    expect(await recorded()).toMatchObject({ result: "raised", calls: 1 });
    expect(await keyTail()).toBe("ZW88");
  });

  it("次のキーは、1 番めが使った残りの時間しか待たない", { timeout: 10_000 }, async () => {
    const queue = [
      () => {
        vi.setSystemTime(Date.now() + 59_500);
        return failed(402)();
      },
      (signal: AbortSignal) =>
        new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("期限")));
        }),
    ];
    const { asked } = await refine(71018, (signal) => (queue.shift() ?? failed(500))(signal));
    expect(asked).toHaveLength(2);
    expect(await recorded()).toMatchObject({ result: "unreachable", adopted: list(SEEN) });
  });
});
