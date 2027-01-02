import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LABEL_SINK,
  labelDiff,
  labelOf,
  type Sink,
  writesOf,
} from "../../src/director/core/label-of.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { childMarker } from "../../src/flow/core/split.ts";
import { toTurnEvent } from "../../src/github/core/github.ts";
import {
  authorToAsk,
  observe,
  pickPull,
  readChangesRequested,
  readBranchCi,
  readChecks,
  readFields,
  readIssue,
  readMergeable,
  readReopenedAt,
  readsCheck,
  reviewersToAsk,
} from "../../src/github/core/observe.ts";
import { parseNaming } from "../../src/repository/core/naming.ts";

const repo = { full_name: "owner/repo", id: 1 };
const pr = (number: number, ref: string, o: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  draft: true,
  merged_at: null,
  closed_at: null,
  head: { ref, sha: `sha${number}`, repo },
  base: { repo },
  ...o,
});
const checkRun = (
  name: string,
  status: string,
  conclusion: string | null,
  o: Record<string, unknown> = {},
) => ({
  name,
  status,
  conclusion,
  started_at: "2026-12-16T00:00:00Z",
  completed_at: status === "completed" ? "2026-12-16T00:10:00Z" : null,
  app: { slug: name === "pullfrog-approval" ? "pullfrog" : "github-actions" },
  ...o,
});
const TITLE = checkRun("pr-title", "completed", "success");

describe("形の合わない答え（欄ごとに読む）", () => {
  it("フィールドの無い答えは、空と読む", () => {
    assert.deepEqual(readFields(null), {});
  });

  it("形の合わない欄だけを捨て、ほかの欄は読む（ラベルは名前の object でも文字列でも読む）", () => {
    const issue = readIssue({
      number: 7,
      state: "open",
      closed_at: 5,
      labels: ["a", { name: "b" }, { name: 1 }, null, 2, "a"],
      assignees: [{ login: "x" }, { login: 1 }, "y"],
      status: { name: "Todo", category: "unknown" },
      issue_field_values: [
        { name: "n", value: true, text: "t" },
        { field: { name: "m" }, text: "t" },
      ],
      issue_dependencies_summary: { blocked_by: "1" },
    });
    assert.deepEqual(issue, {
      issue: 7,
      open: true,
      closedAt: null,
      labels: ["a", "b"],
      assignees: ["x"],
      status: null,
      fields: { n: null, m: "t" },
      blockedBy: 0,
      splitChild: false,
      splitOrigin: null,
    });
    assert.equal(readIssue({ number: 7, pull_request: null }), null, "PR の行は値を問わない");
    assert.equal(readIssue([{ number: 7 }]), null);
  });

  it("mergeable: 無い・null は計算中、false は衝突、真偽でない値は clean", () => {
    const answer = (o: Record<string, unknown>) => ({ head: { sha: "a" }, ...o });
    assert.equal(readMergeable(answer({}), "a"), "unknown");
    assert.equal(readMergeable(answer({ mergeable: null }), "a"), "unknown");
    assert.equal(readMergeable(answer({ mergeable: false }), "a"), "conflict");
    assert.equal(readMergeable(answer({ mergeable: "yes" }), "a"), "clean");
    assert.equal(readMergeable(answer({ mergeable: true }), "b"), "clean");
  });
});

