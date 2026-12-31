/**
 * 自己レビューとレビュー役の比べ（queries/self-review-pairs.sql・self-review-judge.sql）と、自己レビューの費用（self-review-costs.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import costs from "../../queries/self-review-costs.sql?raw";
import judge from "../../queries/self-review-judge.sql?raw";
import pairs from "../../queries/self-review-pairs.sql?raw";
import { MIN, run } from "./support/queries.ts";

const REPOSITORY = "owner/repo";
const START = Date.UTC(2027, 0, 1);
const SIZE = "- a.ts:1 — 400 行を超えるのに、分け方が残っている — 差分は 500 行";
const BUG = "- b.ts:2 — 壊れる入力がある — 400 行のファイルで落ちる";

afterEach(() =>
  env.DB.batch(
    ["local_findings", "local_activities", "otel_events"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  ),
);

type Review = { pr?: number; clone?: string; findings?: string };

const review =
  (name: "prereview" | "self-review") =>
  (
    head: string,
    verdict: "pass" | "stop",
    minute: number,
    { pr = 1, clone = "c1", findings = BUG }: Review = {},
  ) => {
    const word = verdict === "stop" ? `差し戻し\n${findings}` : "合格";
    const output =
      name === "prereview"
        ? `${word}\nprereview: verdict=${verdict} head=${head}`
        : `self-review: start=${new Date(START + (minute - 5) * MIN).toISOString()}\n${word}`;
    return env.DB.prepare(
      `INSERT INTO local_findings (repository, pr, clone, kind, name, verdict, head, output, at, received_at)
       VALUES (?, ?, ?, 'review', ?, ?, ?, ?, ?, 0)`,
    ).bind(REPOSITORY, pr, clone, name, verdict, head, output, START + minute * MIN);
  };
const reviewer = review("prereview");
const self = review("self-review");

const NONE = {
  repository: REPOSITORY,
  pairs: 1,
  reviewer_stops: 0,
  both_stops: 0,
  size_stops: 0,
  size_both: 0,
  other_stops: 0,
  other_both: 0,
  self_only_stops: 0,
  unreadable: 0,
};

it("最初の 1 回と見せ直し、行数だけの差し戻しとそれ以外、両者の合否を分けて数える", async () => {
  await env.DB.batch([
    self("a1", "stop", 1, { findings: SIZE }),
    reviewer("a1", "stop", 2, { findings: SIZE }),
    // 行数とほかの指摘が並べば、それ以外
    self("b1", "pass", 3, { pr: 2 }),
    reviewer("b1", "stop", 4, { pr: 2, findings: `${SIZE}\n${BUG}` }),
    self("c1", "stop", 5, { pr: 3 }),
    reviewer("c1", "pass", 6, { pr: 3 }),
    self("c2", "stop", 7, { pr: 3 }),
    reviewer("c2", "stop", 8, { pr: 3 }),
  ]);
  expect(await run(pairs)).toEqual([
    {
      ...NONE,
      side: "first",
      pairs: 3,
      reviewer_stops: 2,
      both_stops: 1,
      size_stops: 1,
      size_both: 1,
      other_stops: 1,
      self_only_stops: 1,
    },
    { ...NONE, side: "recheck", reviewer_stops: 1, both_stops: 1, other_stops: 1, other_both: 1 },
  ]);
});

it.each([
  ["レビュー役より後の自己レビュー", [reviewer("a1", "stop", 1), self("a1", "stop", 2)]],
  ["違う commit", [self("a1", "stop", 1), reviewer("a2", "stop", 2)]],
  ["違う PR", [self("a1", "stop", 1, { pr: 2 }), reviewer("a1", "stop", 2)]],
  ["違う clone", [self("a1", "stop", 1, { clone: "c2" }), reviewer("a1", "stop", 2)]],
  [
    "同じ commit の 2 回めのレビュー役",
    [reviewer("a1", "pass", 1), self("a1", "stop", 2), reviewer("a1", "stop", 3)],
  ],
])("%sは、組にしない", async (_, statements) => {
  await env.DB.batch(statements);
  expect(await run(pairs)).toEqual([]);
  expect(await run(judge)).toEqual([]);
});

it.each([
  ["差し戻しの後は数えない", "stop", []],
  ["合格の後は見せ直し", "pass", [{ side: "recheck", pairs: 1 }]],
] as const)(
  "別の clone の、組になっていない直前のレビューでも、%s",
  async (_, before, expected) => {
    await env.DB.batch([
      reviewer("a1", before, 1, { clone: "c2" }),
      self("a2", "stop", 2),
      reviewer("a2", "stop", 3),
    ]);
    expect(await run(pairs)).toMatchObject(expected);
    expect(await run(judge)).toHaveLength(expected.length);
  },
);

it("指摘を 1 つも読めない差し戻しは、それ以外に入れたうえで、別の列にも数える", async () => {
  await env.DB.batch([
    self("a1", "stop", 1),
    // 止めない指摘だけが読めても、止める指摘は読めていない
    reviewer("a1", "stop", 2, { findings: `理由だけの文\n止めない指摘:\n${SIZE}` }),
  ]);
  expect(await run(pairs)).toEqual([
    {
      ...NONE,
      side: "first",
      reviewer_stops: 1,
      both_stops: 1,
      other_stops: 1,
      other_both: 1,
      unreadable: 1,
    },
  ]);
  expect(await run(judge)).toEqual([]);
});

it("作り直した PR に載った前の PR の記録は、2 回数えない", async () => {
  await env.DB.batch(
    [1, 2].flatMap((pr) => [self("a1", "stop", 1, { pr }), reviewer("a1", "stop", 2, { pr })]),
  );
  expect(await run(pairs)).toMatchObject([{ side: "first", pairs: 1 }]);
});

it("判定に渡すのは組の番号と止める指摘の行だけで、対応は別に引ける", async () => {
  // 引用符・円記号・改行に見える文字も、そのまま渡す
  const odd = String.raw`- c.ts:3 — 壊れる入力がある — "\n" と \ で落ちる`;
  await env.DB.batch([
    self("abcdef0", "stop", 1, { findings: `${BUG}\n止めない指摘:\n- d.ts:4 — 好み — 名前` }),
    reviewer("abcdef0", "stop", 2, { findings: `${SIZE}\n${odd}\n止めない指摘:\n${BUG}` }),
    self("abcdef1", "stop", 3, { pr: 2 }),
    reviewer("abcdef1", "stop", 4, { pr: 2, findings: SIZE }),
    self("abcdef2", "pass", 5, { pr: 3 }),
    reviewer("abcdef2", "stop", 6, { pr: 3 }),
  ]);
  const pair = expect.any(Number);
  expect(await run(judge)).toEqual([
    { pair, a: `${SIZE}\n${odd}`, b: BUG },
    { pair, a: BUG, b: SIZE },
  ]);
  // docs/runbooks/self-review-compare.md の sed と同じ置き換え
  const key = judge.replace(/^SELECT pair, a, b /mu, "SELECT pair, side, size_only, reviewer_is ");
  expect(await run(key)).toEqual([
    { pair, side: "first", size_only: 0, reviewer_is: "a" },
    { pair, side: "first", size_only: 1, reviewer_is: "b" },
  ]);
});

let id = 0;
type Event = { tool?: string; cost?: number; agent?: boolean };

const event = (session: string, minute: number, { tool, cost, agent = false }: Event) => {
  id += 1;
  const attributes = { ...(tool && { tool_use_id: tool }), ...(agent && { agent_id: "x" }) };
  return env.DB.prepare(
    `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes, attribute_keys,
       resource, resource_keys, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', 0)`,
  ).bind(
    REPOSITORY,
    `e${id}`,
    tool ? "claude_code.tool_result" : "claude_code.api_request",
    START + minute * MIN,
    session,
    cost ?? null,
    JSON.stringify(attributes),
    JSON.stringify(Object.keys(attributes)),
  );
};
const command = (tool: string, clone = "c1") =>
  env.DB.prepare(
    `INSERT INTO local_activities (repository, pr, clone, kind, id, word, received_at)
     VALUES (?, 1, ?, 'bash', ?, 'other', 0)`,
  ).bind(REPOSITORY, clone, tool);

it("費用は、始まりから結果までの、そのセッションの本体の分だけを足し、その行までの合計も出す", async () => {
  await env.DB.batch([
    self("a1", "stop", 10),
    self("a2", "pass", 30),
    ...["t1", "t2"].map((tool) => command(tool)),
    command("other", "c2"),
    event("s1", 6, { tool: "t1" }),
    event("s1", 4, { cost: 100 }),
    event("s1", 7, { cost: 0.25 }),
    event("s1", 8, { cost: 100, agent: true }),
    event("s1", 9, { cost: 0.5 }),
    event("s1", 11, { cost: 100 }),
    // 同じ時間に別の clone で動いていたセッション
    event("s2", 6, { tool: "other" }),
    event("s2", 7, { cost: 100 }),
    event("s1", 26, { tool: "t2" }),
    event("s1", 27, { cost: 0.5 }),
  ]);
  const [first, second] = await run(costs);
  expect(first).toMatchObject({
    n: 1,
    head: "a1",
    started_at: START + 5 * MIN,
    sessions: 1,
    requests: 2,
    cost_usd: 0.75,
    measured: 1,
    total_usd: 0.75,
  });
  expect(second).toMatchObject({ n: 2, head: "a2", cost_usd: 0.5, measured: 2, total_usd: 1.25 });
});

it.each([
  ["2 つのセッションが動いていた", 2, ["s1", "s2"]],
  ["道具の記録が無い", 0, []],
])("%sときの費用は、0 でなく NULL にする", async (_, sessions, used) => {
  await env.DB.batch([
    self("a1", "stop", 10),
    event("s1", 7, { cost: 1 }),
    ...used.flatMap((session) => [command(session), event(session, 6, { tool: session })]),
  ]);
  expect(await run(costs)).toMatchObject([
    { sessions, requests: null, cost_usd: null, measured: 0, total_usd: null },
  ]);
});
