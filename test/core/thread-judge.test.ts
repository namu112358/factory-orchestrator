/** レビューのスレッドの判定の、材料・答え・控えの決まり。値はすべて作り物。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  apiThreadAnswers,
  codeAround,
  type HeadFile,
  headFileOf,
  judgeMaterial,
  keptTexts,
  markOf,
  seenOf,
  settled,
  threadAnswers,
} from "../../src/dispatch/core/thread-judge.ts";
import type { ReviewThread } from "../../src/github/core/review-threads.ts";

const comment = (id: number, body = `文 ${id}`, editedAt: number | null = null) => ({
  id,
  author: "dev-a",
  account: "dev-a",
  by: "person" as const,
  at: 1,
  editedAt,
  url: `https://github.test/${id}`,
  body,
});
const thread = (id: string, over: Partial<ReviewThread> = {}): ReviewThread => ({
  id,
  path: "src/a.ts",
  line: 3,
  outdated: false,
  finding: comment(1),
  replies: [comment(2)],
  ...over,
});
const material = (over: Partial<Parameters<typeof judgeMaterial>[0]> = {}) =>
  judgeMaterial({
    pull: { number: 7, title: "題" },
    issues: [{ number: 3, title: "頼み", body: "目的" }],
    moreIssues: false,
    threads: [thread("t1")],
    files: new Map<string, HeadFile>([["src/a.ts", { content: "中身" }]]),
    diff: "差分",
    ...over,
  });
const partial = (over: Parameters<typeof material>[0]) =>
  material(over).threads.map((t) => t.partial);

describe("渡し切れなかった材料", () => {
  it("全部を渡せたスレッドだけを、欠けなしとする", () => {
    assert.deepEqual(partial({}), [false]);
    assert.deepEqual(seenOf([thread("t1")], material()), [
      { thread: "t1", mark: markOf(thread("t1")), whole: true },
    ]);
  });

  it("差分・Issue・やり取り・ファイルのどれかが欠けたら、印を付ける", () => {
    assert.deepEqual(partial({ diff: null }), [true]);
    assert.deepEqual(partial({ diff: "x".repeat(200_001) }), [true]);
    assert.deepEqual(partial({ moreIssues: true }), [true]);
    const long = { number: 3, title: "", body: "x".repeat(40_001) };
    assert.deepEqual(partial({ issues: [long] }), [true]);
    const talk = thread("t1", { replies: [comment(2, "x".repeat(20_001))] });
    assert.deepEqual(partial({ threads: [talk] }), [true]);
    assert.deepEqual(partial({ files: new Map([["src/a.ts", { problem: "大きい" }]]) }), [true]);
    assert.deepEqual(partial({ files: new Map() }), [true]);
  });

  it("消えたファイルは、欠けに数えない", () => {
    assert.deepEqual(partial({ files: new Map([["src/a.ts", { gone: true }]]) }), [false]);
  });

  it("合わせて大きすぎるファイルは、入らない分だけを外す", () => {
    const files = new Map(
      ["a", "b", "c", "d"].map((p) => [p, { content: "x".repeat(90_000) }] as const),
    );
    const threads = [...files.keys()].map((path) => thread(path, { path }));
    assert.deepEqual(partial({ files, threads }), [false, false, false, true]);
  });

  it("文字でないファイルを、消えたとも、読めたとも扱わない", () => {
    assert.deepEqual(headFileOf(null), { gone: true });
    assert.deepEqual(headFileOf("中身"), { content: "中身" });
    for (const body of ["PNG\0\0", "\uFFFDPNG", [], new ArrayBuffer(2), "x".repeat(100_001)])
      assert.ok("problem" in headFileOf(body));
  });
});

describe("待つ間の変化の印（markOf）", () => {
  it("返信が増えた・消えた・書き換えられたら変わる", () => {
    const before = markOf(thread("t1"));
    assert.equal(markOf(thread("t1")), before);
    assert.notEqual(markOf(thread("t1", { replies: [comment(2), comment(3)] })), before);
    assert.notEqual(markOf(thread("t1", { replies: [] })), before);
    assert.notEqual(markOf(thread("t1", { replies: [comment(2, "別", 5)] })), before);
    assert.notEqual(markOf(thread("t1", { finding: comment(1, "別", 5) })), before);
  });
});

describe("答えの読み方", () => {
  const close = { thread: "t1", verdict: "close", reason: "直っている" };
  const instruct = {
    thread: "t2",
    verdict: "instruct",
    reason: "残っている",
    where: "a.ts:3",
    change: "空を弾く",
    check: "a.test.ts",
  };
  const human = { thread: "t3", verdict: "human", reason: "争点", recommend: "おすすめ" };
  const read = (...threads: unknown[]) => [
    ...threadAnswers({ threads }, ["t1", "t2", "t3"]).values(),
  ];

  it("頼んだスレッドの、形の合う答えだけを使う", () => {
    assert.deepEqual(read(close, instruct, human), [close, instruct, human]);
    assert.deepEqual(read({ ...close, thread: "other" }, human), [human]);
    assert.deepEqual(
      read(
        { ...close, reason: " " },
        { ...instruct, check: undefined },
        { ...human, verdict: "later" },
        null,
      ),
      [],
    );
    assert.deepEqual(read({ ...close, reason: "x".repeat(2001) }), []);
    assert.equal(threadAnswers("閉じる", ["t1"]).size, 0);
  });

  it("同じスレッドに 2 つ答えたら、どちらも使わない", () => {
    assert.deepEqual(read(close, { ...human, thread: "t1" }, instruct), [instruct]);
    assert.deepEqual(read(close, { thread: "t1" }), []);
  });

  it("断られた・途中で切れた・JSON でない答えは使わない", () => {
    const text = JSON.stringify({ threads: [close] });
    assert.equal(apiThreadAnswers({ stop: "end_turn", text }, ["t1"]).size, 1);
    assert.equal(apiThreadAnswers({ stop: "max_tokens", text }, ["t1"]).size, 0);
    assert.equal(apiThreadAnswers({ stop: "end_turn", text: "close" }, ["t1"]).size, 0);
  });

  it("材料に欠けのあるスレッドの「閉じる」は、人に回す。ほかの答えはそのまま使う", () => {
    const given = { thread: "t1", verdict: "close", reason: "直っている" } as const;
    assert.equal(settled(given, true).verdict, "close");
    assert.deepEqual(
      [settled(given, false).answered, settled(given, false).verdict],
      ["close", "human"],
    );
    const [fix] = read(instruct);
    assert.ok(fix);
    assert.equal(settled(fix, false).verdict, "instruct");
    assert.match(
      settled(fix, false).instruction ?? "",
      /a\.ts:3[\s\S]*空を弾く[\s\S]*a\.test\.ts/u,
    );
  });
});

describe("指摘の場所の前後", () => {
  const content = Array.from({ length: 50 }, (_, i) => `行${i + 1}`).join("\n");

  it("前後 10 行を取る。場所が無い・読めないときは理由を返す", () => {
    const around = codeAround({ content }, 20);
    assert.ok("text" in around);
    assert.equal(around.text.split("\n").at(0), "行10");
    assert.equal(around.text.split("\n").at(-1), "行30");
    assert.deepEqual(codeAround({ content }, null), { dropped: "no-code" });
    assert.deepEqual(codeAround({ content }, 200), { dropped: "no-code" });
    assert.deepEqual(codeAround({ gone: true }, 3), { dropped: "no-code" });
    assert.deepEqual(codeAround({ problem: "大きい" }, 3), { dropped: "unread" });
    assert.deepEqual(codeAround(undefined, 3), { dropped: "unread" });
  });
});

describe("控えに残す文", () => {
  const decided = settled({ thread: "t1", verdict: "close", reason: "直っている" }, true);
  const texts = (over: Partial<ReviewThread>, reason = decided.reason) =>
    keptTexts(
      { thread: thread("t1", over), code: { text: "return 1;" }, settled: { ...decided, reason } },
      [],
    );

  it("秘密らしい名前のある文だけを残さず、どれを残さなかったかを残す。ほかの文は残す", () => {
    const kept = texts({ replies: [comment(2, "token を消した"), comment(3, "直した")] });
    assert.deepEqual(kept, {
      finding: "文 1",
      replies: [
        { by: "person", text: null },
        { by: "person", text: "直した" },
      ],
      code: "return 1;",
      reason: "直っている",
      instruction: null,
      dropped: [{ text: "reply:1", why: "secret-name" }],
    });
    assert.equal(texts({}, "secret が残る").reason, null);
  });

  it("長い返信がいくつあっても、判定の理由を残す。多すぎる返信は先のものから落とす", () => {
    const replies = Array.from({ length: 60 }, (_, i) => comment(i + 2, "長い文。".repeat(5000)));
    const kept = texts({ replies });
    assert.equal(kept.reason, "直っている");
    assert.equal(kept.replies.length, 60);
    assert.equal(kept.replies.filter(({ text }) => text !== null).length, 40);
    assert.equal(kept.replies.at(0)?.text, null);
    assert.ok(JSON.stringify(kept).length < 1_000_000);
    assert.deepEqual(kept.dropped.at(0), { text: "reply:1", why: "too-many" });
  });
});