describe("選んだ PR の行（pickPull）", () => {
  it("選んだ PR の行は、draft・頭の commit・向き先・閉じた時刻を持つ。閉じた時刻は、開いていれば null、closed_at が無ければ merged_at", () => {
    const mergedAt = "2026-12-16T00:00:00Z";
    assert.deepEqual(pickPull([pr(10, "claude/issue-7", { closed_at: mergedAt })], 7), {
      number: 10,
      state: "open",
      draft: true,
      headSha: "sha10",
      baseRef: null,
      closedAt: null,
    });
    const merged = pr(11, "claude/issue-7", {
      state: "closed",
      draft: false,
      merged_at: mergedAt,
      base: { ref: "lower", repo },
    });
    assert.deepEqual(pickPull([merged], 7), {
      number: 11,
      state: "merged",
      draft: false,
      headSha: "sha11",
      baseRef: "lower",
      closedAt: Date.parse(mergedAt),
    });
    const closedAt = "2026-12-17T00:00:00Z";
    assert.equal(pickPull([{ ...merged, closed_at: closedAt }], 7)?.closedAt, Date.parse(closedAt));
  });

  it("番号か頭の commit が読めない PR の行と、行として読めない値は捨てる", () => {
    const readable = pr(10, "claude/issue-7");
    const broken = [
      { ...readable, number: null },
      { ...readable, number: "11" },
      { ...readable, number: 12, head: { ...readable.head, sha: null } },
      { ...readable, number: 13, head: null },
      null,
      "claude/issue-7",
    ];
    for (const row of broken) assert.equal(pickPull([row], 7), null);
    assert.equal(pickPull([...broken, readable], 7)?.number, 10);
  });
});

