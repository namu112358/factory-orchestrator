/** `.mergify.yml` の条件の読み方と、マージの決まりの判定。値はすべて作り物（今の設定の読みだけ本物） */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import {
  type CheckRun,
  mergeFacts,
  onLowerLayer,
  type PullFacts,
} from "../../src/github/core/merge-facts.ts";
import { configFrom, judge } from "../../src/github/core/merge-protections.ts";
import { conditionsOf, outcomeOf } from "../../src/github/core/mergify-condition.ts";

const protectionsOf = (source: string) => configFrom(source).protections;

const REPO = "test-owner/test-repo";

const run = (name: string, conclusion: string | null, over: Partial<CheckRun> = {}): CheckRun => ({
  id: 1,
  name,
  conclusion,
  completed_at: "2031-01-06T09:00:00Z",
  app: { slug: "github-actions" },
  check_suite: { id: 1 },
  ...over,
});

const input = (
  over: Partial<PullFacts> = {},
  pull: Partial<PullFacts["pull"]> = {},
): PullFacts => ({
  repository: REPO,
  pull: {
    number: 7,
    title: "feat: 例",
    body: null,
    draft: false,
    changed_files: (over.files ?? [0]).length,
    user: { login: "someone" },
    labels: [{ name: "bug" }, { name: "work-in-progress" }],
    head: { ref: "topic", repo: { full_name: REPO } },
    base: { ref: "main" },
    ...pull,
  },
  files: [{ filename: "src/a.ts" }],
  reviews: [],
  writers: new Set(["owner"]),
  runs: [],
  statuses: [],
  commitsBehind: 0,
  queuePosition: -1,
  ...over,
});

const outcome = (raw: unknown, facts: PullFacts = input()) => {
  const [condition] = conditionsOf([raw]);
  assert.ok(condition);
  return outcomeOf(condition, mergeFacts(facts));
};

describe("条件の読み方", () => {
  // 公式の文書の「Operators on lists」の例
  for (const [text, expected] of [
    ["label = work-in-progress", "met"],
    ["label = enhancement", "unmet"],
    ["label != work-in-progress", "unmet"],
    ["label ~= ^work", "met"],
    ["-label ~= ^work", "unmet"],
    ["#label >= 2", "met"],
    ["#label < 2", "unmet"],
    ["base:main", "met"],
    ["base ~= (?i)^MAIN$", "met"],
    ["title ~= (?i)^FEAT: 例", "met"],
    [String.raw`base ~= ^(?:ma|x)[a-i]n$|\.`, "met"],
    ["-draft", "met"],
    ["queue-position=-1", "met"],
    ["#commits-behind=0", "met"],
  ] as const)
    it(`${text} は ${expected}`, () => assert.equal(outcome(text), expected));

  for (const text of [
    "milestone=v1",
    "-milestone=v1",
    "label",
    "label=",
    "-check-failure=",
    "draft=true",
    "label *= work*",
    "approved-reviews-by=@org/team",
    "-approved-reviews-by=@org/team",
    "author={{ author }}",
    "base==main",
    "base=~^main$",
    'label="bug"',
    "#label=many",
    "title~=(",
    String.raw`title~=\w`,
    String.raw`title~=(a)?\1b`,
    String.raw`title~=\p{L}`,
    "-title~=[]a[]",
    "title~=(?=feat)",
    "check-success=@github-actions",
    "-check-failure=@github-actions",
    "これは条件でない",
  ])
    it(`${text} は、否定しても判定できない`, () => assert.equal(outcome(text), "unknown"));

  it("改行の扱いと大文字の畳み方で、Python と答えが違いうるものは判定できない", () => {
    const facts = input({}, { body: "止める\n" });
    assert.equal(outcome("-body-raw~=止める$", facts), "unknown");
    assert.equal(outcome("body-raw~=止める", facts), "met");
    const crlf = input({}, { body: "区分: 重い\r\n理由" });
    assert.equal(outcome("-body-raw~=重い.*\n", crlf), "unknown");
    assert.equal(outcome("-title~=(?i)ı", input({}, { title: "I" })), "unknown");
  });

  it("or は 1 つ、and は全部。not は逆にし、判定できないものは残す", () => {
    assert.equal(outcome({ or: ["base=x", "base=main", "milestone=v1"] }), "met");
    assert.equal(outcome({ or: ["base=x", "milestone=v1"] }), "unknown");
    assert.equal(outcome({ and: ["base=main", "milestone=v1"] }), "unknown");
    assert.equal(outcome({ not: { and: ["base=main", "base=x"] } }), "met");
    assert.equal(outcome({ not: "milestone=v1" }), "unknown");
  });

  for (const raw of [
    { xor: ["base=main"] },
    { or: [] },
    { or: ["a"], and: ["b"] },
    { not: ["a"] },
    1,
    null,
  ])
    it(`${JSON.stringify(raw)} は読まずに投げる`, () => assert.throws(() => conditionsOf([raw])));
});

