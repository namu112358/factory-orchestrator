import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PERMISSION_CACHE_MS } from "../../src/flow/core/rules.ts";
import {
  githubEventTime,
  githubRecord,
  payloadRepository,
  ignoredReason,
  issueOfBranch,
  permissionFresh,
  writerToAsk,
  taskLabels,
  toTurnEvent,
  writerFromPermission,
} from "../../src/github/core/github.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const BODY = "本文-ZQX81";

const issuePayload = (action: string, label?: string, labels: string[] = []) => ({
  action,
  issue: { number: 7, title: BODY, body: BODY, labels: labels.map((name) => ({ name })) },
  ...(label ? { label: { name: label } } : {}),
  sender: { login: "someone" },
});
/** このリポジトリ（PR の元）。PR の頭と元が同じリポジトリなら、このリポジトリのブランチから出た PR（fork は harden.test.ts） */
const REPO = { id: 1, full_name: "owner/repo" };
const prPayload = (
  action: string,
  ref: string,
  extra: Record<string, unknown> = {},
  headRepo: unknown = REPO,
) => ({
  action,
  pull_request: {
    number: 12,
    title: BODY,
    body: BODY,
    head: { ref, sha: "abc", repo: headRepo },
    base: { ref: "main", repo: REPO },
    ...extra,
  },
  sender: { login: "someone" },
});
/** check_run の pull_requests の 1 つ（本物では repo に full_name が無く、id で比べる） */
const DEFAULT_HEAD_REPO = { id: REPO.id };
const checkPull = (ref: string, number = 12, headRepo: unknown = DEFAULT_HEAD_REPO) => ({
  number,
  head: { ref, repo: headRepo },
  base: { ref: "main", repo: { id: REPO.id } },
});
const checkPayload = (
  conclusion: string | null,
  ref = "claude/issue-7-x",
  action = "completed",
) => ({
  action,
  check_run: {
    name: "check",
    conclusion,
    output: { summary: BODY },
    pull_requests: [checkPull(ref)],
  },
  sender: { login: "ci-bot" },
});
const reviewPayload = (
  state: string,
  ref = "claude/issue-7-x",
  review: Record<string, unknown> = {},
  headRepo: unknown = REPO,
) => ({
  action: "submitted",
  review: { state, body: BODY, author_association: "MEMBER", commit_id: "abc", ...review },
  pull_request: {
    number: 12,
    head: { ref, sha: "abc", repo: headRepo },
    base: { ref: "main", repo: REPO },
  },
  sender: { login: "reviewer" },
});

describe("githubRecord（残す項目だけを取り出す）", () => {
  it("Issue のラベルの出来事: 番号・action・ラベル・送った人", () => {
    assert.deepEqual(githubRecord("issues", issuePayload("labeled", "next:implement")), {
      event: "issues",
      action: "labeled",
      issue: 7,
      pr: null,
      label: "next:implement",
      checkName: null,
      checkConclusion: null,
      reviewState: null,
      merged: null,
      sender: "someone",
    });
  });

  it("PR を閉じた出来事: PR の番号とマージされたか", () => {
    const r = githubRecord("pull_request", prPayload("closed", "x", { merged: true }));
    assert.equal(r.pr, 12);
    assert.equal(r.issue, null);
    assert.equal(r.merged, true);
  });

  it("PR を開いた出来事では、マージされたかを持たない", () => {
    assert.equal(githubRecord("pull_request", prPayload("opened", "x")).merged, null);
  });

  it("PR へのコメントは PR の番号、Issue へのコメントは Issue の番号にする", () => {
    const onPr = githubRecord("issue_comment", {
      action: "created",
      issue: { number: 12, pull_request: { url: "u" } },
      comment: { body: BODY },
    });
    const onIssue = githubRecord("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: { body: BODY },
    });
    assert.deepEqual([onPr.issue, onPr.pr], [null, 12]);
    assert.deepEqual([onIssue.issue, onIssue.pr], [7, null]);
  });

  it("チェックの名前と結論、チェックが付いた PR の番号", () => {
    const r = githubRecord("check_run", checkPayload("failure"));
    assert.deepEqual([r.checkName, r.checkConclusion, r.pr], ["check", "failure", 12]);
    const suite = githubRecord("check_suite", {
      action: "completed",
      check_suite: { conclusion: "success", app: { slug: "github-actions" }, pull_requests: [] },
    });
    assert.deepEqual(
      [suite.checkName, suite.checkConclusion, suite.pr],
      ["github-actions", "success", null],
    );
  });

  it("レビューの種類を持つ", () => {
    assert.equal(
      githubRecord("pull_request_review", reviewPayload("approved")).reviewState,
      "approved",
    );
  });

  it("本文・タイトル・コメントの文を持たない", () => {
    const records = [
      githubRecord("issues", issuePayload("opened")),
      githubRecord("pull_request", prPayload("opened", "x")),
      githubRecord("check_run", checkPayload("failure")),
      githubRecord("pull_request_review", reviewPayload("commented")),
    ];
    for (const r of records) assert.ok(!JSON.stringify(r).includes("ZQX81"));
  });

  it("形が合わない本文では、項目を null にする（投げない）", () => {
    for (const payload of [null, "x", [], { issue: { number: "7" }, sender: 1, action: 2 }]) {
      const r = githubRecord("issues", payload);
      assert.deepEqual([r.action, r.issue, r.pr, r.sender], [null, null, null, null]);
    }
  });
});