describe("今の姿の読み（observe）", () => {
  it("Issue の開閉・ラベル・担当者・ステータス・フィールドを、Issue を読む 1 回の答えから読む", () => {
    const issue = readIssue({
      number: 7,
      state: "closed",
      closed_at: "2026-12-16T01:00:00Z",
      labels: [{ name: "state:needs-help" }, { name: "next:implement" }],
      assignees: [{ login: "someone" }],
      status: { id: 3, name: "Todo", category: "planned" },
      issue_field_values: [
        { field: { name: "Priority" }, single_select_option: { name: "High" } },
        { name: "Estimate", value: 3 },
      ],
      issue_dependencies_summary: { blocked_by: 2, blocking: 0, total_blocked_by: 3 },
    });
    assert.deepEqual(issue, {
      issue: 7,
      open: false,
      closedAt: Date.parse("2026-12-16T01:00:00Z"),
      labels: ["state:needs-help", "next:implement"],
      assignees: ["someone"],
      status: { name: "Todo", category: "planned" },
      fields: { Priority: "High", Estimate: 3 },
      blockedBy: 2,
      splitChild: false,
      splitOrigin: null,
    });
    assert.equal(readIssue({ number: 8, pull_request: {} }), null);
    assert.equal(
      readIssue({ number: 9, state: "open", status: { name: "X", category: "weird" } })?.status,
      null,
    );
  });

  it("Issue のブランチの PR を選ぶ（開いたもののいちばん新しいもの。無ければいちばん新しいもの。fork と別の Issue は数えない）", () => {
    const pulls = [
      pr(10, "claude/issue-7", {
        state: "closed",
        merged_at: "2026-12-16T00:00:00Z",
        closed_at: "2026-12-16T00:00:00Z",
      }),
      pr(11, "claude/issue-7"),
      pr(12, "claude/issue-70"),
      pr(13, "claude/issue-7", {
        head: { ref: "claude/issue-7", sha: "x", repo: { full_name: "fork/repo" } },
      }),
    ];
    assert.equal(pickPull(pulls, 7)?.number, 11);
    assert.equal(pickPull(pulls.slice(0, 1), 7)?.state, "merged");
    assert.equal(pickPull([pr(10, "claude/issue-7", { state: "closed" })], 7)?.state, "closed");
    assert.equal(pickPull([], 7), null);
    // 設定のブランチの形で引く
    const naming = parseNaming({ ISSUE_BRANCH: "{login}/issue-{issue}" }).naming;
    assert.equal(pickPull([pr(14, "someone/issue-7")], 7, naming)?.number, 14);
  });

  it("CI のまとめと Pullfrog の合否を、頭の commit のチェックから読む（流し直しは新しいものだけ）", () => {
    const checks = {
      check_runs: [
        checkRun("check", "completed", "failure", { started_at: "2026-12-16T00:00:00Z" }),
        checkRun("check", "completed", "success", { started_at: "2026-12-16T00:05:00Z" }),
        TITLE,
        checkRun("pullfrog-approval", "in_progress", null),
        checkRun("pullfrog-approval", "completed", "success", { app: { slug: "other" } }),
      ],
    };
    const read = readChecks(checks);
    assert.equal(read.ci.state, "success");
    assert.equal(read.ci.completedAt, Date.parse("2026-12-16T00:10:00Z"));
    assert.equal(read.review.state, "pending");
    assert.equal(readChecks({ check_runs: [] }).ci.state, "none");
    assert.equal(
      readChecks({ check_runs: [checkRun("check", "completed", "cancelled")] }).ci.state,
      "cancelled",
    );
    assert.equal(
      readChecks({ check_runs: [checkRun("check", "completed", "action_required")] }).ci.state,
      "action_required",
    );
    assert.equal(
      readChecks({ check_runs: [checkRun("check", "completed", "timed_out")] }).ci.state,
      "failure",
    );
  });

  it("頭の commit への「変更を求める」レビューを読む（書き込みの権限のある人と Pullfrog。後の Approve で消える）", () => {
    const review = (login: string, state: string, at: string, o: Record<string, unknown> = {}) => ({
      user: { login },
      state,
      submitted_at: at,
      commit_id: "head",
      author_association: "COLLABORATOR",
      ...o,
    });
    assert.equal(
      readChangesRequested([review("a", "CHANGES_REQUESTED", "2026-12-16T00:00:00Z")], "head"),
      Date.parse("2026-12-16T00:00:00Z"),
    );
    assert.equal(
      readChangesRequested(
        [
          review("a", "CHANGES_REQUESTED", "2026-12-16T00:00:00Z"),
          review("a", "APPROVED", "2026-12-16T01:00:00Z"),
        ],
        "head",
      ),
      null,
    );
    // 古い commit へのレビュー・権限の無い人は数えない（権限があると分かった人は数える）
    assert.equal(
      readChangesRequested(
        [review("a", "CHANGES_REQUESTED", "2026-12-16T00:00:00Z", { commit_id: "old" })],
        "head",
      ),
      null,
    );
    const outsider = review("b", "CHANGES_REQUESTED", "2026-12-16T00:00:00Z", {
      author_association: "NONE",
    });
    assert.equal(readChangesRequested([outsider], "head"), null);
    assert.notEqual(readChangesRequested([outsider], "head", new Set(["b"])), null);
    const bot = review("pullfrog[bot]", "CHANGES_REQUESTED", "2026-12-16T00:00:00Z", {
      author_association: "NONE",
    });
    assert.notEqual(readChangesRequested([bot], "head"), null);
  });

  it("書き込みの権限を聞く人を集める（頭の commit への変更を求める・Approve の、author_association で数えない人。Pullfrog を除く。Issue #216）", () => {
    const review = (login: string, state: string, association: string, commit = "head") => ({
      user: { login },
      state,
      submitted_at: "2026-12-16T00:00:00Z",
      commit_id: commit,
      author_association: association,
    });
    assert.deepEqual(
      reviewersToAsk(
        [
          review("Hidden", "CHANGES_REQUESTED", "CONTRIBUTOR"),
          review("hidden", "APPROVED", "CONTRIBUTOR"),
          review("approver", "APPROVED", "NONE"),
          review("member", "CHANGES_REQUESTED", "MEMBER"),
          review("owner", "CHANGES_REQUESTED", "OWNER"),
          review("collaborator", "CHANGES_REQUESTED", "COLLABORATOR"),
          review("pullfrog[bot]", "CHANGES_REQUESTED", "NONE"),
          review("commenter", "COMMENTED", "NONE"),
          review("old", "CHANGES_REQUESTED", "NONE", "old"),
          { state: "CHANGES_REQUESTED", commit_id: "head", author_association: "NONE" },
          null,
        ],
        "head",
      ),
      ["hidden", "approver"],
    );
    assert.deepEqual(reviewersToAsk(undefined, "head"), []);
    assert.deepEqual(reviewersToAsk({ message: "Not Found" }, "head"), []);
  });

  it("読んだ答えを 1 つの姿にまとめる。開いた PR が無ければ、チェックとレビューは読まない", () => {
    const issue = { number: 7, state: "open", labels: [], assignees: [] };
    const o = observe({
      issue,
      pulls: [pr(11, "claude/issue-7")],
      checks: { check_runs: [checkRun("check", "completed", "success"), TITLE] },
      reviews: [],
    });
    assert.equal(o?.pull?.ci.state, "success");
    assert.equal(o?.pull?.review.state, "none");
    assert.equal(observe({ issue, pulls: [] })?.pull, null);
    assert.equal(observe({ issue: null, pulls: [] }), null);
  });

  it("PR の出来事から、いちばん新しい reopened の時刻を reopenedAt に読む。渡さない・reopened が無い・形が合わないときは null（Issue #225）", () => {
    const at = (s: string) => Date.parse(s);
    const events = [
      { event: "closed", created_at: "2026-12-16T01:00:00Z" },
      { event: "reopened", created_at: "2026-12-16T02:00:00Z" },
      { event: "closed", created_at: "2026-12-16T03:00:00Z" },
      { event: "reopened", created_at: "2026-12-16T04:00:00Z" },
      { event: "labeled", created_at: "2026-12-16T05:00:00Z" },
    ];
    assert.equal(readReopenedAt(events), at("2026-12-16T04:00:00Z"));
    // 並びに寄らない（いくつかのページをつないでも、新しいほう）
    assert.equal(readReopenedAt(events.toReversed()), at("2026-12-16T04:00:00Z"));
    assert.equal(readReopenedAt([{ event: "closed", created_at: "2026-12-16T01:00:00Z" }]), null);
    assert.equal(readReopenedAt([]), null);
    assert.equal(readReopenedAt(undefined), null);
    assert.equal(readReopenedAt({ message: "Not Found" }), null);
    // 形が合わない行は読み飛ばす
    assert.equal(
      readReopenedAt([
        null,
        "reopened",
        { event: "reopened" },
        { event: "reopened", created_at: "いつか" },
        { event: "reopened", created_at: 1 },
        { event: "reopened", created_at: "2026-12-16T02:00:00Z" },
      ]),
      at("2026-12-16T02:00:00Z"),
    );

    const issue = { number: 7, state: "open", labels: [], assignees: [] };
    const reads = { issue, pulls: [pr(11, "claude/issue-7")] };
    assert.equal(observe({ ...reads, events })?.pull?.reopenedAt, at("2026-12-16T04:00:00Z"));
    assert.equal(observe(reads)?.pull?.reopenedAt, null);
    assert.equal(observe({ ...reads, events: [] })?.pull?.reopenedAt, null);
    assert.equal(observe({ ...reads, events: { message: "x" } })?.pull?.reopenedAt, null);
    // 閉じた PR では読まない
    const closed = { issue, pulls: [pr(11, "claude/issue-7", { state: "closed" })], events };
    assert.equal(observe(closed)?.pull?.reopenedAt, null);
  });
});