describe("チェックの読み方", () => {
  const TEST = "check-success=@github-actions/test";

  it("success だけを数える。走っているもの・まだ付かないものは待つ", () => {
    assert.equal(outcome(TEST, input({ runs: [run("test", "success")] })), "met");
    for (const conclusion of ["failure", "skipped", "neutral", "cancelled"])
      assert.equal(outcome(TEST, input({ runs: [run("test", conclusion)] })), "unmet");
    assert.equal(outcome(TEST, input({ runs: [run("test", null)] })), "waiting");
    assert.equal(outcome(TEST), "waiting");
  });

  it("前の実行の success は、新しい実行が始まれば数えない", () => {
    const rerun = run("test", null, { id: 2, check_suite: { id: 2 } });
    assert.equal(outcome(TEST, input({ runs: [rerun, run("test", "success")] })), "waiting");
  });

  it("同じ名前のジョブの結果が、別のワークフロー・出来事で食い違えば、判定できない。同じものなら、新しいほうだけ", () => {
    const job = (id: number, conclusion: string | null, path: string, event = "pull_request") =>
      run("test", conclusion, { id, check_suite: { id }, workflow: { path, event } });
    const failed = job(1, "failure", "ci");
    const cases: [CheckRun[], string][] = [
      [[failed, job(2, "success", "other")], "unknown"],
      [[job(1, null, "ci"), job(2, "success", "other")], "unknown"],
      [[failed, run("test", "success", { id: 9 })], "unknown"],
      [[job(1, "success", "ci"), job(2, "failure", "ci", "workflow_dispatch")], "unknown"],
      [[failed, job(2, "success", "other"), job(3, "failure", "third")], "unknown"],
      [[job(1, "success", "ci"), job(2, "success", "other")], "met"],
      [[failed, job(2, "failure", "other")], "unmet"],
      [[failed, job(2, "success", "ci")], "met"],
    ];
    for (const [runs, expected] of cases) assert.equal(outcome(TEST, input({ runs })), expected);
  });

  it("結果の食い違う名前は、別の App の成功・否定・if のどれでも、通す側に読まない", () => {
    const job = (id: number, conclusion: string | null, path: string) =>
      run("test", conclusion, { id, check_suite: { id }, workflow: { path, event: "push" } });
    const other = run("test", "success", { app: { slug: "other" }, id: 9, check_suite: { id: 9 } });
    const runs = [job(1, "failure", "a"), job(2, null, "b"), other];
    for (const text of ["check-success=test", "-check-pending=test", "-check-failure=test"])
      assert.equal(outcome(text, input({ runs })), "unknown", text);
  });

  it("別の App の同じ名前のチェックは数えない", () => {
    const other = run("test", "success", { app: { slug: "other" }, id: 9, check_suite: { id: 9 } });
    assert.equal(outcome(TEST, input({ runs: [other] })), "waiting");
    assert.equal(outcome(TEST, input({ runs: [other, run("test", "failure")] })), "unmet");
  });

  it("App の付いた名前に似せた、ほかの App のチェックと commit status は数えない", () => {
    const fake = run("@github-actions/test", "success", { app: { slug: "other" }, id: 9 });
    assert.equal(outcome(TEST, input({ runs: [fake] })), "unknown");
    const statuses = ["someone", "other[bot]"].map((login) => ({
      context: "@github-actions/test",
      state: "success",
      creator: { login },
    }));
    const failed = input({ runs: [fake, run("test", "failure")], statuses });
    assert.equal(outcome(TEST, failed), "unknown");
    const web = run("@acme/web test", "failure");
    for (const text of [
      "#check-failure=0",
      "#check-pending=0",
      "-check-failure=@acme/web test",
      "-check-failure~=acme",
    ])
      assert.equal(outcome(text, input({ runs: [web] })), "unknown");
    assert.equal(outcome(TEST, input({ runs: [web, run("test", "success")] })), "met");
  });

  it("知らない結果は、落ちたとみなす", () => {
    const facts = input({ runs: [run("test", "startup_failure")] });
    assert.equal(outcome("-check-failure=test", facts), "unmet");
  });

  it("待つのは、走っているチェックが終われば満たしうるときだけ", () => {
    const running = input({ runs: [run("test", null)] });
    const failed = input({ runs: [run("test", "failure")] });
    assert.equal(outcome("-check-pending=test", running), "waiting");
    assert.equal(outcome("-check-failure=test", failed), "unmet");
    for (const text of ["check-success~=^test$", "#check-success>=1"]) {
      assert.equal(outcome(text, running), "waiting");
      assert.equal(outcome(text, failed), "unmet");
    }
  });

  it("名前だけなら最後に終わった App のもの。commit status があれば、それが勝つ", () => {
    const later = run("test", "failure", {
      app: { slug: "other" },
      completed_at: "2031-01-06T10:00:00Z",
    });
    const runs = [run("test", "success"), later];
    assert.equal(outcome("check-success=test", input({ runs })), "unmet");
    const statuses = [{ context: "test", state: "success", creator: { login: "ci[bot]" } }];
    assert.equal(outcome("check-success=test", input({ runs, statuses })), "met");
    assert.equal(outcome("check-success=@ci/test", input({ runs, statuses })), "met");
  });
});

