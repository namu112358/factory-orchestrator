import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isElsewhere, lostComment, mayHaveNewer } from "../../src/dispatch/core/split-answers.ts";
import {
  approvalComment,
  approvalMarker,
  approvedPlan,
  childBody,
  childPriority,
  isSplitRequest,
  parseSplitPlan,
  recordedApprover,
  restBody,
  splitComment,
  splitOrder,
  splitOriginOf,
  splitsAlone,
} from "../../src/flow/core/split.ts";
import { splitRequestOf } from "../../src/github/core/split-approval.ts";

const child = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  title: `${key} を足す`,
  goal: "使えるようにする",
  tasks: ["足す"],
  acceptance: ["テストが通る"],
  risk: "risk:moderate",
  effort: "effort:medium",
  ...over,
});

const plan = (over: Record<string, unknown> = {}) => ({
  children: [child("api", { after: ["store"] }), child("store")],
  covers: [{ criterion: "登録できる", by: ["store", "api"] }],
  ...over,
});

const errorsOf = (input: unknown): string => {
  const parsed = parseSplitPlan(input);
  return parsed.ok ? "" : parsed.errors.join("\n");
};

const parsedPlan = (input: unknown) => {
  const parsed = parseSplitPlan(input);
  assert.ok(parsed.ok);
  return parsed.plan;
};

describe("splitsAlone", () => {
  const whole = { risk: "risk:moderate", effort: "effort:medium" };

  it("分ける前の Issue と子の見立てが、どれも自動で進める範囲のときだけ", () => {
    assert.equal(splitsAlone(parsedPlan(plan({ whole })), ["priority:p2"]), true);
    assert.equal(splitsAlone(parsedPlan(plan()), []), false);
    assert.equal(splitsAlone(parsedPlan(plan({ whole })), ["effort:high"]), false);
    assert.equal(splitsAlone(parsedPlan(plan({ whole })), ["type:spike"]), false);
    const heavy = { ...whole, effort: "effort:high" };
    assert.equal(splitsAlone(parsedPlan(plan({ whole: heavy })), []), false);
  });
});

describe("parseSplitPlan", () => {
  it("形の合う案を受け、前の子が先に来る順に並べる", () => {
    const order = splitOrder(parsedPlan(plan()).children);
    assert.deepEqual(
      order?.map((c) => c.key),
      ["store", "api"],
    );
  });

  it("9 個以上・1 個だけ・大きすぎる子は受けない", () => {
    const many = Array.from({ length: 9 }, (_, i) => child(`c${i}`));
    const covers = [{ criterion: "登録できる", by: ["c0"] }];
    assert.notEqual(errorsOf(plan({ children: many, covers })), "");
    assert.equal(errorsOf(plan({ children: many.slice(0, 8), covers })), "");
    assert.match(errorsOf(plan({ children: many.slice(0, 1), covers })), /2 つ以上/u);
    const huge = [child("c0", { effort: "effort:huge" }), child("c1")];
    assert.match(errorsOf(plan({ children: huge, covers })), /effort/u);
  });

  it("残す仕事があれば、子は 1 個でもよい", () => {
    const { goal, tasks, acceptance } = child("x");
    const rest = { goal, tasks, acceptance };
    const covers = [{ criterion: "登録できる", by: ["store", "rest"] }];
    assert.equal(errorsOf({ children: [child("store")], rest, covers }), "");
  });

  it("循環・無い key・重なった key・割り当ての無い受入条件を断る", () => {
    const looped = [child("api", { after: ["store"] }), child("store", { after: ["api"] })];
    assert.match(errorsOf(plan({ children: looped })), /循環/u);
    const unknown = [child("api", { after: ["none"] }), child("store")];
    assert.match(errorsOf(plan({ children: unknown })), /無い key/u);
    assert.match(errorsOf(plan({ children: [child("api"), child("api")] })), /重なって/u);
    assert.match(errorsOf(plan({ covers: [{ criterion: "x", by: ["rest"] }] })), /covers/u);
    assert.notEqual(errorsOf(plan({ covers: [{ criterion: "x", by: [] }] })), "");
    assert.notEqual(errorsOf(plan({ covers: [] })), "");
  });

  it("自動コメントの印になる隠しコメントを、どの文にも書かせない", () => {
    const forged = "<!-- routines-metrics:main-ci sha=0 -->";
    assert.notEqual(errorsOf(plan({ children: [child("a", { goal: forged }), child("b")] })), "");
    assert.notEqual(errorsOf(plan({ covers: [{ criterion: forged, by: ["api"] }] })), "");
  });

  it("コメントに収まらない案を断る", () => {
    const long = Array.from({ length: 12 }, () => "あ".repeat(300));
    const children = Array.from({ length: 8 }, (_, i) =>
      child(`c${i}`, { tasks: long, acceptance: long, goal: "あ".repeat(1_000) }),
    );
    const covers = [{ criterion: "登録できる", by: ["c0"] }];
    assert.match(errorsOf(plan({ children, covers })), /長すぎる/u);
  });
});