describe("taskLabels（タスクのラベルを写す）", () => {
  it("Issue の出来事: 種類・リスク・難しさの値を、接頭辞を外して写す", () => {
    const labels = ["type:feat", "risk:mid", "effort:high", "next:implement"];
    assert.deepEqual(taskLabels("issues", issuePayload("labeled", "next:implement", labels)), {
      issue: 7,
      type: "feat",
      risk: "mid",
      difficulty: "effort:high",
    });
  });

  it("無いラベルは null、同じ接頭辞が 2 つあれば並べて「,」でつなぐ", () => {
    assert.deepEqual(
      taskLabels("issues", issuePayload("opened", undefined, ["type:test", "type:fix"])),
      {
        issue: 7,
        type: "fix,test",
        risk: null,
        difficulty: null,
      },
    );
  });

  it("Issue の出来事でなければ null", () => {
    assert.equal(taskLabels("pull_request", prPayload("opened", "x")), null);
    assert.equal(taskLabels("issue_comment", issuePayload("created")), null);
  });
});

describe("issueOfBranch（PR のブランチから Issue を引く）", () => {
  it("claude/issue-<番号> で始まれば、その番号", () => {
    assert.equal(issueOfBranch("claude/issue-7"), 7);
    assert.equal(issueOfBranch("claude/issue-7-add-ingest"), 7);
  });

  it("そうでなければ null", () => {
    for (const ref of [
      "feat/issue-7",
      "claude/issue-",
      "claude/issue-0",
      "claude/issue-7x",
      7,
      null,
    ]) {
      assert.equal(issueOfBranch(ref), null, String(ref));
    }
  });
});