describe("CI のほかの App のチェック（GATE_CHECKS）", () => {
  it("CI のほかの App のチェック（SonarCloud・Socket）も CI のまとめに入れる（ほかの App が付けた同じ名前・土台のブランチでは数えない）", () => {
    const app = (name: string, status: string, conclusion: string | null, slug: string) =>
      checkRun(name, status, conclusion, { app: { slug } });
    const sonar = "SonarCloud Code Analysis";
    const socket = "Socket Security: Pull Request Alerts";
    const passed = [checkRun("check", "completed", "success"), TITLE];
    const failedSonar = app(sonar, "completed", "failure", "sonarqubecloud");
    assert.equal(readChecks({ check_runs: [...passed, failedSonar] }).ci.state, "failure");
    assert.equal(
      readChecks({ check_runs: [...passed, app(sonar, "completed", "failure", "someone-else")] }).ci
        .state,
      "success",
    );
    assert.equal(
      readChecks({ check_runs: [...passed, app(socket, "in_progress", null, "socket-security")] })
        .ci.state,
      "pending",
    );
    assert.equal(readsCheck({ name: sonar, appSlug: "sonarqubecloud" }), true);
    assert.equal(readsCheck({ name: socket, appSlug: "socket-security" }), true);
    assert.equal(readsCheck({ name: sonar, appSlug: "someone-else" }), false);
    assert.equal(
      readsCheck({ name: "Socket Security: Project Report", appSlug: "socket-security" }),
      false,
    );
    assert.equal(readBranchCi({ check_runs: [...passed, failedSonar] }).state, "success");
  });

  it("Codacy の指摘（action_required）は、CI の失敗と同じに読む", () => {
    const codacy = checkRun("Codacy Static Code Analysis", "completed", "action_required", {
      app: { slug: "codacy-production" },
    });
    assert.equal(readChecks({ check_runs: [codacy] }).ci.state, "failure");
    const event = (name: string, slug: string) =>
      toTurnEvent(
        "check_run",
        {
          action: "completed",
          check_run: {
            name,
            conclusion: "action_required",
            completed_at: new Date(0).toISOString(),
            head_sha: "a".repeat(40),
            app: { slug },
            pull_requests: [
              {
                number: 30,
                head: { ref: "claude/issue-7", sha: "a".repeat(40), repo: { id: 1 } },
                base: { repo: { id: 1 } },
              },
            ],
          },
        },
        0,
      )?.event.type;
    assert.equal(event("Codacy Static Code Analysis", "codacy-production"), "ci-failed");
    assert.equal(event("issue-link", "github-actions"), "check-halted");
  });

  it("Issue に結ばれていない PR（issue-link）と、大きいのに根拠の無い PR（pr-size）の失敗は、CI の失敗と同じに読み、本文の直しと見分ける", () => {
    const passed = [checkRun("check", "completed", "success"), TITLE];
    for (const name of ["issue-link", "pr-size"]) {
      const read = (conclusion: string) =>
        readChecks({
          check_runs: [
            ...passed,
            checkRun(name, "completed", conclusion, { app: { slug: "github-actions" } }),
          ],
        });
      assert.equal(read("failure").ci.state, "failure", name);
      assert.equal(read("failure").bodyOnly, true, name);
      assert.equal(read("success").ci.state, "success", name);
    }
  });

  it("CodeQL は、最初の push で付かないことがあるので、合否に数えない", () => {
    assert.equal(readsCheck({ name: "CodeQL", appSlug: "github-advanced-security" }), false);
  });

  it("Aikido は、チェックが付かないことがあるので、合否に数えない", () => {
    const aikido = "Aikido Security: check code";
    assert.equal(readsCheck({ name: aikido, appSlug: "aikido-pr-checks" }), false);
    const app = (name: string, conclusion: string, slug: string) =>
      checkRun(name, "completed", conclusion, { app: { slug } });
    const runs = [
      checkRun("check", "completed", "success"),
      TITLE,
      app("SonarCloud Code Analysis", "success", "sonarqubecloud"),
      app("Socket Security: Pull Request Alerts", "success", "socket-security"),
      app(aikido, "failure", "aikido-pr-checks"),
    ];
    assert.equal(readChecks({ check_runs: runs }).ci.state, "success");
  });

  it("App のチェックは、飛ばした（skipped）ものを通ったと読まない", () => {
    const socket = "Socket Security: Pull Request Alerts";
    const passed = [checkRun("check", "completed", "success"), TITLE];
    const sonar = checkRun("SonarCloud Code Analysis", "completed", "success", {
      app: { slug: "sonarqubecloud" },
    });
    const of = (conclusion: string) =>
      checkRun(socket, "completed", conclusion, { app: { slug: "socket-security" } });
    assert.equal(readChecks({ check_runs: [...passed, sonar, of("success")] }).ci.state, "success");
    assert.equal(readChecks({ check_runs: [...passed, sonar, of("skipped")] }).ci.state, "pending");
    assert.equal(readChecks({ check_runs: [...passed, sonar, of("failure")] }).ci.state, "failure");
  });
});