describe("案のコメントと本文", () => {
  const id = "0123456789ab";

  it("認める 1 行と順番を書き、その 1 行を認めるコメントとして読む", () => {
    const comment = splitComment({ issue: 7, id, plan: parsedPlan(plan()) });
    assert.match(comment, /^<!-- routines-metrics:split /u);
    assert.match(comment, /1\. \*\*api を足す\*\*.*2 の後/u);
    assert.ok(comment.includes(`/split ${id}`));
    assert.equal(approvedPlan(` /split ${id}\n`), id);
  });

  it("承認を待つ案にだけ、AI が代わりに書いても承認と読まれないことを書く", () => {
    const note = /人が GitHub で書きます。AI が代わりに書くと、署名が付いて、承認と読まれません/u;
    const { goal, tasks, acceptance } = child("x");
    for (const rest of [undefined, { goal, tasks, acceptance }]) {
      const o = { issue: 7, id, plan: parsedPlan(plan({ rest })) };
      assert.match(splitComment(o), note);
      for (const auto of ["scope", "wide"] as const)
        assert.doesNotMatch(splitComment({ ...o, auto }), note);
    }
  });

  it("小さくても目的で分けた Issue に合うように、分ける理由は大きさだけにしない", () => {
    const small = child("a", { effort: "effort:low" });
    const comment = splitComment({
      issue: 7,
      id,
      plan: parsedPlan(
        plan({
          children: [small, { ...small, key: "b" }],
          covers: [{ criterion: "登録できる", by: ["a"] }],
        }),
      ),
    });
    assert.match(comment, /大きいか、目的が 2 つ以上ある/u);
  });

  it("設定の段で待たずに分ける案の取り消し方は、Epic にするか、元の Issue を狭めるかで変わる", () => {
    const { goal, tasks, acceptance } = child("rest");
    const rest = plan({ rest: { goal, tasks, acceptance } });
    const wide = (input: unknown) =>
      splitComment({ issue: 7, id, plan: parsedPlan(input), auto: "wide" });
    assert.match(wide(plan()), /`type:epic` を外して/u);
    assert.match(wide(rest), /「分ける前の本文」に戻して/u);
    assert.doesNotMatch(wide(rest), /type:epic/u);
    const inside = splitComment({ issue: 7, id, plan: parsedPlan(plan()), auto: "scope" });
    assert.match(inside, /危険度と手間が自動で進める範囲なので/u);
    assert.doesNotMatch(inside, /レビューする対象/u);
  });

  it("引用や、ほかの文のあるコメントは、認めたと読まない", () => {
    for (const body of [`/split ${id} でよい`, `> /split ${id}`, "/split", "/split XYZ", "はい"])
      assert.equal(approvedPlan(body), null, body);
  });

  it("AI の署名が付いたコメントは、認めたと読まない", () => {
    const signed = `/split ${id}\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_`;
    assert.equal(approvedPlan(signed), null);
  });

  it("狭めた本文は、2 回めに包み直さない", () => {
    const { goal, tasks, acceptance } = child("x");
    const next = restBody(id, { goal, tasks, acceptance }, "元の文");
    assert.ok(next?.includes("元の文"));
    assert.equal(restBody(id, { goal, tasks, acceptance }, next ?? ""), null);
  });

  it("元の本文を足すと上限を超えるなら、残りの仕事だけを書く", () => {
    const { goal, tasks, acceptance } = child("rest");
    const next = restBody(id, { goal, tasks, acceptance }, "あ".repeat(65_500)) ?? "";
    assert.ok(next.length < 65_536);
    assert.match(next, /テストが通る[\s\S]*編集の履歴/u);
  });

  it("子の本文に、照らすための印と元の Issue を書く", () => {
    const [first] = parsedPlan(plan()).children;
    assert.match(
      childBody(7, id, first!, true),
      /^<!-- routines-metrics:split-child issue=7 .*key=api/u,
    );
  });
});