describe("toTurnEvent（GitHub の出来事 → 番の出来事）", () => {
  it("next:implement を付けた → ready、外した → unready", () => {
    assert.deepEqual(
      toTurnEvent("issues", issuePayload("labeled", "next:implement", ["next:implement"]), T),
      { issue: 7, event: { type: "ready", at: T } },
    );
    assert.deepEqual(toTurnEvent("issues", issuePayload("unlabeled", "next:implement", []), T), {
      issue: 7,
      event: { type: "unready", at: T },
    });
  });

  it("見立てのラベルのある Issue は、開く・ラベルが付くと見直しの合図にする（自動のリファインメント）。見立てが無ければ、付くのを待つ", () => {
    assert.deepEqual(toTurnEvent("issues", issuePayload("opened", undefined, ["priority:p3"]), T), {
      issue: 7,
      event: { type: "touch", at: T },
    });
    for (const [action, label] of [
      ["opened", undefined],
      ["labeled", "type:feat"],
    ] as const) {
      const event = (labels: string[]) =>
        toTurnEvent("issues", issuePayload(action, label, labels), T)?.event.type;
      assert.equal(event(["type:feat"]), undefined, action);
      assert.equal(event(["type:feat", "risk:minor"]), "touch", action);
    }
    // 拾わない種類が付いたら、待たずに見直して止める
    const epic = issuePayload("labeled", "type:epic", ["type:epic"]);
    assert.equal(toTurnEvent("issues", epic, T)?.event.type, "touch");
    assert.equal(
      toTurnEvent("issues", issuePayload("opened", undefined, ["priority:p3", "type:epic"]), T),
      null,
    );
  });

  it("state:needs-answer を付けた → blocked、Issue を閉じた → closed", () => {
    assert.deepEqual(toTurnEvent("issues", issuePayload("labeled", "state:needs-answer"), T), {
      issue: 7,
      event: { type: "blocked", at: T },
    });
    assert.deepEqual(toTurnEvent("issues", issuePayload("closed"), T), {
      issue: 7,
      event: { type: "closed", at: T },
    });
  });

  it("PR を開いた → pr-opened、Ready にした → pr-ready、マージされた → merged（Issue はブランチから引く）", () => {
    const ref = "claude/issue-7-x";
    assert.deepEqual(toTurnEvent("pull_request", prPayload("opened", ref), T), {
      issue: 7,
      event: { type: "pr-opened", at: T },
    });
    assert.deepEqual(toTurnEvent("pull_request", prPayload("ready_for_review", ref), T), {
      issue: 7,
      event: { type: "pr-ready", at: T },
    });
    assert.deepEqual(toTurnEvent("pull_request", prPayload("closed", ref, { merged: true }), T), {
      issue: 7,
      event: { type: "merged", at: T },
    });
  });

  it("チェックが failure か timed_out で終わった → ci-failed", () => {
    for (const conclusion of ["failure", "timed_out"]) {
      assert.deepEqual(toTurnEvent("check_run", checkPayload(conclusion), T), {
        issue: 7,
        event: { type: "ci-failed", at: T },
      });
    }
  });

  it("CI でない名前のチェックが失敗しても直さない", () => {
    for (const name of ["review-gate", "risk", "Socket Security: Pull Request Alerts", ""]) {
      const payload = checkPayload("failure");
      payload.check_run.name = name;
      assert.equal(toTurnEvent("check_run", payload, T), null, name);
    }
  });

  it("チェックが付いた PR のうち、Issue を引けた最初のものを使う", () => {
    const payload = checkPayload("failure");
    payload.check_run.pull_requests = [checkPull("feat/other", 11), checkPull("claude/issue-9-x")];
    assert.deepEqual(toTurnEvent("check_run", payload, T), {
      issue: 9,
      event: { type: "ci-failed", at: T },
    });
  });

  it("変更を求めるレビュー → review-changes", () => {
    assert.deepEqual(toTurnEvent("pull_request_review", reviewPayload("changes_requested"), T), {
      issue: 7,
      event: { type: "review-changes", at: T },
    });
  });

  it("番に関係のないラベルの付け外し → touch（見直しの合図だけ。Issue #188）", () => {
    for (const action of ["labeled", "unlabeled"]) {
      for (const label of ["bug", "type:feat"]) {
        assert.deepEqual(
          toTurnEvent("issues", issuePayload(action, label, ["state:needs-help"]), T),
          { issue: 7, event: { type: "touch", at: T } },
          `${action} ${label}`,
        );
      }
    }
  });

  it("next:refine・人の番のラベル・着手の合図のラベルの結果は touch にならない（今までと同じ）", () => {
    const cases: [string, string, string[], unknown][] = [
      ["labeled", "next:refine", ["next:refine"], { type: "refine", at: T }],
      ["labeled", "next:refine", ["next:refine", "state:needs-help"], null],
      ["unlabeled", "next:refine", [], { type: "unrefine", at: T }],
      ["unlabeled", "next:refine", ["next:refine"], null],
      ["labeled", "state:needs-answer", ["state:needs-answer"], { type: "blocked", at: T }],
      ["labeled", "state:needs-help", ["state:needs-help"], { type: "hold", at: T }],
      ["unlabeled", "state:needs-answer", ["state:needs-help"], null],
      [
        "unlabeled",
        "state:needs-help",
        ["next:implement"],
        { type: "resume", auto: true, ready: true, at: T },
      ],
      ["labeled", "next:implement", ["next:implement"], { type: "ready", at: T }],
      ["labeled", "next:human", ["next:human"], { type: "unready", at: T }],
      ["labeled", "next:human", ["next:implement", "next:human"], { type: "unready", at: T }],
      ["unlabeled", "next:implement", [], { type: "unready", at: T }],
    ];
    for (const [action, label, labels, event] of cases) {
      assert.deepEqual(
        toTurnEvent("issues", issuePayload(action, label, labels), T),
        event === null ? null : { issue: 7, event },
        `${action} ${label}`,
      );
    }
  });

  it("直せない出来事は null", () => {
    const cases: [string, unknown][] = [
      ["issues", issuePayload("unlabeled", "state:needs-answer", ["state:needs-help"])],
      ["issues", issuePayload("opened")],
      ["issues", { action: "labeled", label: { name: "next:implement" } }],
      ["pull_request", prPayload("opened", "feat/ingest")],
      ["pull_request", prPayload("synchronize", "claude/issue-7-x")],
      ["check_run", checkPayload("success")],
      ["check_run", checkPayload("neutral")],
      ["check_run", checkPayload("skipped")],
      ["check_run", checkPayload(null, "claude/issue-7-x", "created")],
      ["check_run", checkPayload("failure", "feat/ingest")],
      ["pull_request_review", reviewPayload("approved")],
      ["pull_request_review", reviewPayload("commented")],
      ["pull_request_review", reviewPayload("changes_requested", "feat/ingest")],
      ["issue_comment", issuePayload("created")],
      ["ping", { zen: "z" }],
      ["issues", null],
    ];
    for (const [event, payload] of cases) {
      assert.equal(toTurnEvent(event, payload, T), null, `${event} ${JSON.stringify(payload)}`);
    }
  });
});

