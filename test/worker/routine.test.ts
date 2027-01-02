import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { MAX_RECLAIMS, sha256 } from "../../src/dispatch/claim-store.ts";
import { handleClaim } from "../../src/dispatch/routine.ts";
import { interactiveNote } from "../../src/flow/core/interactive-note.ts";
import { leftoversNote } from "../../src/flow/core/leftovers.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import {
  AI_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  ROUTINE_PR_AUTHOR,
  SONAR_CHECK,
  START_DEADLINE_MS,
} from "../../src/flow/core/rules.ts";
import { type Job, JOBS } from "../../src/flow/core/types.ts";
import { JOB_GUIDES } from "../../src/flow/guides.ts";
import worker from "../../src/index.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { fires, GO, implemented, label, openPull, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 合図から実装の回 1 を起動する（まだ取られていない）。オーケストレーターは試験ごとに別のもの */
async function seed(issue: number, mode: Mode = "live", f?: Factory): Promise<Factory> {
  const factory = f ?? (await Factory.create(mode));
  await label(factory, issue, GO);
  await factory.settle();
  expect(await factory.planOf(issue)).toMatchObject({ phase: "implement-wait", run: 1 });
  return factory;
}

/** Worker の入り口を、試験のオーケストレーターに向けた env で呼ぶ */
async function call(f: Factory, path: string, body: unknown, headers: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    f.workerEnv(),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const bearer = (auth: string | null): Record<string, string> =>
  auth === null ? {} : { authorization: `Bearer ${auth}` };
const claim = (
  f: Factory,
  issue: number,
  run: number,
  key: string | null = env.ROUTINE_CLAIM_KEY,
) => call(f, "/claim", { issue, run }, bearer(key));
const done = (f: Factory, issue: number, run: number, outcome: string, token: string | null) =>
  call(f, "/done", { issue, run, outcome }, bearer(token));

type Claimed = { claimed: true; action: string; job: string; token: string; done_url: string };

async function claimToken(f: Factory, issue: number, run: number): Promise<string> {
  const response = await claim(f, issue, run);
  const body = await response.json<Claimed>();
  expect(body.claimed).toBe(true);
  await f.settle();
  return body.token;
}

const UNCOUNTED_STATUSES = [
  { creator: "mergify[bot]", context: null },
  { creator: null, context: "Trunk Merge Protection" },
];

const UNCOUNTED = [
  { app: "mergify", checks: null },
  {
    app: ROUTINE_PR_AUTHOR.replace("[bot]", ""),
    checks: ["merge-approval", "Trunk Merge Protection", "checks-passed"],
  },
];

describe("手順の文（/claim の guides）", () => {
  it("どの仕事にも手順があり、手順が参照する同じディレクトリの手順も入っている", () => {
    for (const job of [...JOBS, "start"]) expect(JOB_GUIDES[`${job}.md`], job).toMatch(/^# /u);
    for (const [name, text] of Object.entries(JOB_GUIDES)) {
      for (const link of text.matchAll(/\]\(([a-z0-9-]+\.md)(?:#[^)]*)?\)/gu)) {
        expect(Object.keys(JOB_GUIDES), `${name} → ${link[1]}`).toContain(link[1]);
      }
    }
  });

  it("ツールの名前を書かない（どのリポジトリにも同じ手順を渡すので、名前は答えの tools で渡す）", () => {
    // 仕組みのファイルの一覧のパス（refine.md の `.mergify.yml`）は、ツールの読み方ではない。SONAR_CHECK（fix.md の表）は、
    // どのリポジトリでも同じ名前で、設定で替わらない
    const fixed = ["`.mergify.yml`", `\`${SONAR_CHECK.name}\``, `\`${SONAR_CHECK.appSlug}\``];
    for (const [name, text] of Object.entries(JOB_GUIDES)) {
      const rest = fixed.reduce((left, word) => left.replaceAll(word, ""), text);
      expect(rest, name).not.toMatch(/pullfrog|mergify|sonar|socket|dequeued/iu);
    }
  });

  it("調査の手順を渡す（JOB_GUIDES との一致だけでは、登録を忘れても通る）", async () => {
    const f = await seed(4002);
    const { guides } = await (await claim(f, 4002, 1)).json<{ guides: Record<string, string> }>();
    expect(guides["research.md"]).toMatch(/^# 仕事 `research`/u);
    await f.settle();
  });
});

describe("/claim の tools.review.mention", () => {
  it("REVIEW_MENTION が true のリポジトリでは、レビューを頼む文を渡す", async () => {
    const f = await seed(4002);
    f.extraVars = { ...f.extraVars, REVIEW_MENTION: "true" };
    const answer = await (await claim(f, 4002, 1)).json();
    expect(answer).toMatchObject({ tools: { review: { mention: "@pullfrog review" } } });
    await f.settle();
  });
});

describe("POST /claim の merge_mode と approval_kinds", () => {
  const HEAVY = ["守りを弱める", "リスクが高い"];
  const HIGH = [...HEAVY, "重いが取り消せる"];
  const BEHAVIOR = [...HIGH, "費用が増える", "大きい", "小さい"];
  it.each([
    ["all", "hitl", [...BEHAVIOR, "変わらない"]],
    ["behavior", "hitl", BEHAVIOR],
    ["high-risk", "hotl", HIGH],
    ["irreversible", "hotl", HEAVY],
    ["hotl", "hotl", [...HIGH, "費用が増える"]],
    [undefined, "hitl", BEHAVIOR],
  ])("「レビューする対象」が %s なら、merge_mode は %s", async (mode, merge_mode, kinds) => {
    const f = await seed(4002);
    if (mode !== undefined) f.extraVars = { ...f.extraVars, MERGE_MODE: mode };
    const response = await claim(f, 4002, 1);
    const expected = { claimed: true, merge_mode, approval_kinds: kinds };
    expect(await response.json()).toMatchObject(expected);
    await f.settle();
  });
});

describe("POST /claim の pair（2 体で実装してよいか）", () => {
  const setMode = (mode: string) =>
    env.DB.prepare(
      "INSERT INTO pair_mode_changes (mode, changed_by, changed_at) VALUES (?, 'boss', 0)",
    )
      .bind(mode)
      .run();

  /** 決まった仕事の回を取らせるオーケストレーターに向けて、/claim を呼ぶ */
  async function claimJob(job: Job, over: object = {}): Promise<Record<string, unknown>> {
    const director = { claim: () => Promise.resolve({ claimed: true, job, token: "done-token" }) };
    const request = new Request("https://worker.example/claim", {
      method: "POST",
      headers: bearer(env.ROUTINE_CLAIM_KEY),
      body: JSON.stringify({ issue: 4002, run: 1 }),
    });
    const fake = { ...env, DIRECTOR: { getByName: () => director }, ...over } as unknown as Env;
    const response = await handleClaim(request, fake);
    expect(response.status).toBe(200);
    return response.json();
  }

  it("行が無い・切・知らない値なら false。いちばん新しい行だけを見て、値を覚えない", async () => {
    expect(await claimJob("implement")).toMatchObject({ claimed: true, pair: false });
    for (const [mode, pair] of [
      ["on", true],
      ["off", false],
      ["on", true],
      ["both", false],
    ] as const) {
      await setMode(mode);
      expect(await claimJob("implement"), mode).toMatchObject({ claimed: true, pair });
    }
  });

  it("入なら、どのリポジトリの implement の回でも true。ほかの仕事では false", async () => {
    await setMode("on");
    for (const GITHUB_REPOSITORY of ["acme/one", "other/two"]) {
      for (const job of JOBS) {
        const answer = await claimJob(job, { GITHUB_REPOSITORY });
        expect(answer, `${GITHUB_REPOSITORY} ${job}`).toMatchObject({
          job,
          pair: job === "implement",
        });
      }
    }
  });

  it("入にしても、読めなくても、pair のほかの答えは変わらない", async () => {
    const { pair: off, ...before } = await claimJob("implement");
    await setMode("on");
    const { pair: on, ...after } = await claimJob("implement");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.exec("ALTER TABLE pair_mode_changes RENAME TO pair_mode_later");
    try {
      const { pair: unread, ...rest } = await claimJob("implement");
      expect([off, on, unread]).toEqual([false, true, false]);
      expect(after).toEqual(before);
      expect(rest).toEqual(before);
      expect(errors).toHaveBeenCalledOnce();
    } finally {
      await env.DB.exec("ALTER TABLE pair_mode_later RENAME TO pair_mode_changes");
      vi.restoreAllMocks();
    }
  });

  it("オーケストレーターから取った回でも true になり、取れなかった答えには入れない", async () => {
    await setMode("on");
    const f = await seed(4002);
    expect(await (await claim(f, 4002, 1)).json()).toMatchObject({ job: "implement", pair: true });
    expect(await (await claim(f, 4002, 1)).json()).toEqual({ claimed: false, action: "exit" });
    await f.settle();
  });
});

describe("POST /claim", () => {
  it("選んだ Merge Mode を、迷ったときの進め方として渡す", async () => {
    const f = await seed(4002);
    f.extraVars = { ...f.extraVars, MERGE_MODE: "hotl" };
    const response = await claim(f, 4002, 1);
    expect(await response.json()).toMatchObject({ claimed: true, merge_mode: "hotl" });
    await f.settle();
  });

  it("管理画面で足した指示を、見立ての基準に足して返す。読めなくても、回は取らせる", async () => {
    const f = await seed(4002);
    await env.DB.prepare(
      "INSERT INTO label_instructions (repository, instructions, changed_by, changed_at) VALUES (?, '決済は重く見る', 'boss', 0)",
    )
      .bind(FAKE_REPOSITORY)
      .run();
    try {
      const { guides } = await (await claim(f, 4002, 1)).json<{ guides: Record<string, string> }>();
      expect(guides["assess.md"]).toMatch(/risk:critical[\s\S]*決済は重く見る/u);
      expect({ ...guides, "assess.md": "" }).toEqual({ ...JOB_GUIDES, "assess.md": "" });
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await env.DB.exec("ALTER TABLE label_instructions RENAME COLUMN instructions TO later");
      const other = await seed(4003);
      expect(await (await claim(other, 4003, 1)).json()).toMatchObject({
        claimed: true,
        guides: JOB_GUIDES,
      });
      expect(errors).toHaveBeenCalled();
      await env.DB.exec("ALTER TABLE label_instructions RENAME COLUMN later TO instructions");
    } finally {
      vi.restoreAllMocks();
      await env.DB.exec("DELETE FROM label_instructions");
    }
  });

  it("2 つが同時に呼んでも、取れるのは 1 つだけ。取れた方に仕事の中身と合言葉を返す", async () => {
    const f = await seed(4001);
    const responses = await Promise.all([claim(f, 4001, 1), claim(f, 4001, 1)]);
    const bodies = await Promise.all(responses.map((r) => r.json<Record<string, unknown>>()));
    expect(responses.map((r) => r.status)).toEqual([200, 200]);

    const won = bodies.filter((b) => b.claimed === true);
    const lost = bodies.filter((b) => b.claimed === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ claimed: false, action: "exit" }]);
    expect(won[0]).toMatchObject({
      action: "work",
      issue: 4001,
      run: 1,
      job: "implement",
      done_url: "https://worker.example/done",
    });
    expect(won[0].token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(won[0].guides).toEqual(JOB_GUIDES);
    expect(won[0].auto_scope, "実装の回が、見立てより重いと分かったときに止まる線").toEqual({
      risk: "risk:moderate",
      effort: "effort:medium",
    });
    expect(won[0].explainer, "/done で解説を受けられる印").toBe(true);
    expect(won[0].merge_mode, "選んでいなければ慎重型").toBe("hitl");
    expect(won[0].tools).toEqual({
      ci: ["check", "pr-title"],
      review: {
        check: "pullfrog-approval",
        bot: "pullfrog[bot]",
        mention: null,
        rerun: "@pullfrog review",
      },
      queue: { check: "Mergify Merge Queue", failed_titles: ["Dequeued — checks failed"] },
      uncounted: UNCOUNTED,
      uncounted_statuses: UNCOUNTED_STATUSES,
    });
    await f.settle();
    const view = await f.planOf(4001);
    expect(view).toMatchObject({ phase: "implementing", turn: "ai", run: 1 });
    expect(view?.nextAt, "次の見直しは生存の期限").toBeGreaterThan(
      Date.now() + AI_DEADLINE_MS - 60_000,
    );

    const stored = await runInDurableObject(f.stub, (_i, state) =>
      state.storage.sql.exec("SELECT token_hash FROM claims WHERE issue = 4001").one(),
    );
    expect(stored.token_hash, "合言葉そのものは持たず、ハッシュだけを持つ").not.toBe(won[0].token);
    expect(stored.token_hash).toMatch(/^[0-9a-f]{64}$/u);
    const logged = await env.DB.prepare(
      "SELECT run, job, claimed FROM routine_claims WHERE issue = ? ORDER BY claimed DESC",
    )
      .bind(4001)
      .all();
    expect(logged.results, "取れなかった呼び出しも D1 に残す").toEqual([
      { run: 1, job: "implement", claimed: 1 },
      { run: 1, job: null, claimed: 0 },
    ]);
  });

  it("古い回・新しすぎる回・台帳の無い Issue は「何もせずに終える」", async () => {
    const f = await seed(4002);
    // 起動した回 1 を取らないまま期限が過ぎ、回 2 を出し直した
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(4002)).toMatchObject({ turn: "ai", run: 2 });
    for (const [issue, run] of [
      [4002, 1],
      [4002, 3],
      [4999, 1],
    ]) {
      expect(await (await claim(f, issue, run)).json()).toEqual({
        claimed: false,
        action: "exit",
      });
    }
  });

  it("レビューの起こし直しの回も、回ごとに先の 1 つだけが取れる", async () => {
    const f = await Factory.create("live");
    await implemented(f, 4003);
    await f.advance(OUTSIDE_DEADLINE_MS);
    await f.settle();
    expect(fires(f, 4003)).toHaveLength(2);
    const first = await (await claim(f, 4003, 2)).json<Claimed>();
    expect(first).toMatchObject({ claimed: true, job: "rereview" });
    expect(await (await claim(f, 4003, 2)).json()).toEqual({ claimed: false, action: "exit" });
  });

  it("鍵が合わない・無いときは 401。鍵が空で置かれていれば、空の鍵でも通さない", async () => {
    const f = await seed(4004);
    for (const key of ["wrong-key", "", env.SIGNAL_KEY, null]) {
      expect((await claim(f, 4004, 1, key)).status, `鍵 ${key}`).toBe(401);
    }
    const response = await handleClaim(
      new Request("https://worker.example/claim", {
        method: "POST",
        headers: { authorization: "Bearer " },
        body: JSON.stringify({ issue: 4004, run: 1 }),
      }),
      { ...f.workerEnv(), ROUTINE_CLAIM_KEY: "" } as Env,
    );
    expect(response.status).toBe(401);
    await f.settle();
    expect(await f.planOf(4004), "回は取られていない").toMatchObject({
      phase: "implement-wait",
      run: 1,
    });
    expect(await f.claim(4004, 1), "正しい鍵なら、まだ取れる").toMatchObject({ claimed: true });
  });

  it("本文の形が合わなければ 400", async () => {
    const response = await exports.default.fetch("https://worker.example/claim", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}`,
      },
      body: JSON.stringify({ issue: "7", run: 1 }),
    });
    expect(response.status).toBe(400);
  });
});

describe("POST /claim の呼び直し", () => {
  it("取ったのと同じセッションの呼び直しは、取れたものとして答え、合言葉を足す（前の合言葉も効く）", async () => {
    const f = await seed(4005);
    const asSession = (sessionId?: string) =>
      call(
        f,
        "/claim",
        { issue: 4005, run: 1, ...(sessionId === undefined ? {} : { session_id: sessionId }) },
        bearer(env.ROUTINE_CLAIM_KEY),
      );
    const first = await (await asSession("session-a")).json<Claimed>();
    expect(first).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();
    const again = await (await asSession("session-a")).json<Claimed>();
    expect(again).toMatchObject({ claimed: true, action: "work", job: "implement" });
    expect(again.token, "合言葉はハッシュしか持たないので、出し直す").not.toBe(first.token);
    expect(MAX_RECLAIMS).toBe(5);
    for (let i = 1; i < MAX_RECLAIMS; i++) {
      expect(await (await asSession("session-a")).json()).toMatchObject({ claimed: true });
    }
    expect(await (await asSession("session-a")).json(), "足せる数を越えたら取れない").toEqual({
      claimed: false,
      action: "exit",
    });
    for (const other of ["session-b", undefined]) {
      expect(await (await asSession(other)).json(), `別のセッション ${other}`).toEqual({
        claimed: false,
        action: "exit",
      });
    }
    await f.settle();
    expect(await f.planOf(4005)).toMatchObject({ phase: "implementing", run: 1 });

    expect((await done(f, 4005, 1, "failed", first.token)).status, "前の合言葉も効く").toBe(200);
    expect((await done(f, 4005, 1, "failed", again.token)).status, "同じ /done").toBe(200);
    await f.settle();
    expect(await (await asSession("session-a")).json(), "終えた回は取れない").toEqual({
      claimed: false,
      action: "exit",
    });
    const logged = await env.DB.prepare(
      "SELECT claimed, session_id FROM routine_claims WHERE issue = ? ORDER BY received_at, rowid",
    )
      .bind(4005)
      .all();
    expect(logged.results).toEqual([
      ...Array.from({ length: MAX_RECLAIMS + 1 }, () => ({ claimed: 1, session_id: "session-a" })),
      { claimed: 0, session_id: "session-a" },
      { claimed: 0, session_id: "session-b" },
      { claimed: 0, session_id: null },
      { claimed: 0, session_id: "session-a" },
    ]);
  });

  it("取ったセッションでも、期限切れで出し直した後の古い回は取り直せない", async () => {
    const f = await seed(4006);
    const body = { issue: 4006, run: 1, session_id: "session-a" };
    const headers = bearer(env.ROUTINE_CLAIM_KEY);
    expect(await (await call(f, "/claim", body, headers)).json()).toMatchObject({ claimed: true });
    await f.settle();
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(4006)).toMatchObject({ turn: "ai", run: 2 });
    expect(await (await call(f, "/claim", body, headers)).json()).toEqual({
      claimed: false,
      action: "exit",
    });
  });
});

describe("POST /done", () => {
  it("合言葉が合えば終わり方をオーケストレーターに渡す。同じ /done を 2 回受けても、答えも状態も同じ", async () => {
    const f = await seed(4101);
    const token = await claimToken(f, 4101, 1);
    openPull(f, 4101, SHA(4101));

    const first = await done(f, 4101, 1, "pr-created", token);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toEqual({ done: true, issue: 4101, run: 1, outcome: "pr-created" });
    await f.settle();
    const after = await f.planOf(4101);
    expect(after, "レビュー待ち").toMatchObject({
      phase: "review-wait",
      turn: "outside",
      run: null,
    });

    const second = await done(f, 4101, 1, "pr-created", token);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(body);
    await f.settle();
    expect(await f.planOf(4101)).toEqual(after);

    const other = await done(f, 4101, 1, "failed", token);
    expect(other.status, "前と違う終わり方は断る").toBe(409);
    await f.settle();
    expect(await f.planOf(4101)).toEqual(after);
    const logged = await env.DB.prepare(
      "SELECT run, outcome, result FROM routine_dones WHERE issue = ? ORDER BY received_at, rowid",
    )
      .bind(4101)
      .all();
    expect(logged.results, "合言葉が合った /done を 1 回ずつ D1 に残す").toEqual([
      { run: 1, outcome: "pr-created", result: "accepted" },
      { run: 1, outcome: "pr-created", result: "duplicate" },
      { run: 1, outcome: "failed", result: "conflict" },
    ]);
  });

  it("確認事項で止まった: 答え待ちの人待ちにして state:needs-answer を写す（影なので記録だけ）", async () => {
    const f = await seed(4102, "shadow");
    const token = await claimToken(f, 4102, 1);
    expect((await done(f, 4102, 1, "blocked", token)).status).toBe(200);
    await f.settle();
    expect(await f.planOf(4102)).toMatchObject({
      phase: "human-wait",
      wait: "answer",
      turn: "human",
    });
    const actions = await rows<{ label_add: string | null; shadow: number; reason: string }>(
      "SELECT label_add, shadow, reason FROM director_actions WHERE issue = ? AND type = 'label' ORDER BY at, rowid",
      4102,
    );
    expect(actions.at(-1)).toEqual({
      label_add: '["state:needs-answer"]',
      shadow: 1,
      reason: "plan:human-wait",
    });
    expect(f.github.labelsOf(4102), "影なので GitHub には書かない").toEqual(
      GO.toSorted(byCodeUnit),
    );
  });

  it("comment_id は、その回に番号だけを持つ。形が合わなければ捨てて /done は受ける", async () => {
    const f = await seed(4104);
    const token = await claimToken(f, 4104, 1);
    const response = await call(
      f,
      "/done",
      { issue: 4104, run: 1, outcome: "blocked", comment_id: "問いの文" },
      bearer(token),
    );
    expect(response.status).toBe(200);
    await f.settle();
    expect(await f.planOf(4104)).toMatchObject({ phase: "human-wait", wait: "answer" });
    const commentIds = () =>
      runInDurableObject(f.stub, (_: unknown, state: DurableObjectState) => ({
        claims: state.storage.sql
          .exec("SELECT comment_id FROM claims WHERE issue = 4104")
          .toArray(),
        entries: state.storage.sql
          .exec("SELECT comment_id FROM human_entries WHERE issue = 4104")
          .toArray(),
      }));
    expect(await commentIds()).toEqual({
      claims: [{ comment_id: null }],
      entries: [{ comment_id: null }],
    });

    const g = await seed(4105);
    const token2 = await claimToken(g, 4105, 1);
    const ok = await call(
      g,
      "/done",
      { issue: 4105, run: 1, outcome: "blocked", comment_id: 77 },
      bearer(token2),
    );
    expect(ok.status).toBe(200);
    await g.settle();
    const held = await runInDurableObject(g.stub, (_: unknown, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "SELECT h.comment_id AS entry, c.comment_id AS claim FROM human_entries h JOIN claims c ON c.issue = h.issue WHERE h.issue = 4105",
        )
        .toArray(),
    );
    expect(held).toEqual([{ entry: 77, claim: 77 }]);
  });

  it("違う合言葉・合言葉が無いときは 401 で、何も変えない", async () => {
    const f = await seed(4103);
    const token = await claimToken(f, 4103, 1);
    const before = await f.planOf(4103);
    const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    for (const wrong of [flipped, "x", env.ROUTINE_CLAIM_KEY, null]) {
      expect((await done(f, 4103, 1, "failed", wrong)).status).toBe(401);
    }
    await f.settle();
    expect(await f.planOf(4103)).toEqual(before);
  });

  it("古い合言葉（出し直しで回が進んだ後）は断る。新しい回に古い合言葉を使っても通らない", async () => {
    const f = await seed(4104);
    const old = await claimToken(f, 4104, 1);
    // 生存が無いまま期限切れになり、回 2 を出し直した（まだ取られていない）
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(await f.planOf(4104)).toMatchObject({ turn: "ai", run: 2 });
    const stale = await done(f, 4104, 1, "failed", old);
    expect(stale.status, "回が古い").toBe(409);
    expect(
      await env.DB.prepare("SELECT result FROM routine_dones WHERE issue = ?").bind(4104).first(),
    ).toEqual({ result: "stale" });

    const fresh = await claimToken(f, 4104, 2);
    expect((await done(f, 4104, 2, "failed", old)).status, "古い合言葉は新しい回に効かない").toBe(
      401,
    );
    await f.settle();
    expect(await f.planOf(4104)).toMatchObject({ phase: "implementing", run: 2 });
    expect((await done(f, 4104, 2, "failed", fresh)).status).toBe(200);
    await f.settle();
    expect(await f.planOf(4104)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
  });

  it("本文の形が合わなければ 400", async () => {
    const response = await exports.default.fetch("https://worker.example/done", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer token" },
      body: JSON.stringify({ issue: 4105, run: 1, outcome: "merged" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("口ごとの鍵のヘッダ（同じホストへの Authorization に、プロキシが OTLP の鍵を差し込む環境）", () => {
  const OTLP_KEY = "test-otlp-key-injected-by-proxy";

  it("/claim は X-Factory-Claim-Key だけで決まる（Authorization に別の口の鍵があっても通り、正しい鍵があっても断る）", async () => {
    const f = await seed(4201);
    const ok = await call(
      f,
      "/claim",
      { issue: 4201, run: 1, session_id: "session-uuid-4201" },
      { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY, authorization: `Bearer ${OTLP_KEY}` },
    );
    expect(ok.status).toBe(200);
    const body = await ok.json<Claimed>();
    expect(body.claimed).toBe(true);
    expect(JSON.stringify(body), "鍵を応答に出さない").not.toContain(env.ROUTINE_CLAIM_KEY);
    const row = await env.DB.prepare(
      "SELECT session_id FROM routine_claims WHERE issue = ? AND claimed = 1",
    )
      .bind(4201)
      .first();
    expect(row, "名乗ったセッションの ID を残す").toEqual({ session_id: "session-uuid-4201" });

    await seed(4202, "live", f);
    for (const headers of [
      { "x-factory-claim-key": OTLP_KEY, authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}` },
      { "x-factory-claim-key": "", authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}` },
    ]) {
      const r = await call(f, "/claim", { issue: 4202, run: 1 }, headers);
      expect(r.status, JSON.stringify(Object.keys(headers))).toBe(401);
    }
    await f.settle();
    expect(await f.planOf(4202)).toMatchObject({ phase: "implement-wait", run: 1 });
  });

  it("/claim の paste（貼った指示文の版）を残す。送らない前の指示文は NULL で、どちらも回を取れる", async () => {
    const f = await seed(4204);
    await seed(4205, "live", f);
    const headers = { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY };
    for (const body of [
      { issue: 4204, run: 1, paste: 1 },
      { issue: 4205, run: 1 },
    ]) {
      const response = await call(f, "/claim", body, headers);
      expect(await response.json()).toMatchObject({ claimed: true });
    }
    await f.settle();
    const kept = await env.DB.prepare(
      "SELECT issue, paste FROM routine_claims WHERE issue IN (4204, 4205) ORDER BY issue",
    ).all();
    expect(kept.results).toEqual([
      { issue: 4204, paste: 1 },
      { issue: 4205, paste: null },
    ]);
  });

  it("/claim の session_id は任意。形が合わなければ捨てて、回は取らせる", async () => {
    const f = await seed(4203);
    const headers = { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY };
    for (const sessionId of ["", "a b", "x".repeat(201), 7]) {
      const r = await call(f, "/claim", { issue: 4203, run: 1, session_id: sessionId }, headers);
      expect(r.status, `session_id ${JSON.stringify(sessionId)}`).toBe(200);
    }
    await f.settle();
    const kept = await env.DB.prepare(
      "SELECT session_id FROM routine_claims WHERE issue = 4203 AND session_id IS NOT NULL",
    ).all();
    expect(kept.results, "形の合わない値は残さない").toEqual([]);
  });

  it("/done は X-Factory-Done-Token だけで決まる", async () => {
    const f = await seed(4204);
    const token = await claimToken(f, 4204, 1);
    openPull(f, 4204, SHA(4204));
    const body = { issue: 4204, run: 1, outcome: "pr-created" };
    const wrong = await call(f, "/done", body, {
      "x-factory-done-token": OTLP_KEY,
      authorization: `Bearer ${token}`,
    });
    expect(wrong.status, "Authorization に正しい合言葉があっても、口のヘッダが違えば断る").toBe(
      401,
    );
    await f.advance(MIN);
    await f.settle();
    expect(await f.planOf(4204)).toMatchObject({ run: 1, turn: "ai" });
    const ok = await call(f, "/done", body, {
      "x-factory-done-token": token,
      authorization: `Bearer ${OTLP_KEY}`,
    });
    expect(ok.status).toBe(200);
    expect(await ok.text(), "合言葉を応答に出さない").not.toContain(token);
    await f.settle();
    expect(await f.planOf(4204)).toMatchObject({ phase: "review-wait", run: null });
  });
});

type Fired = { issue: number; run: number; claim_url: string; claim_token: string };
/** 偽の /fire が受けた、その Issue の起動の文（新しい順） */
const launches = (f: Factory, issue: number): Fired[] =>
  fires(f, issue)
    .map((c) => JSON.parse((c.body as { text: string }).text) as Fired)
    .toReversed();
const withToken = (f: Factory, issue: number, run: number, token: string, sessionId?: string) =>
  call(
    f,
    "/claim",
    { issue, run, ...(sessionId === undefined ? {} : { session_id: sessionId }) },
    { "x-factory-claim-token": token },
  );

describe("起動の札（起動の文の claim_token で /claim を名乗る）", () => {
  const rejected = (port: string) =>
    rows(
      `SELECT reason, SUM(count) AS n FROM rejected_requests WHERE port = '${port}' GROUP BY reason ORDER BY reason`,
    );

  it("起動の文に、その回だけの札が入る。札で名乗れば、合言葉なしで取れる", async () => {
    const f = await seed(4101);
    const [fired] = launches(f, 4101);
    expect(fired).toMatchObject({ issue: 4101, run: 1, claim_url: "https://worker.example/claim" });
    expect(fired?.claim_token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const response = await withToken(f, 4101, 1, fired!.claim_token, "session-a");
    expect(await response.json()).toMatchObject({ claimed: true, job: "implement" });
    await f.settle();
    expect(await f.planOf(4101)).toMatchObject({ phase: "implementing", run: 1 });
    expect(await f.stub.claimAuth()).toMatchObject({ token: { count: 1 }, key: { count: 0 } });
  });

  it("別の Issue・別の回の札・知らない札は 401 で、回を取らない", async () => {
    await env.DB.prepare("DELETE FROM rejected_requests WHERE port = 'claim'").run();
    const f = await seed(4102);
    await seed(4103, "live", f);
    const token = launches(f, 4103)[0]!.claim_token;
    expect((await withToken(f, 4102, 1, token)).status, "別の Issue").toBe(401);
    expect((await withToken(f, 4103, 2, token)).status, "別の回").toBe(401);
    expect((await withToken(f, 4102, 1, "not-a-launch-token")).status, "知らない札").toBe(401);
    expect(
      await withToken(f, 4102, 1, env.ROUTINE_CLAIM_KEY).then((r) => r.status),
      "合言葉を札として",
    ).toBe(401);
    await f.settle();
    expect(await f.planOf(4102)).toMatchObject({ phase: "implement-wait", run: 1 });
    expect(await rejected("claim")).toEqual([{ reason: "bad-key", n: 4 }]);
    // 断った札は使った印を付けないので、本物はまだ名乗れる
    expect(await (await withToken(f, 4103, 1, token)).json()).toMatchObject({ claimed: true });
  });

  it("期限（起動から START_DEADLINE_MS）を過ぎた札は 401", async () => {
    await env.DB.prepare("DELETE FROM rejected_requests WHERE port = 'claim'").run();
    const f = await seed(4104);
    const token = launches(f, 4104)[0]!.claim_token;
    await f.advance(START_DEADLINE_MS);
    expect((await withToken(f, 4104, 1, token, "session-a")).status).toBe(401);
    expect(await rejected("claim")).toEqual([{ reason: "expired", n: 1 }]);
  });

  it("使った札は、別のセッション・名乗らないセッションには 401。同じセッションの取り直しは通す", async () => {
    await env.DB.prepare("DELETE FROM rejected_requests WHERE port = 'claim'").run();
    const f = await seed(4105);
    const token = launches(f, 4105)[0]!.claim_token;
    const first = await (await withToken(f, 4105, 1, token, "session-a")).json<Claimed>();
    expect(first).toMatchObject({ claimed: true });
    await f.settle();
    expect((await withToken(f, 4105, 1, token, "session-b")).status).toBe(401);
    expect((await withToken(f, 4105, 1, token)).status).toBe(401);
    const again = await (await withToken(f, 4105, 1, token, "session-a")).json<Claimed>();
    expect(again).toMatchObject({ claimed: true, job: "implement" });
    expect(await rejected("claim")).toEqual([{ reason: "used", n: 2 }]);
    expect((await done(f, 4105, 1, "failed", again.token)).status).toBe(200);
  });

  it("期限は最初に使うときだけ。15 分より後でも、回が終わっていなければ同じセッションの取り直しは通す", async () => {
    const f = await seed(4108);
    const token = launches(f, 4108)[0]!.claim_token;
    expect(await (await withToken(f, 4108, 1, token, "session-a")).json()).toMatchObject({
      claimed: true,
    });
    await f.settle();
    for (let i = 0; i < 2; i++) {
      await f.advance(10 * MIN);
      expect(await f.heartbeat(4108, 1, "session-a")).toBe(200);
      await f.settle();
    }
    expect(await f.planOf(4108)).toMatchObject({ phase: "implementing", run: 1 });
    expect(await (await withToken(f, 4108, 1, token, "session-a")).json()).toMatchObject({
      claimed: true,
      job: "implement",
    });
    expect((await withToken(f, 4108, 1, token, "session-b")).status).toBe(401);
  });

  it("起動し直し（5xx の後に /fire を呼び直す）では札を作り直し、前の札は効かない", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "server-error";
    await label(f, 4106, GO);
    await f.settle();
    f.fire.mode = "ok";
    for (let i = 0; i < 20 && launches(f, 4106).length < 2; i++) {
      await f.advance(5 * MIN);
      await f.settle();
    }
    const [latest, earlier] = launches(f, 4106);
    expect(latest?.claim_token).not.toBe(earlier?.claim_token);
    expect((await withToken(f, 4106, 1, earlier!.claim_token, "session-a")).status).toBe(401);
    expect(
      await (await withToken(f, 4106, 1, latest!.claim_token, "session-b")).json(),
    ).toMatchObject({
      claimed: true,
    });
  });

  it("札を見ない前の版のオーケストレーター（配った直後）が取らせた答えは、札で名乗った /claim では受けない", async () => {
    const oldDirector = {
      ...env,
      DIRECTOR: {
        getByName: () => ({
          claim: () => Promise.resolve({ claimed: true, job: "implement", token: "done-token" }),
        }),
      },
    } as unknown as Env;
    const request = new Request("https://worker.example/claim", {
      method: "POST",
      headers: { "content-type": "application/json", "x-factory-claim-token": "anything" },
      body: JSON.stringify({ issue: 4109, run: 1 }),
    });
    const response = await handleClaim(request, oldDirector);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("done-token");
  });

  it("札が無ければ、移す間は共有の合言葉でも取れる（どちらで通したかを残す）", async () => {
    const f = await seed(4107);
    const claimedAt = Date.now();
    expect(await (await claim(f, 4107, 1)).json()).toMatchObject({ claimed: true });
    await f.settle();
    const auth = await f.stub.claimAuth();
    expect(auth.key).toEqual({ count: 1, lastAt: claimedAt });
    expect(auth.token).toEqual({ count: 0, lastAt: null });
    // 合言葉で取った回に、起動の札で名乗っても、取ったのは前のセッション
    const token = launches(f, 4107)[0]!.claim_token;
    expect(await (await withToken(f, 4107, 1, token, "session-x")).json()).toEqual({
      claimed: false,
      action: "exit",
    });
  });
});

describe("起動の札と止め札", () => {
  it("止め札（paused）の間は、札を使わせずに帰す。回ごとの札で聞く /owner は stale", async () => {
    const f = await seed(4110);
    const token = launches(f, 4110)[0]!.claim_token;
    f.mode = "paused";
    expect(await (await withToken(f, 4110, 1, token, "session-a")).json()).toEqual({
      claimed: false,
      action: "exit",
    });
    f.mode = "live";
    const claimed = await (
      await withToken(f, 4110, 1, token, "session-a")
    ).json<{
      token: string;
    }>();
    expect(claimed, "止めている間に札を使った印を付けない").toMatchObject({ claimed: true });
    const ask = () =>
      call(
        f,
        "/owner",
        { session_id: "session-a", issue: 4110, run: 1 },
        { "x-factory-done-token": claimed.token },
      );
    expect(await (await ask()).json()).toEqual({ owner: "current" });
    f.mode = "paused";
    expect(await (await ask()).json()).toEqual({ owner: "stale" });
    const wrong = await call(
      f,
      "/owner",
      { session_id: "session-a", issue: 4110, run: 1 },
      { "x-factory-done-token": "not-a-run-token" },
    );
    expect(wrong.status, "止めていても、合わない札は 401").toBe(401);
  });

  const claimsOf = (issue: number) =>
    rows(
      "SELECT run, job, claimed, session_id FROM routine_claims WHERE issue = ? ORDER BY received_at, rowid",
      issue,
    );
  const EXIT = { claimed: false, action: "exit" };

  it("止めている間に届いた /claim を、取れなかったものとして残す。回・期限・札には触らず、外した後に取り直せる", async () => {
    const f = await seed(4111);
    const token = launches(f, 4111)[0]!.claim_token;
    const before = await f.planOf(4111);
    f.mode = "paused";
    expect(await (await withToken(f, 4111, 1, token, "session-a")).json()).toEqual(EXIT);
    expect(await (await claim(f, 4111, 1)).json(), "共有の合言葉").toEqual(EXIT);
    const lost = { run: 1, job: null, claimed: 0 };
    expect(await claimsOf(4111)).toEqual([
      { ...lost, session_id: "session-a" },
      { ...lost, session_id: null },
    ]);
    expect(await f.planOf(4111)).toEqual(before);
    const kept = await runInDurableObject(f.stub, (_i, state) => ({
      claims: state.storage.sql.exec("SELECT * FROM claims WHERE issue = 4111").toArray(),
      used: state.storage.sql
        .exec("SELECT used_by, used_at FROM launch_tokens WHERE issue = 4111")
        .toArray(),
    }));
    expect(kept).toEqual({ claims: [], used: [{ used_by: null, used_at: null }] });

    f.mode = "live";
    expect(
      await (await withToken(f, 4111, 1, token, "session-b")).json(),
      "別のセッションでも、まだ使っていない札",
    ).toMatchObject({ claimed: true });
  });

  it("止めている間に、止めていなければ通らない札で /claim しても、行を残さない。答えは同じ", async () => {
    const f = await seed(4112);
    await seed(4113, "live", f);
    const token = launches(f, 4112)[0]!.claim_token;
    const used = launches(f, 4113)[0]!.claim_token;
    expect(await (await withToken(f, 4113, 1, used, "session-a")).json()).toMatchObject({
      claimed: true,
    });
    f.mode = "paused";
    for (const [issue, run, given, why] of [
      [4112, 1, "not-a-launch-token", "知らない札"],
      [4112, 2, token, "別の回の札"],
      [4112, 1, used, "別の Issue の札"],
      [4113, 1, used, "ほかのセッションが使った札"],
    ] as const) {
      const response = await withToken(f, issue, run, given, "session-b");
      expect(response.status, why).toBe(200);
      expect(await response.json(), why).toEqual(EXIT);
    }
    await f.advance(START_DEADLINE_MS);
    expect(await (await withToken(f, 4112, 1, token)).json(), "期限を過ぎた札").toEqual(EXIT);
    // 受け口を通さずにオーケストレーターへ直に頼んでも、札を照らす
    const launch = await sha256(token);
    await runInDurableObject(f.stub, (director: Director) =>
      director.notePausedClaim({ issue: 4112, run: 1, launch }),
    );
    expect(await claimsOf(4112)).toEqual([]);
    expect(await claimsOf(4113), "止める前に取った行だけ").toEqual([
      { run: 1, job: "implement", claimed: 1, session_id: "session-a" },
    ]);
  });

  it("止めている間の記録に失敗しても、答えは変わらない（ログに出すだけ）", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const down = {
        ...env,
        DIRECTOR_MODE: "paused",
        DIRECTOR: {
          getByName: () => ({ notePausedClaim: () => Promise.reject(new Error("落ちている")) }),
        },
      } as unknown as Env;
      const request = new Request("https://worker.example/claim", {
        method: "POST",
        headers: { "content-type": "application/json", "x-factory-claim-token": "anything" },
        body: JSON.stringify({ issue: 4114, run: 1 }),
      });
      const response = await handleClaim(request, down);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(EXIT);
      expect(errors).toHaveBeenCalledOnce();
    } finally {
      errors.mockRestore();
    }
  });
});

describe("POST /done の leftovers（範囲の外にした仕事の知らせ）", () => {
  it("leftovers は、担当者に知らせるコメントを Issue に 1 つだけ書く。決まった文のコメントとは別に書く", async () => {
    const f = await Factory.create("live");
    await label(f, 4106, ["next:refine"]);
    await f.settle();
    const { token = "" } = await f.claim(4106, 1);
    const finish = () =>
      f.done(4106, 1, "refined-interactive", token, { leftovers: ["手順 3 が古いまま"] });
    expect(await finish()).toBe(200);
    await f.settle();
    expect(await finish(), "呼び直し").toBe(200);
    await f.settle();
    expect((f.github.comments.get(4106) ?? []).toSorted(byCodeUnit)).toEqual([
      interactiveNote(1),
      leftoversNote(1, ["手順 3 が古いまま"]),
    ]);
  });

  it("leftovers を積めなければ、終わりは受けたまま failed と答え、呼び直しで積む", async () => {
    const f = await seed(4107);
    const token = await claimToken(f, 4107, 1);
    openPull(f, 4107, SHA(4107));
    const body = { issue: 4107, run: 1, outcome: "pr-created", leftovers: ["残り"] };
    f.queueDown = true;
    const failed = await call(f, "/done", body, bearer(token));
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ done: true, leftovers: "failed" });
    f.queueDown = false;
    const again = await call(f, "/done", body, bearer(token));
    expect(await again.json()).toMatchObject({ done: true, leftovers: "queued" });
    await f.settle();
    expect(f.github.comments.get(4107)).toEqual([leftoversNote(1, ["残り"])]);
  });

  it("受けない /done の leftovers と、影のときは、コメントを書かない", async () => {
    const f = await seed(4108);
    await claimToken(f, 4108, 1);
    const body = { issue: 4108, run: 1, outcome: "pr-created", leftovers: ["残り"] };
    expect((await call(f, "/done", body, bearer("wrong"))).status).toBe(401);
    await f.settle();
    expect(f.github.comments.get(4108)).toBeUndefined();

    const g = await seed(4109, "shadow");
    const token = await claimToken(g, 4109, 1);
    expect((await call(g, "/done", { ...body, issue: 4109 }, bearer(token))).status).toBe(200);
    await g.settle();
    expect(g.github.comments.get(4109)).toBeUndefined();
  });
});