describe("レビューとファイルの読み方", () => {
  const review = (login: string, state: string) => ({ state, user: { login } });
  const APPROVED = "approved-reviews-by=owner";

  it("書き込みの権限のある人の、最後の答えだけを数える", () => {
    const by = (...reviews: PullFacts["reviews"]) => outcome(APPROVED, input({ reviews }));
    assert.equal(by(review("owner", "APPROVED"), review("owner", "COMMENTED")), "met");
    assert.equal(by(review("owner", "APPROVED"), review("owner", "DISMISSED")), "unmet");
    assert.equal(by(review("owner", "APPROVED"), review("owner", "CHANGES_REQUESTED")), "unmet");
    const reader = input({ reviews: [review("reader", "APPROVED")] });
    assert.equal(outcome("approved-reviews-by=reader", reader), "unmet");
  });

  it("改名は、前のパスでも数える。ファイルを読み切れなければ判定できない", () => {
    const files = [{ filename: "b.ts", previous_filename: ".github/a.ts" }];
    assert.equal(outcome(String.raw`files~=^\.github/`, input({ files })), "met");
    assert.equal(outcome("#files=1", input({ files })), "met");
    const cut = input({ files }, { changed_files: 3001 });
    assert.equal(outcome("-files~=^guard/", cut), "unknown");
  });

  it("Stacked PR の層は、スタックの向き先で見て、下の層を待つ", () => {
    const layer = input({}, { base: { ref: "lower" }, stack: { base: { ref: "main" } } });
    assert.equal(outcome("base=main", layer), "met");
    assert.equal(onLowerLayer(layer.pull), true);
    assert.equal(onLowerLayer({ ...layer.pull, base: { ref: "main" } }), false);
    assert.equal(onLowerLayer(input().pull), false);
  });
});

describe("マージの決まりの判定", () => {
  const rules = (first: string, success = "check-success=ci") =>
    protectionsOf(`merge_protections:
  - name: 例
    if:
      - ${first}
    success_conditions:
      - ${success}
      - base=main
`);
  const decide = (protections: ReturnType<typeof protectionsOf>, body = "", more = {}) =>
    judge(protections, mergeFacts(input()), { body, stacked: false, ...more });

  it("if の当たる規則だけを見る。1 つも無ければ none", () => {
    assert.deepEqual(decide(rules("base=main")), {
      outcome: "waiting",
      rules: [{ name: "例", outcome: "waiting", left: ["check-success=ci"] }],
    });
    assert.equal(decide(rules("base=other")).outcome, "none");
    assert.equal(decide(rules("base=main", "label=bug")).outcome, "met");
  });

  it("判定できない if の規則は当てる", () => {
    assert.equal(decide(rules("milestone=v1", "label=none")).outcome, "unmet");
  });

  it("組み込みの決まりは、当たる規則が無くても止める", () => {
    const none = rules("base=other");
    assert.equal(decide(none, "本文\nDepends-On: #1").outcome, "unknown");
    assert.equal(decide(none, "", { stacked: true }).outcome, "unmet");
    assert.equal(decide(none, "", { brokenConfig: "読めない" }).outcome, "unmet");
  });

  for (const source of [
    "",
    "extends: .github",
    "merge_protections: 1",
    "merge_protection: []",
    "merge_protections:",
    "merge_protections:\n  - name: 例\n    if: true\n    success_conditions: true\n    zzz: 1",
    "merge_protections:\n  - if: true",
    "merge_protections:\n  - name: 例\n    success_conditions: true",
    "merge_protections: [",
  ])
    it(`読めない設定は投げる: ${JSON.stringify(source)}`, () =>
      assert.throws(() => protectionsOf(source)));

  it("今の .mergify.yml の条件は、全部判定できる", () => {
    const source = readFileSync(new URL("../../.mergify.yml", import.meta.url), "utf8");
    const facts = mergeFacts(input());
    const all = protectionsOf(source).flatMap((p) => [...p.when, ...p.success]);
    assert.ok(all.length > 0);
    assert.deepEqual(
      all.filter((c) => outcomeOf(c, facts) === "unknown"),
      [],
    );
  });

  const HUMAN_RULE = "人の名義の PR は、bot の名義で作り直してから入れる";
  for (const [login, expected] of [
    ["namu112358", "unmet"],
    ["someone-bot", "unmet"],
    [ROUTINE_PR_AUTHOR, undefined],
    ["github-actions[bot]", undefined],
    ["mergify[bot]", undefined],
    ["dependabot[bot]", undefined],
  ] as const)
    it(`今の .mergify.yml は、人の名義の PR だけを止める: ${login}`, () => {
      const source = readFileSync(new URL("../../.mergify.yml", import.meta.url), "utf8");
      const facts = mergeFacts(input({}, { user: { login } }));
      const { rules: hit } = judge(protectionsOf(source), facts, { body: "", stacked: false });
      assert.equal(hit.find((r) => r.name === HUMAN_RULE)?.outcome, expected);
    });
});