describe("toTurnEvent（Issue の本文の変更。Issue #2217）", () => {
  it("Issue の本文を直した → touch。題だけの変更と、見立ての付いていない Issue は読まない", () => {
    const edited = (changes: unknown, labels: string[]) =>
      toTurnEvent("issues", { ...issuePayload("edited", undefined, labels), changes }, T);
    const body = { body: { from: BODY } };
    for (const labels of [["next:implement"], ["state:needs-help"], ["type:feat", "risk:minor"]]) {
      assert.deepEqual(edited(body, labels), { issue: 7, event: { type: "touch", at: T } });
    }
    // 前の本文が空だった Issue に、本文を書いた
    for (const before of [{}, { from: null }]) {
      const event = edited({ body: before }, ["next:implement"]);
      assert.deepEqual(event, { issue: 7, event: { type: "touch", at: T } });
    }
    assert.equal(edited({ title: { from: BODY } }, ["next:implement"]), null);
    assert.equal(edited(undefined, ["next:implement"]), null);
    assert.equal(edited(body, []), null);
    assert.equal(edited(body, ["type:feat"]), null);
  });

  it("見立ての付いていない Issue でも、ラベルを外したときは touch のまま", () => {
    const event = toTurnEvent("issues", issuePayload("unlabeled", "type:feat", []), T);
    assert.deepEqual(event, { issue: 7, event: { type: "touch", at: T } });
  });
});