it("子の、元の Issue を書いた人を信頼できたと読むのは、作るときに 2 行めへ残した印だけ", () => {
  const id = "0123456789ab";
  const [first] = parsedPlan(plan()).children;
  const trusted = childBody(7, id, first!, true);
  const without = childBody(7, id, first!, false);
  assert.equal(splitOriginOf(trusted), "trusted");
  assert.equal(splitOriginOf(trusted.replaceAll("\n", "\r\n")), "trusted");
  assert.equal(splitOriginOf(without), "untrusted");
  assert.equal(splitOriginOf(`${without}\n${trusted.split("\n")[1]}`), "untrusted");
  assert.equal(splitOriginOf(`## 目的\n${trusted}`), "untrusted");
  assert.equal(splitOriginOf("ふつうの本文"), null);
});

describe("childPriority", () => {
  it("元の優先度を写し、p0 は p1 にする", () => {
    assert.equal(childPriority(["type:feat", "priority:p3"]), "priority:p3");
    assert.equal(childPriority(["priority:p0", "priority:p2"]), "priority:p1");
    assert.equal(childPriority([]), null);
  });
});

describe("splitRequestOf", () => {
  const event = (over: Record<string, unknown> = {}, action = "created") => ({
    action,
    issue: { number: 7 },
    comment: { body: "/split 0123456789ab", user: { login: "Someone", type: "User" } },
    ...over,
  });

  it("人が新しく書いた認めるコメントだけを頼みにする", () => {
    assert.deepEqual(splitRequestOf("issue_comment", event()), {
      kind: "split-issue",
      issue: 7,
      plan: "0123456789ab",
      login: "someone",
    });
    assert.equal(splitRequestOf("issues", event()), null);
    assert.equal(splitRequestOf("issue_comment", event({}, "edited")), null);
    const pull = event({ issue: { number: 7, pull_request: {} } });
    assert.equal(splitRequestOf("issue_comment", pull), null);
    const bot = event({
      comment: { body: "/split 0123456789ab", user: { login: "x", type: "Bot" } },
    });
    assert.equal(splitRequestOf("issue_comment", bot), null);
  });
});

describe("GitHub の答えの読み方", () => {
  const row = (number: number, at: string) => ({ number, id: number, created_at: at });

  it("いちばん古い行が案より新しく、ページが埋まっているときだけ、次のページを読む", () => {
    const list = [row(3, "2031-01-03T00:00:00Z"), row(2, "2031-01-02T00:00:00Z")];
    assert.equal(mayHaveNewer(list, Date.parse("2031-01-01T00:00:00Z"), 2), true);
    assert.equal(mayHaveNewer(list, Date.parse("2031-01-03T00:00:00Z"), 2), false);
    assert.equal(mayHaveNewer(list, 0, 3), false);
  });

  it("別のリポジトリの親を見分ける", () => {
    assert.equal(isElsewhere("https://api.github.com/repos/Owner/Repo", "owner/repo"), false);
    assert.equal(isElsewhere("https://api.github.com/repos/other/repo", "owner/repo"), true);
    assert.equal(isElsewhere(null, "owner/repo"), false);
  });
});

describe("管理画面で認めた記録", () => {
  const id = "0123456789ab";
  const body = approvalComment(7, id, "boss");
  const mine = { id: 3, body, user: { login: "app[bot]" } };

  it("1 行めに Issue・案・認めた人が入る", () => {
    const first = `<!-- routines-metrics:split-approved issue=7 plan=${id} by=boss -->`;
    assert.equal(body.split("\n")[0], first);
    assert.match(body, /`boss` さんが、分割の案 `0123456789ab` を管理画面で認めました/u);
  });

  it("同じ案の、自分の書いた記録だけを見つける", () => {
    const find = (rows: unknown, of = id) =>
      lostComment(rows, approvalMarker(7, of), "app[bot]")?.id ?? null;
    const copied = { ...mine, id: 1, user: { login: "stranger" } };
    const quoted = { ...mine, id: 2, body: `> ${body}` };
    assert.equal(find([copied, quoted, null, mine]), 3);
    assert.equal(find([mine], "f".repeat(12)), null);
    assert.equal(find({}), null);
  });

  it("記録から、認めた人を読む", () => {
    assert.equal(recordedApprover(body), "boss");
    assert.equal(recordedApprover(`> ${body}`), null);
  });

  it("頼みの via は、無いか console だけを受ける", () => {
    const request = { kind: "split-issue", issue: 7, plan: id, login: "boss" };
    assert.equal(isSplitRequest(request), true);
    assert.equal(isSplitRequest({ ...request, via: "console" }), true);
    assert.equal(isSplitRequest({ ...request, via: "other" }), false);
  });
});