describe("状態の名前から書くもの（labelOf）", () => {
  it("自動で付けるラベル（state:working・state:needs-*）は 1 つにする。人の入力には触らない（next:refine は受け取ったら、合図は閉じたら外す）", () => {
    const set = (label: string | null, also: string[] = []) => ({ kind: "set", label, also });
    assert.deepEqual(labelOf("implement-wait", null), set(null));
    assert.deepEqual(labelOf("refine-wait", null), set(null));
    assert.deepEqual(labelOf("refining", null), set(LABELS.working, [LABELS.refine]));
    assert.deepEqual(labelOf("fixing", null), set(LABELS.working));
    assert.deepEqual(labelOf("human-wait", "answer"), set(LABELS.answer));
    assert.deepEqual(labelOf("human-wait", null), { kind: "keep" });
    assert.deepEqual(labelOf("human-driven", null), { kind: "keep" });
    assert.deepEqual(
      labelOf("done", null),
      set(null, [LABELS.refine, LABELS.research, LABELS.implement, LABELS.human]),
    );
    assert.deepEqual(
      labelDiff(set(LABELS.help) as never, [
        "state:working",
        "state:needs-answer",
        "next:human",
        "next:implement",
        "docs",
      ]),
      {
        add: [LABELS.help],
        remove: ["state:working", "state:needs-answer"],
      },
    );
  });

  const field: Sink = {
    kind: "field",
    wait: { field: "Waiting", values: { answer: "Answer", help: "Help" } },
    mode: { field: "Mode", values: { auto: "Auto", human: "Human" } },
  };

  it("人待ちの理由と進め方の書き先は、対応表だけで替えられる（フィールドなら、番のラベルに触らない）", () => {
    const current = { issue: 7, labels: [LABELS.working], fields: {} };
    assert.deepEqual(writesOf({ phase: "human-wait", wait: "help", mode: null }, current, field), [
      { type: "field", issue: 7, field: "Waiting", value: "Help" },
    ]);
    assert.deepEqual(
      writesOf({ phase: "human-wait", wait: "help", mode: null }, current, LABEL_SINK),
      [{ type: "labels", issue: 7, add: [LABELS.help], remove: [LABELS.working] }],
    );
    // 人待ちを出たら、フィールドの理由を消す。進め方もフィールドに書く
    const out = writesOf(
      { phase: "implement-wait", wait: null, mode: "auto" },
      { ...current, labels: [LABELS.implement], fields: { Waiting: "Help" } },
      field,
    );
    assert.deepEqual(out, [
      { type: "field", issue: 7, field: "Waiting", value: null },
      { type: "field", issue: 7, field: "Mode", value: "Auto" },
    ]);
  });

  it("書き先がフィールドのとき、人が進めている・理由の無い人待ちでは、前の理由を消さない", () => {
    const current = { issue: 7, labels: [], fields: { Waiting: "Help" } };
    for (const phase of ["human-driven", "human-wait"] as const) {
      assert.deepEqual(writesOf({ phase, wait: null, mode: null }, current, field), []);
    }
  });

  it("書き先がフィールドのとき、理由も進め方も、今の値と同じなら書かない", () => {
    const want = { phase: "human-wait", wait: "help", mode: "auto" } as const;
    const current = { issue: 7, labels: [], fields: { Waiting: "Help", Mode: "Auto" } };
    assert.deepEqual(writesOf(want, current, field), []);
    // 人待ちでなく、理由も入っていなければ、消す書き込みも出さない
    const empty = { issue: 7, labels: [], fields: {} };
    assert.deepEqual(
      writesOf({ phase: "implement-wait", wait: null, mode: null }, empty, field),
      [],
    );
  });

  it("書き先がフィールドで理由のある人待ちは、AI の回が付けたラベルを外すだけにし、ラベル → 理由 → 進め方の順に書く", () => {
    const labels = [LABELS.working, LABELS.implement];
    const removed = { ran: [LABELS.working], merged: [LABELS.working, LABELS.implement] };
    for (const stake of ["ran", "merged"] as const) {
      assert.deepEqual(
        writesOf(
          { phase: "human-wait", wait: "answer", mode: "human", stake },
          { issue: 7, labels, fields: {} },
          field,
        ),
        [
          { type: "labels", issue: 7, add: [], remove: removed[stake] },
          { type: "field", issue: 7, field: "Waiting", value: "Answer" },
          { type: "field", issue: 7, field: "Mode", value: "Human" },
        ],
      );
    }
  });

  it("書き先がラベルのとき、進め方のラベルは、ほかの差分と同じ 1 つの書き込みに足す（付いていれば足さない）", () => {
    const want = { phase: "human-wait", wait: "help", mode: "auto" } as const;
    const write = (labels: string[]) => writesOf(want, { issue: 7, labels, fields: {} });
    assert.deepEqual(write([LABELS.working]), [
      {
        type: "labels",
        issue: 7,
        add: [LABELS.help, LABELS.implement],
        remove: [LABELS.working],
      },
    ]);
    assert.deepEqual(write([LABELS.working, LABELS.implement]), [
      { type: "labels", issue: 7, add: [LABELS.help], remove: [LABELS.working] },
    ]);
    assert.deepEqual(write([LABELS.help, LABELS.implement]), []);
  });
});