describe("toTurnEvent（ラベルが重なった Issue の出来事）", () => {
  it("next:research は、next:refine と同じ出来事にする", () => {
    const cases: [string, string | undefined, string[], string | undefined][] = [
      ["opened", undefined, ["next:research"], "refine"],
      ["opened", undefined, ["next:research", "state:needs-answer"], undefined],
      ["labeled", "next:research", ["next:research"], "refine"],
      ["labeled", "next:research", ["next:research", "state:needs-help"], undefined],
      ["unlabeled", "next:research", [], "unrefine"],
      ["unlabeled", "next:research", ["next:refine"], "unrefine"],
      ["unlabeled", "next:research", ["next:research"], undefined],
      ["unlabeled", "state:needs-answer", ["next:research", "next:implement"], "refine"],
    ];
    for (const [action, label, labels, type] of cases) {
      const turn = toTurnEvent("issues", issuePayload(action, label, labels), T);
      assert.equal(turn?.event.type, type, `${action} ${label} ${labels.join(",")}`);
    }
  });

  it("next:refine・人の番のラベル・着手の合図が重なったときの、判定の順", () => {
    const cases: [string, string | undefined, string[], unknown][] = [
      ["opened", undefined, ["next:refine", "state:needs-answer"], null],
      ["opened", undefined, ["next:refine", "state:needs-help"], null],
      ["unlabeled", "next:refine", ["state:needs-answer"], { type: "unrefine", at: T }],
      ["unlabeled", "next:refine", ["state:needs-help"], { type: "unrefine", at: T }],
      ["unlabeled", "next:refine", ["next:refine", "state:needs-answer"], null],
      ["unlabeled", "state:needs-answer", ["next:refine", "state:needs-help"], null],
      [
        "unlabeled",
        "state:needs-answer",
        ["next:refine", "next:implement"],
        { type: "refine", at: T },
      ],
      [
        "labeled",
        "next:implement",
        ["next:implement", "state:needs-answer"],
        { type: "unready", at: T },
      ],
    ];
    for (const [action, label, labels, event] of cases) {
      assert.deepEqual(
        toTurnEvent("issues", issuePayload(action, label, labels), T),
        event === null ? null : { issue: 7, event },
        `${action} ${label} ${labels.join(",")}`,
      );
    }
  });
});

describe("書き込みの権限を GitHub に聞く書き手（Issue #118）", () => {
  const outsider = (association: string, login: unknown = "Hidden-Member") =>
    reviewPayload("changes_requested", "claude/issue-7-x", {
      author_association: association,
      user: { login },
    });

  it("author_association で数えなかった、変更を求めるレビューの書き手だけを、小文字にして返す", () => {
    assert.equal(writerToAsk("pull_request_review", outsider("CONTRIBUTOR")), "hidden-member");
    assert.equal(writerToAsk("pull_request_review", outsider("NONE")), "hidden-member");
  });

  it("内の人・Pullfrog・ほかの出来事・数えないレビュー・login の無い書き手には聞かない", () => {
    assert.equal(writerToAsk("pull_request_review", outsider("MEMBER")), null);
    assert.equal(writerToAsk("pull_request_review", outsider("NONE", "pullfrog[bot]")), null);
    assert.equal(writerToAsk("pull_request_review", outsider("NONE", null)), null);
    assert.equal(writerToAsk("pull_request_review", outsider("NONE", "")), null);
    const approved = reviewPayload("approved", "claude/issue-7-x", {
      author_association: "NONE",
      user: { login: "x" },
    });
    assert.equal(writerToAsk("pull_request_review", approved), null);
    const fork = reviewPayload(
      "changes_requested",
      "claude/issue-7-x",
      { author_association: "NONE", user: { login: "x" } },
      { id: 2, full_name: "stranger/repo" },
    );
    assert.equal(writerToAsk("pull_request_review", fork), null);
    assert.equal(writerToAsk("issues", issuePayload("labeled", "next:refine")), null);
  });

  it("権限を確かめたと渡せば、author_association に依らず review-changes にする（渡さなければ今までどおり）", () => {
    const payload = outsider("NONE");
    assert.equal(toTurnEvent("pull_request_review", payload, T), null);
    assert.deepEqual(toTurnEvent("pull_request_review", payload, T, { writer: true }), {
      issue: 7,
      event: { type: "review-changes", at: T },
    });
    assert.equal(toTurnEvent("pull_request_review", payload, T, { writer: false }), null);
    // 確かめても、PR の頭でない commit へのレビューは数えない
    const stale = reviewPayload("changes_requested", "claude/issue-7-x", {
      author_association: "NONE",
      commit_id: "old",
    });
    assert.equal(toTurnEvent("pull_request_review", stale, T, { writer: true }), null);
    // 捨てる理由は、聞く前の判定（受け口が、聞いた結果で書き直す）
    assert.equal(ignoredReason("pull_request_review", payload), "no-permission");
  });

  it("権限の答え: role_name を先に、無ければ permission を見て、admin・maintain・write を書き込みとする", () => {
    assert.equal(writerFromPermission({ permission: "admin", role_name: "admin" }), true);
    assert.equal(writerFromPermission({ permission: "write", role_name: "maintain" }), true);
    assert.equal(writerFromPermission({ permission: "write", role_name: "write" }), true);
    assert.equal(writerFromPermission({ permission: "read", role_name: "triage" }), false);
    assert.equal(writerFromPermission({ permission: "read", role_name: "read" }), false);
    assert.equal(writerFromPermission({ permission: "none", role_name: "none" }), false);
    assert.equal(writerFromPermission({ permission: "write" }), true);
    // 独自の役割は、permission で見る
    assert.equal(writerFromPermission({ permission: "write", role_name: "custom-dev" }), true);
    assert.equal(writerFromPermission({ permission: "read", role_name: "custom-viewer" }), false);
  });

  it("権限の答えが読めなければ null（聞けなかったとして、数えない）", () => {
    assert.equal(writerFromPermission(null), null);
    assert.equal(writerFromPermission({ message: "Not Found" }), null);
    assert.equal(writerFromPermission({ permission: 1 }), null);
    assert.equal(writerFromPermission([]), null);
  });

  it("覚えた権限は、聞いてから PERMISSION_CACHE_MS の間だけ使う（時計が戻ったら使わない）", () => {
    assert.equal(permissionFresh(T, T), true);
    assert.equal(permissionFresh(T, T + PERMISSION_CACHE_MS - 1), true);
    assert.equal(permissionFresh(T, T + PERMISSION_CACHE_MS), false);
    assert.equal(permissionFresh(T, T - 1), false);
    assert.equal(PERMISSION_CACHE_MS, 60 * 60 * 1000);
  });
});

