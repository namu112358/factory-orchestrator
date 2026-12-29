/**
 * 直す仕事: 外の番で Pullfrog の合否か CI が失敗 → 直し（fix）の回 → fixed → 外の番 → 通ったらマージ待ち → merged で終わり。
 * あわせて、オーケストレーターが写したラベルの出来事・next:refine の付け直しを確かめる。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isFireRequest,
  isReadyRequest,
  markedReady,
  readyCheck,
} from "../../src/dispatch/core/dispatch.ts";
import { outcomeFits, parseDoneInput } from "../../src/dispatch/core/run.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import {
  CI_CHECK_NAMES,
  GATE_CHECKS,
  TITLE_CHECK_NAME,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  ROUTINE_PR_AUTHOR,
} from "../../src/flow/core/rules.ts";
import type { DoneOutcome } from "../../src/flow/core/types.ts";
import { toTurnEvent } from "../../src/github/core/github.ts";
import { mergifyConfig } from "./mergify.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);

describe("直しの回", () => {
  it("終わり方 fixed は、直しの回だけが受ける", () => {
    assert.equal(outcomeFits("fix", "fixed"), true);
    for (const outcome of ["blocked", "failed"] as const) {
      assert.equal(outcomeFits("fix", outcome), true, outcome);
    }
    for (const outcome of ["pr-created", "refined"] as const) {
      assert.equal(outcomeFits("fix", outcome), false, outcome);
    }
    for (const job of ["implement", "refine", "rereview"] as const) {
      assert.equal(outcomeFits(job, "fixed"), false, job);
    }
    assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "fixed" }), {
      issue: 7,
      run: 2,
      outcome: "fixed" satisfies DoneOutcome,
    });
  });

  it("直しの起動の依頼は、キューの中身の形として受ける", () => {
    assert.equal(isFireRequest({ issue: 7, run: 2, job: "fix" }), true);
  });
});

describe("通った → Ready → マージ待ち → マージ", () => {});

describe("Ready にする頼み（受け手が確かめること）", () => {
  const A = "a".repeat(40);
  const request = { kind: "ready", issue: 7, pr: 30, sha: A } as const;
  const pull = (o: Record<string, unknown> = {}) => ({
    state: "open",
    draft: true,
    node_id: "PR_node",
    head: { ref: "claude/issue-7", sha: A, repo: { full_name: "owner/repo" } },
    base: { repo: { full_name: "owner/repo" } },
    ...o,
  });

  it("キューの中身の形", () => {
    assert.equal(isReadyRequest(request), true);
    assert.equal(isReadyRequest({ ...request, sha: "abc" }), false);
    assert.equal(isReadyRequest({ ...request, kind: "label" }), false);
    assert.equal(isReadyRequest({ ...request, pr: 0 }), false);
  });

  it("開いていて、Issue のブランチで、頭が頼みの commit で、draft なら Ready にする", () => {
    assert.deepEqual(readyCheck(request, pull()), { kind: "go", nodeId: "PR_node" });
  });

  it("もう Ready なら何もしない。頭が違う・閉じた・ブランチが違うなら古い頼み", () => {
    assert.deepEqual(readyCheck(request, pull({ draft: false })), { kind: "done" });
    assert.deepEqual(
      readyCheck(
        request,
        pull({
          head: { ref: "claude/issue-7", sha: "b".repeat(40), repo: { full_name: "owner/repo" } },
        }),
      ),
      {
        kind: "stale",
      },
    );
    assert.deepEqual(readyCheck(request, pull({ state: "closed" })), { kind: "stale" });
    assert.deepEqual(
      readyCheck(
        request,
        pull({ head: { ref: "claude/issue-8", sha: A, repo: { full_name: "owner/repo" } } }),
      ),
      { kind: "stale" },
    );
    assert.deepEqual(readyCheck(request, null), { kind: "stale" });
    assert.deepEqual(readyCheck(request, pull({ node_id: "" })), { kind: "stale" }, "node_id が空");
    assert.deepEqual(readyCheck(request, pull({ node_id: 1 })), { kind: "stale" }, "node_id が数");
  });

  it("会話で進めた PR は、番号が PR と同じ頼みで、受け持てる形のときだけ Ready にする", () => {
    const own = { ...request, issue: 30 };
    const talk = (over: Record<string, unknown> = {}) =>
      pull({
        user: { login: ROUTINE_PR_AUTHOR },
        head: { ref: "someone/thread-x", sha: A, repo: { full_name: "owner/repo" } },
        base: { ref: "main", repo: { full_name: "owner/repo" } },
        ...over,
      });
    assert.deepEqual(readyCheck(own, talk()), { kind: "go", nodeId: "PR_node" });
    assert.deepEqual(readyCheck(own, talk({ labels: [{ name: "next:human" }] })), {
      kind: "stale",
    });
    assert.deepEqual(readyCheck(own, talk({ user: { login: "someone" } })), { kind: "stale" });
    assert.deepEqual(readyCheck(request, talk()), { kind: "stale" }, "Issue の頼み");
  });

  it("GraphQL の答え: errors があれば失敗、isDraft が false なら成功", () => {
    const ok = { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } };
    assert.equal(markedReady(ok), true);
    assert.equal(markedReady({ data: null, errors: [{ message: "x" }] }), false);
    assert.equal(markedReady({ data: { markPullRequestReadyForReview: null } }), false);
    assert.equal(markedReady({ ...ok, errors: null }), true, "errors が配列でなければ誤りとしない");
    assert.equal(markedReady({ ...ok, errors: [] }), true);
    assert.equal(markedReady([ok]), false);
  });
});

describe("GitHub の出来事の読み方（Pullfrog の合否・CI）", () => {
  const A = "a".repeat(40);
  const checkRun = (
    name: string,
    conclusion: string,
    slug = PULLFROG_APP_SLUG,
    o: { action?: string; sha?: string | null; prHead?: string | null; prNumber?: null } = {},
  ) => ({
    action: o.action ?? "completed",
    check_run: {
      name,
      conclusion,
      completed_at: new Date(T).toISOString(),
      ...(o.sha === null ? {} : { head_sha: o.sha ?? A }),
      app: { slug },
      pull_requests: [
        {
          ...(o.prNumber === null ? {} : { number: 30 }),
          head: {
            ref: "claude/issue-7",
            repo: { id: 1 },
            ...(o.prHead === null ? {} : { sha: o.prHead ?? A }),
          },
          base: { repo: { id: 1 } },
        },
      ],
    },
  });
  const head = { pr: 30, sha: A };

  it("pullfrog-approval が success → review-passed（人が確かめない・commit 付き）、failure・timed_out → review-changes", () => {
    assert.deepEqual(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, "success"), T), {
      issue: 7,
      event: { type: "review-passed", humanCheck: false, head, at: T },
    });
    for (const conclusion of ["failure", "timed_out"]) {
      assert.deepEqual(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, conclusion), T), {
        issue: 7,
        event: { type: "review-changes", at: T },
      });
    }
  });

  it("CI のチェック: 失敗は ci-failed、成功は ci-passed（commit 付き）", () => {
    const ci = CI_CHECK_NAMES[0];
    assert.deepEqual(toTurnEvent("check_run", checkRun(ci, "failure", "github-actions"), T), {
      issue: 7,
      event: { type: "ci-failed", at: T },
    });
    assert.deepEqual(toTurnEvent("check_run", checkRun(ci, "success", "github-actions"), T), {
      issue: 7,
      event: { type: "ci-passed", head, at: T },
    });
  });

  it("CI のほかの App のチェック（GATE_CHECKS）も CI と同じに読む（付けた App のものだけ）", () => {
    for (const g of GATE_CHECKS) {
      assert.deepEqual(toTurnEvent("check_run", checkRun(g.name, "failure", g.appSlug), T), {
        issue: 7,
        event: { type: "ci-failed", at: T },
      });
      assert.deepEqual(toTurnEvent("check_run", checkRun(g.name, "success", g.appSlug), T), {
        issue: 7,
        event: { type: "ci-passed", head, at: T },
      });
      assert.equal(toTurnEvent("check_run", checkRun(g.name, "failure", "someone-else"), T), null);
    }
  });

  it("チェックの commit が、その時の PR の頭と違えば（古い commit の結果）、成功も失敗も直さない", () => {
    const old = { sha: "b".repeat(40), prHead: A };
    for (const conclusion of ["success", "failure"]) {
      assert.equal(
        toTurnEvent(
          "check_run",
          checkRun(PULLFROG_CHECK_NAME, conclusion, PULLFROG_APP_SLUG, old),
          T,
        ),
        null,
      );
      assert.equal(
        toTurnEvent("check_run", checkRun("check", conclusion, "github-actions", old), T),
        null,
      );
    }
  });

  it("成功は、チェックの commit か PR の番号が無ければ直さない（どの PR のどの commit で通ったか分からない）", () => {
    for (const lacking of [{ sha: null }, { prNumber: null }]) {
      const event = (conclusion: string) =>
        toTurnEvent("check_run", checkRun("check", conclusion, "github-actions", lacking), T);
      assert.equal(event("success"), null, JSON.stringify(lacking));
      assert.deepEqual(
        event("failure"),
        { issue: 7, event: { type: "ci-failed", at: T } },
        "失敗は今までどおり直す",
      );
    }
    assert.deepEqual(
      toTurnEvent("check_run", checkRun("check", "success", "github-actions", { prHead: null }), T),
      { issue: 7, event: { type: "ci-passed", head, at: T } },
      "PR の頭が無いときは、チェックの commit で読む",
    );
  });

  it("Pullfrog の App でないものが付けた pullfrog-approval は数えない", () => {
    for (const conclusion of ["success", "failure"]) {
      const forged = checkRun(PULLFROG_CHECK_NAME, conclusion, "someone-else");
      assert.equal(toTurnEvent("check_run", forged, T), null, conclusion);
    }
  });

  it("Pullfrog の実行そのもののチェック（pullfrog）・終わっていない・ほかの結論は数えない", () => {
    assert.equal(toTurnEvent("check_run", checkRun("pullfrog", "success"), T), null);
    assert.equal(toTurnEvent("check_run", checkRun("pullfrog", "failure"), T), null);
    assert.equal(
      toTurnEvent(
        "check_run",
        checkRun(PULLFROG_CHECK_NAME, "success", PULLFROG_APP_SLUG, { action: "created" }),
        T,
      ),
      null,
    );
    for (const conclusion of ["neutral", "skipped"]) {
      assert.equal(toTurnEvent("check_run", checkRun(PULLFROG_CHECK_NAME, conclusion), T), null);
    }
  });

  it("レビュー: 変更を求めた → review-changes。承認・コメントだけ（指摘が無いときの形）は直さない", () => {
    const review = (state: string) => ({
      action: "submitted",
      review: {
        state,
        submitted_at: new Date(T).toISOString(),
        commit_id: A,
        user: { login: `${PULLFROG_APP_SLUG}[bot]`, type: "Bot" },
        author_association: "NONE",
      },
      pull_request: {
        number: 30,
        head: { ref: "claude/issue-7", sha: A, repo: { full_name: "owner/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
      sender: { login: `${PULLFROG_APP_SLUG}[bot]` },
    });
    assert.deepEqual(toTurnEvent("pull_request_review", review("changes_requested"), T), {
      issue: 7,
      event: { type: "review-changes", at: T },
    });
    assert.equal(toTurnEvent("pull_request_review", review("approved"), T), null);
    assert.equal(toTurnEvent("pull_request_review", review("commented"), T), null);
  });
});

describe("送り手（sender）では、出来事を捨てない（#70。#53 の宿題 1 の見分けを替えた）", () => {
  // next:implement は人が付けたもの（着手の合図）
  const labeled = (label: string, login: string, action = "labeled") => ({
    action,
    issue: {
      number: 7,
      updated_at: new Date(T).toISOString(),
      labels: [...new Set([label, LABELS.implement])].map((name) => ({ name })),
    },
    label: { name: label },
    sender: { login },
  });

  it("同じラベルの出来事は、送り手がだれでも同じ番の出来事になる（人もオーケストレーターも同じアカウントで動く）", () => {
    for (const label of ["state:needs-answer", LABELS.refine]) {
      for (const action of ["labeled", "unlabeled"]) {
        const byHuman = toTurnEvent("issues", labeled(label, "someone", action), T);
        for (const login of ["shared-account", "Shared-Account", "factory-writer"]) {
          assert.deepEqual(
            toTurnEvent("issues", labeled(label, login, action), T),
            byHuman,
            `${action}:${label}:${login}`,
          );
        }
      }
    }
    assert.deepEqual(toTurnEvent("issues", labeled(LABELS.implement, "shared-account"), T), {
      issue: 7,
      event: { type: "ready", at: T },
    });
  });
});

describe("毎時の突き合わせ: 整えが止まった後の refine の付け直し（#53 の宿題 2）", () => {});

describe(".mergify.yml の条件は、決まりの値に合う", () => {
  const mergify = mergifyConfig();
  /** CI のチェックを付ける App（GitHub Actions）の slug */
  const CI_APP_SLUG = "github-actions";

  it("CI のチェックと Pullfrog の合否の成功を、付けた App まで縛って、列に入れる条件にする（列の試しの PR でも確かめる条件は CI の check だけ）", () => {
    const ciOf = (names: readonly string[]) =>
      names.map((name) => `check-success=@${CI_APP_SLUG}/${name}`);
    // App のチェック（GATE_CHECKS）は、列の試しの PR で流れるかを確かめていないので、列に入れる条件にだけ置く
    const gates = GATE_CHECKS.map((g) => `check-success=@${g.appSlug}/${g.name}`);
    // 列の試しの PR では、題の検査を流さず（skipped）、Pullfrog も合否を付けないことがあるので、
    // そこでも確かめるマージの条件と規則の成功の条件には置かない
    const onTrial = ciOf(CI_CHECK_NAMES.filter((name) => name !== TITLE_CHECK_NAME));
    assert.ok(CI_CHECK_NAMES.includes(TITLE_CHECK_NAME));
    for (const [section, [conditions, required]] of Object.entries({
      queue: [
        mergify.queue.queue,
        [
          ...ciOf(CI_CHECK_NAMES),
          `check-success=@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`,
          ...gates,
        ],
      ],
      merge: [mergify.queue.merge, onTrial],
      protection: [mergify.protection.success, onTrial],
    })) {
      for (const condition of required)
        assert.ok(conditions.includes(condition), `${section}: ${condition}`);
      const checks = conditions.filter((c) => c.startsWith("check-"));
      assert.deepEqual(
        checks.toSorted(byCodeUnit),
        required.toSorted(byCodeUnit),
        `${section}: App で縛らないチェックの条件が無い`,
      );
    }
  });

  it("自分で列に入れる形（auto_merge_conditions と queue_rules）で、squash でマージし、draft を入れない", () => {
    assert.deepEqual(mergify.top.toSorted(byCodeUnit), [
      "commands_restrictions",
      "merge_protections",
      "merge_protections_settings",
      "merge_queue",
      "priority_rules",
      "queue_rules",
    ]);
    assert.equal(mergify.queueCount, 3);
    assert.equal(mergify.queue.mergeMethod, "squash");
    assert.ok(mergify.autoMerge.includes("-draft"), "auto_merge_conditions");
    assert.ok(mergify.queue.queue.includes("-draft"), "queue_conditions");
  });
});