describe("Issue を書いた人の信頼（Issue #783）", () => {
  const issue = (user: Record<string, unknown>, association: string, labels = ["priority:p1"]) => ({
    number: 7,
    state: "open",
    labels: labels.map((name) => ({ name })),
    user,
    author_association: association,
  });

  it("自動で拾いうる Issue で、内の人にも bot にも見えない人だけを小文字で聞く", () => {
    for (const association of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR"]) {
      assert.equal(
        authorToAsk(issue({ login: "Hidden-Member", type: "User" }, association)),
        "hidden-member",
      );
    }
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.equal(
        authorToAsk(issue({ login: "x", type: "User" }, association)),
        null,
        association,
      );
    }
    assert.equal(authorToAsk(issue({ login: "app[bot]", type: "Bot" }, "NONE")), null, "bot");
    assert.equal(
      authorToAsk(issue({ login: "x", type: "User" }, "NONE", ["type:epic"])),
      null,
      "拾わない Issue",
    );
    assert.equal(authorToAsk(issue({ login: "", type: "User" }, "NONE")), null, "login が無い");
  });

  it("上限を決めるために聞くときは、人の合図が付いていても、開いた Issue なら聞く", () => {
    const asked = issue({ login: "x", type: "User" }, "NONE", ["next:refine"]);
    assert.equal(authorToAsk(asked), null);
    assert.equal(authorToAsk(asked, true), "x");
    assert.equal(authorToAsk({ ...asked, state: "closed" }, true), null);
    assert.equal(authorToAsk(null, true), null);
  });

  it("分割で作った子と読むのは、本文が印で始まる Issue だけ（個人のトークンで作った子も読む）", () => {
    const body = `${childMarker(7, "0123456789ab", "api")}\n本文`;
    const user = issue({ login: "x", type: "User" }, "NONE");
    const read = (text: string) => readIssue({ ...user, body: text })?.splitChild;
    assert.equal(read(body), true);
    assert.equal(read(`前置き ${body}`), false);
  });

  it("聞いた答えを authorTrust にする（聞けない・聞かなければ unverified。内の人と bot は trusted）", () => {
    const read = (json: unknown, authorWriter?: boolean | null) =>
      observe({ issue: json, pulls: [], ...(authorWriter === undefined ? {} : { authorWriter }) })
        ?.authorTrust;
    const outsider = issue({ login: "x", type: "User" }, "NONE");
    assert.equal(read(outsider, true), "trusted");
    assert.equal(read(outsider, false), "outside");
    assert.equal(read(outsider, null), "unverified");
    assert.equal(read(outsider), "unverified");
    assert.equal(read(issue({ login: "x", type: "User" }, "MEMBER")), "trusted");
    assert.equal(read(issue({ login: "x[bot]", type: "Bot" }, "NONE")), "trusted");
  });

  it("内の人か bot が書いた Issue は、聞いた答えが false でも trusted", () => {
    const read = (json: unknown) =>
      observe({ issue: json, pulls: [], authorWriter: false })?.authorTrust;
    assert.equal(read(issue({ login: "x", type: "User" }, "MEMBER")), "trusted");
    assert.equal(read(issue({ login: "x[bot]", type: "Bot" }, "NONE")), "trusted");
  });
});