describe("githubEventTime（GitHub で出来事が起きた時刻）", () => {
  const t = (iso: string) => Date.parse(iso);

  it("Issue のラベルの出来事は updated_at、閉じた出来事は closed_at", () => {
    const issue = { updated_at: "2026-12-15T01:00:00Z", closed_at: "2026-12-15T02:00:00Z" };
    assert.equal(githubEventTime("issues", { action: "labeled", issue }), t(issue.updated_at));
    assert.equal(githubEventTime("issues", { action: "closed", issue }), t(issue.closed_at));
  });

  it("PR は、開いた → created_at、マージされた → merged_at、Ready にした → updated_at", () => {
    const pull_request = {
      created_at: "2026-12-15T01:00:00Z",
      updated_at: "2026-12-15T03:00:00Z",
      merged_at: "2026-12-15T02:00:00Z",
      merged: true,
    };
    const time = (action: string) => githubEventTime("pull_request", { action, pull_request });
    assert.equal(time("opened"), t(pull_request.created_at));
    assert.equal(time("closed"), t(pull_request.merged_at));
    assert.equal(time("ready_for_review"), t(pull_request.updated_at));
  });

  it("チェックは completed_at、レビューは submitted_at", () => {
    const iso = "2026-12-15T04:05:06Z";
    assert.equal(
      githubEventTime("check_run", { action: "completed", check_run: { completed_at: iso } }),
      t(iso),
    );
    assert.equal(
      githubEventTime("pull_request_review", {
        action: "submitted",
        review: { submitted_at: iso },
      }),
      t(iso),
    );
  });

  it("時刻が無い・読めない・知らない出来事は null（受け口は受けた時刻を使う）", () => {
    assert.equal(githubEventTime("issues", { action: "labeled", issue: {} }), null);
    assert.equal(
      githubEventTime("issues", { action: "labeled", issue: { updated_at: "x" } }),
      null,
    );
    assert.equal(githubEventTime("ping", { zen: "z" }), null);
    assert.equal(githubEventTime("issues", null), null);
  });
});

describe("payloadRepository（Webhook の本文のリポジトリ）", () => {
  it("repository.full_name を読む（前後の空白は落とす）", () => {
    assert.equal(payloadRepository({ repository: { full_name: " owner/name " } }), "owner/name");
  });

  it("リポジトリの無い本文・形の違う本文は null", () => {
    for (const payload of [null, "x", {}, { repository: null }, { repository: {} }]) {
      assert.equal(payloadRepository(payload), null);
    }
    assert.equal(payloadRepository({ repository: { full_name: " " } }), null);
    assert.equal(payloadRepository({ repository: { full_name: 1 } }), null);
  });
});
