/**
 * 試しの前の手当て。A: Mergify の門・B: 他人が番を動かせない・G: 直す仕事が PR を探す形と実装の PR が Issue に結ぶ形・
 * D: 書き込みの結果を残す・H: 番の出来事にしていなかったもの（閉じた PR・取り消しのチェック）。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  GITHUB_SYNC_MAX_ATTEMPTS,
  graphqlError,
  MAX_GRAPHQL_MESSAGE,
  readyCheck,
  writeResult,
} from "../../src/dispatch/core/dispatch.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import {
  APPROVAL_CHECK_NAME,
  CI_CHECK_NAMES,
  GATE_CHECKS,
  TITLE_CHECK_NAME,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PULLFROG_REVIEWER,
  ROUTINE_PR_AUTHOR,
} from "../../src/flow/core/rules.ts";
import {
  githubEventTime,
  issueOfBranch,
  ownPull,
  toTurnEvent,
} from "../../src/github/core/github.ts";
import { pullShape, read as readShape } from "../../src/github/core/schema.ts";
import { branchFor } from "../../src/repository/core/naming.ts";
import { parseYaml, readMergify, type MergifyConfig } from "./mergify.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = { id: 1, full_name: "owner/repo" };
const FORK = { id: 2, full_name: "stranger/repo" };
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const isOwnPull = (pull: unknown): boolean => ownPull(readShape(pullShape, pull));

const pullRequest = (action: string, o: { merged?: boolean; headRepo?: unknown } = {}) => ({
  action,
  pull_request: {
    number: 30,
    merged: o.merged ?? false,
    head: { ref: "claude/issue-7", sha: A, repo: o.headRepo === undefined ? REPO : o.headRepo },
    base: { ref: "probe/setup", repo: REPO },
  },
});
const checkRun = (
  conclusion: string,
  o: { name?: string; slug?: string; headRepo?: unknown; prHead?: string } = {},
) => ({
  action: "completed",
  check_run: {
    name: o.name ?? "check",
    conclusion,
    head_sha: A,
    app: { slug: o.slug ?? "github-actions" },
    pull_requests: [
      {
        number: 30,
        head: {
          ref: "claude/issue-7",
          sha: o.prHead ?? A,
          repo: o.headRepo === undefined ? { id: 1 } : o.headRepo,
        },
        base: { ref: "probe/setup", repo: { id: 1 } },
      },
    ],
  },
});
const review = (
  o: { association?: string; login?: string; commit?: string | null; headRepo?: unknown } = {},
) => ({
  action: "submitted",
  review: {
    state: "changes_requested",
    author_association: o.association ?? "OWNER",
    user: { login: o.login ?? "maintainer" },
    ...(o.commit === null ? {} : { commit_id: o.commit ?? A }),
  },
  pull_request: {
    number: 30,
    head: { ref: "claude/issue-7", sha: A, repo: o.headRepo === undefined ? REPO : o.headRepo },
    base: { ref: "probe/setup", repo: REPO },
  },
});

/** CI のチェック（check）を付ける App（GitHub Actions）の slug */
const CI_APP_SLUG = "github-actions";

/** AI が作った PR の規則にある、このリポジトリのブランチの条件（head-repo-full-name=…） */
function repoCondition(c: MergifyConfig): string {
  const found = c.protection.if.find((x) => x.startsWith("head-repo-full-name="));
  assert.ok(found, "AI が作った PR の規則に、このリポジトリのブランチの条件がある");
  return found;
}

/**
 * `.github/CODEOWNERS` のパスを、Mergify の `files~=` の正規表現にする（ディレクトリは前方一致・ファイルは全体の一致）。
 * パスはリポジトリの根から書き（先頭の `/`）、持ち主だけを Code Owner にする形だけを読む
 */
function codeOwnersPattern(source: string, owner: string): string {
  const paths = source
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"))
    .map((l) => {
      const [path, ...owners] = l.trim().split(/\s+/u);
      assert.ok(path.startsWith("/"), `根から書く: ${l}`);
      assert.deepEqual(owners, [`@${owner}`], `Code Owner は持ち主だけ: ${l}`);
      return path.slice(1);
    });
  assert.ok(paths.length > 0, "CODEOWNERS にパスがある");
  const alternatives = paths.map(
    (p) => p.replaceAll(".", String.raw`\.`) + (p.endsWith("/") ? "" : "$"),
  );
  return `^(${alternatives.join("|")})`;
}

/** 本体の Worker が、PR を作る bot と同じ App の名前で書く */
const CLASS_CHECK = `check-success=@${ROUTINE_PR_AUTHOR.replace("[bot]", "")}/${APPROVAL_CHECK_NAME}`;

function checkTopKeys(c: MergifyConfig): void {
  assert.deepEqual(
    c.top.toSorted(byCodeUnit),
    [
      "commands_restrictions",
      "merge_protections",
      "merge_protections_settings",
      "merge_queue",
      "priority_rules",
      "queue_rules",
    ],
    "一番上の鍵",
  );
}

function checkBatches(c: MergifyConfig): void {
  // 版の PR をほかの PR とまとめると、先頭に出して遅れを見る決まり（#commits-behind=0）が効かない
  const several = { min: "1", max: "5" };
  assert.deepEqual(
    [c.queue, c.releaseQueue].map((q) => q.batchSize),
    [several, undefined],
    "まとめて試す数",
  );
  assert.deepEqual(c.mergeQueue, { max_parallel_checks: "3" }, "同時に試す数");
}

/** 1 つでも欠ければ投げる */
function checkGates(c: MergifyConfig): void {
  checkTopKeys(c);
  checkBatches(c);
  const sections = {
    protect: c.protection.if,
    auto: c.autoMerge,
    queue: c.queue.queue,
    merge: c.queue.merge,
  };
  assert.equal(
    c.protectionCount,
    8,
    "merge_protections の規則は、AI が作った PR と main の必須チェック（版の PR・それ以外・fork の PR・機械の PR の名前だけのもの）と、CODEOWNERS と区分の Approve と、人の名義の PR",
  );
  assert.equal(c.queueCount, 2, "列は AI が作った PR と版の PR の 2 つ（人の PR の列は無い）");
  assert.equal(c.queue.mergeMethod, "squash");
  // 作った人と、このリポジトリのブランチ（fork を除く）は、どの区画にも 1 つずつ
  for (const [name, conditions] of Object.entries(sections)) {
    const authors = conditions.filter((x) => /^-?author\b/u.test(x));
    assert.deepEqual(authors, [`author=${ROUTINE_PR_AUTHOR}`], `${name}: 作った人`);
    const repos = conditions.filter((x) => x.startsWith("head-repo-full-name"));
    assert.equal(repos.length, 1, `${name}: リポジトリ`);
    assert.match(repos[0], /^head-repo-full-name=[\w.-]+\/[\w.-]+$/u, name);
  }
  const repos = new Set(
    Object.values(sections)
      .flat()
      .filter((x) => x.startsWith("head-repo-")),
  );
  assert.equal(repos.size, 1, "リポジトリの名前は 1 つ");
  // 規則の対象・自分で列に入れる・列に入れる: 元のブランチ。ブランチの名前では絞らず（作者で絞る）、版の PR だけを外す
  // （列に入れる 2 つは draft を除く）
  for (const name of ["protect", "auto", "queue"] as const) {
    const heads = sections[name].filter((x) => /^-?head~=/u.test(x));
    assert.deepEqual(heads, ["-head~=^release-please--"], `${name}: ブランチの名前`);
    assert.ok(sections[name].includes("base=main"), `${name}: base=main`);
  }
  for (const name of ["auto", "queue"] as const) assert.ok(sections[name].includes("-draft"), name);
  assert.ok(c.queue.queue.includes("#changes-requested-reviews-by=0"), "変更を求めるレビューが 0");
  // CODEOWNERS のパスに当たるか、区分のチェックが success でない AI が作った PR は、持ち主の Approve の後にだけ列に入る
  // （版の列には置かない）
  const guarded = `files~=${codeOwnersPattern(read(".github/CODEOWNERS"), ownerOf(c))}`;
  const approved = `approved-reviews-by=${ownerOf(c)}`;
  assert.deepEqual(
    c.queue.queueAny,
    [
      [`-${guarded}`, approved],
      [CLASS_CHECK, approved],
    ],
    "CODEOWNERS と区分の Approve",
  );
  assert.deepEqual([c.autoMergeAny, c.releaseQueue.queueAny], [[], []], "ほかの or");
  // チェックは、付けた App まで縛る（列に入れる・マージする）
  // 題の検査と Pullfrog の合否は列の試しの PR で付かないことがあるので、そこでも確かめるマージの条件と規則の成功の条件には置かない
  const ciOf = (names: readonly string[]) =>
    names.map((name) => `check-success=@${CI_APP_SLUG}/${name}`);
  const all = [
    ...ciOf(CI_CHECK_NAMES),
    `check-success=@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`,
    ...GATE_CHECKS.map((g) => `check-success=@${g.appSlug}/${g.name}`),
  ].toSorted(byCodeUnit);
  const onTrial = ciOf(CI_CHECK_NAMES.filter((name) => name !== TITLE_CHECK_NAME)).toSorted(
    byCodeUnit,
  );
  const checked = {
    queue: [c.queue.queue, all],
    merge: [c.queue.merge, onTrial],
    success: [c.protection.success, onTrial],
  } as const;
  for (const [name, [conditions, checks]] of Object.entries(checked)) {
    const found = conditions.filter((x) => x.startsWith("check-")).toSorted(byCodeUnit);
    assert.deepEqual(found, checks, `${name}: チェック`);
  }
  // main の必須チェック（人が手で押すマージも止める）: 版の PR と列の試しの PR のほかは CI の check と App のチェック、
  // 版の PR は CI の要らない App のチェックだけ
  const gateOf = (g: (typeof GATE_CHECKS)[number]) => `check-success=@${g.appSlug}/${g.name}`;
  const gates = GATE_CHECKS.map(gateOf);
  const releaseGates = GATE_CHECKS.filter((g) => g.release).map(gateOf);
  assert.deepEqual(
    c.mainProtections.map((p) => ({
      if: p.if.toSorted(byCodeUnit),
      success: p.success.toSorted(byCodeUnit),
    })),
    [
      {
        // 元の PR が列にいる間は当てない（列の試しの PR に App のチェックが付かずに、時間切れで外れないように）
        if: [
          "-head~=^mergify/merge-queue/",
          "-head~=^release-please--",
          "base=main",
          "queue-position=-1",
        ],
        success: [`check-success=@${CI_APP_SLUG}/check`, ...gates].toSorted(byCodeUnit),
      },
      {
        if: ["base=main", "head~=^release-please--", "queue-position=-1"],
        success: releaseGates.toSorted(byCodeUnit),
      },
      // fork から版の PR・列の試しの PR と同じ名前のブランチで出しても、門が外れない
      {
        if: [`-${repoCondition(c)}`, "base=main"],
        success: [`check-success=@${CI_APP_SLUG}/check`, ...gates].toSorted(byCodeUnit),
      },
      // 機械の PR を外す条件を、同じリポジトリのブランチの名前だけで名乗っても、門が外れない
      {
        if: [
          "-author=github-actions[bot]",
          "-author=mergify[bot]",
          "base=main",
          "head~=^(release-please--|mergify/merge-queue/)",
          "queue-position=-1",
        ],
        success: [`check-success=@${CI_APP_SLUG}/check`, ...gates].toSorted(byCodeUnit),
      },
      // CODEOWNERS の Approve の待ちを、列に入る前の AI が作った PR のチェックに見せる
      {
        if: [
          `author=${ROUTINE_PR_AUTHOR}`,
          "base=main",
          guarded,
          repoCondition(c),
          "queue-position=-1",
        ].toSorted(byCodeUnit),
        success: [approved],
      },
      // 区分の Approve の待ちも同じ
      {
        if: [
          `-${CLASS_CHECK}`,
          `author=${ROUTINE_PR_AUTHOR}`,
          "base=main",
          repoCondition(c),
          "queue-position=-1",
        ].toSorted(byCodeUnit),
        success: [approved],
      },
      // 人の名義の PR は、どのブランチ・リポジトリからでも止める
      { if: [String.raw`-author~=\[bot\]$`, "base=main"], success: [String.raw`author~=\[bot\]$`] },
    ],
    "main の必須チェック",
  );
  // 既定（auto）に戻ると、ジョブの順番待ちだけで列から外れる。版の PR の列は検査を待たない
  assert.deepEqual(
    [c.queue, c.releaseQueue].map((q) => q.checksTimeout),
    ["45 min", undefined],
    "検査の時間切れ",
  );
  checkReleaseQueue(c, releaseGates);
}

/** release-please が GITHUB_TOKEN で版の PR を作る */
const RELEASE_PR_AUTHOR = "github-actions[bot]";

/** リポジトリの持ち主（head-repo-full-name=<持ち主>/<名前> から読む） */
const ownerOf = (c: MergifyConfig): string =>
  repoCondition(c).slice("head-repo-full-name=".length).split("/")[0];

/** 版の PR の列: 持ち主の `@mergifyio queue` でだけ入り、版の門（CI の要らない App のチェック）を求める */
function checkReleaseQueue(c: MergifyConfig, releaseGates: readonly string[]): void {
  const repo = repoCondition(c);
  const release = c.releaseQueue;
  // 先に出すのは版の PR だけ。走っている試しを止めないと、前の PR のマージで main が進み、列から外れる
  assert.deepEqual(
    c.priorityRules,
    [
      {
        name: "版の PR",
        conditions: ["head~=^release-please--", `author=${RELEASE_PR_AUTHOR}`, repo],
        priority: "high",
        allow_checks_interruption: "true",
      },
    ],
    "優先する PR",
  );
  assert.equal(release.mergeMethod, "squash");
  assert.deepEqual(
    release.queue.toSorted(byCodeUnit),
    [
      "#changes-requested-reviews-by=0",
      "#commits-behind=0",
      "-draft",
      `author=${RELEASE_PR_AUTHOR}`,
      "base=main",
      "head~=^release-please--",
      repo,
      ...releaseGates,
    ].toSorted(byCodeUnit),
    "版の PR の列に入れる条件",
  );
  // 変更履歴に載らない変更だけが main に入ると、release-please は既定では版の PR を作り直さない。遅れたままで列に入れない
  const releasePlease = JSON.parse(read("release-please-config.json")) as {
    "always-update"?: boolean;
  };
  assert.equal(releasePlease["always-update"], true, "版の PR をいつも作り直す");
  assert.deepEqual(
    release.merge.toSorted(byCodeUnit),
    [`author=${RELEASE_PR_AUTHOR}`, repo].toSorted(byCodeUnit),
    "版の PR をマージする条件",
  );
  // 版の PR は自分では列に入らない（コメントでだけ入る）
  assert.ok(c.autoMerge.includes("-head~=^release-please--"), "auto_merge_conditions");
  // コメントできるのはリポジトリの持ち主だけ
  assert.deepEqual(c.queueCommand, [`sender=${ownerOf(c)}`], "列に入れるコメントの送り手");
}

describe("A. Mergify の門を縛る（.mergify.yml）", () => {
  const source = read(".mergify.yml");

  it("規則（merge_protections）・自分で列に入れる（auto_merge_conditions）・列に入れる・マージする条件に、門がすべてそろう", () => {
    checkGates(readMergify(source));
  });

  it("CODEOWNERS の正規表現は、番人のパスに当たり、ほかのパスに当たらない", () => {
    const pattern = new RegExp(codeOwnersPattern(read(".github/CODEOWNERS"), "namu112358"), "u");
    const guarded = [
      ".mergify.yml",
      ".github/CODEOWNERS",
      ".github/workflows/ci.yml",
      ".pullfrog/review.md",
      "docs/jobs/classify.md",
      ".claude/agents/factory-classify.md",
      "src/flow/core/change-class.ts",
      "scripts/release-review.ts",
      "src/dispatch/approval-check.ts",
      "src/dispatch/core/approval.ts",
      "src/dispatch/protected-paths.ts",
      "src/dispatch/core/protected-paths.ts",
      "src/github/core/approval-check.ts",
      "src/reconcile/approval-recheck.ts",
      "src/repository/repository.ts",
      "src/console/merge-mode-api.ts",
      "src/console/managers.ts",
      "src/console/core/merge-mode.ts",
      "src/console/policy-approvals-api.ts",
      "src/console/policy-proposals-api.ts",
      "src/console/core/policy-approval.ts",
    ];
    const free = [
      "migrations/0033_repositories.sql",
      "pnpm-lock.yaml",
      "src/flow/core/rules.test.ts",
      "src/director/plan.ts",
      "docs/design/routines.md",
      "x.mergify.yml",
      // 守りを弱めるかが中身で決まるファイルは、区分に任せる
      "package.json",
      ".claude/hooks/owner-guard.mjs",
      ".pullfrog/label.md",
      "src/flow/core/rules.ts",
      "docs/jobs/implement.md",
      // 番人のファイルから分けた、判定に関わらない部品
      "src/repository/core/feature-settings.ts",
      "src/console/managed-list.ts",
    ];
    for (const path of guarded) assert.match(path, pattern, path);
    for (const path of free) assert.doesNotMatch(path, pattern, path);
  });

  it("CODEOWNERS のパスは、どれもリポジトリにある", () => {
    const paths = read(".github/CODEOWNERS")
      .split("\n")
      .filter((l) => l.startsWith("/"))
      .map((l) => l.split(" ")[0].slice(1));
    for (const path of paths) {
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
    }
  });

  it("pull_request_rules の queue の動作は使わない（列に入らなかった形。Issue #76）", () => {
    assert.doesNotMatch(source, /^pull_request_rules:/mu);
  });

  it("どの条件の行を 1 つ消しても、確かめが落ちる", () => {
    const lines = source.split("\n");
    const conditions = lines.flatMap((l, i) => (/^\s+- (?!name:)/u.test(l) ? [i] : []));
    assert.ok(conditions.length >= 22, "条件の行を数えている");
    for (const at of conditions) {
      const cut = lines.filter((_, i) => i !== at).join("\n");
      // 規則の成功の条件・コメントの送り手の条件は 1 行だけなので、消すと区画が空になり、読み手が投げる。ほかの行は確かめが落ちる
      // auto_merge_conditions の「- or:」の行を消すと、中の条件の字下げがそろわず、読み手が投げる
      const emptiesSection =
        (["success_conditions:", "conditions:"].includes(lines[at - 1]?.trim() ?? "") &&
          lines[at + 1]?.trim().startsWith("- ") !== true) ||
        lines[at].trim() === "- or:";
      assert.throws(
        () => checkGates(readMergify(cut)),
        emptiesSection ? Error : assert.AssertionError,
        lines[at],
      );
    }
  });

  it("App で縛らないチェック・別のリポジトリ・別の作った人に書き換えると、確かめが落ちる", () => {
    const swaps: [string, string][] = [
      [`@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`, PULLFROG_CHECK_NAME],
      [`@${CI_APP_SLUG}/check`, "check"],
      [`author=${ROUTINE_PR_AUTHOR}`, "author=someone-else"],
      ["head-repo-full-name=", "head-repo-full-name=stranger/"],
    ];
    for (const [from, to] of swaps) {
      const at = source.lastIndexOf(from);
      const cut = source.slice(0, at) + to + source.slice(at + from.length);
      assert.throws(() => checkGates(readMergify(cut)), assert.AssertionError, from);
    }
  });

  it("読み手は、読めない形を投げる（流れの形・タブ・字下げの崩れ・同じ鍵・区画が無い）", () => {
    assert.throws(() => parseYaml("a: [b, c]"));
    assert.throws(() => parseYaml("a:\n\t- b"));
    assert.throws(() => parseYaml("a:\n  - b\n - c"));
    assert.throws(() => parseYaml("a: b\na: c"));
    assert.throws(() => readMergify("queue_rules:\n  - name: default\n"));
    for (const [text, message] of [
      ["", "空の塊"],
      ["- a\nb: c", "2 行: 並びの中に並びでない行"],
      ["- e: f\n    g: h", "1 行: 読み残し"],
      ["a: b\nfoo", "2 行: 鍵の行でない foo"],
      ["a:", "1 行: a が空"],
      ["a:\nb: c", "1 行: a が空"],
      ["a: b\na: [c]", "2 行: 同じ鍵 a"],
      ["- x\n- e: f\n  e: g", "3 行: 同じ鍵 e"],
      ["- x\n- e:\n  f: g", "2 行: e が空"],
    ]) {
      assert.throws(() => parseYaml(text), { message });
    }
    assert.deepEqual(parseYaml('a:\n  - b\n  - "#c"\nd:\n  - e: f\n    g:\n      - h'), {
      a: ["b", "#c"],
      d: [{ e: "f", g: ["h"] }],
    });
    assert.deepEqual(parseYaml("- a\n- b: c\n  d:\n    - e\n- f"), [
      "a",
      { b: "c", d: ["e"] },
      "f",
    ]);
  });
});

describe("B. fork から出た PR は、番の出来事にしない", () => {
  it("ownPull: 頭と元のリポジトリが同じときだけ true。読めない・消えた fork は false", () => {
    assert.equal(isOwnPull({ head: { repo: REPO }, base: { repo: REPO } }), true);
    assert.equal(
      isOwnPull({ head: { repo: { full_name: "Owner/Repo" } }, base: { repo: REPO } }),
      true,
      "名前の大文字と小文字は区別しない",
    );
    assert.equal(isOwnPull({ head: { repo: { id: 1 } }, base: { repo: { id: 1 } } }), true);
    assert.equal(isOwnPull({ head: { repo: FORK }, base: { repo: REPO } }), false);
    assert.equal(isOwnPull({ head: { repo: { id: 2 } }, base: { repo: { id: 1 } } }), false);
    assert.equal(isOwnPull({ head: { repo: null }, base: { repo: REPO } }), false);
    assert.equal(isOwnPull({ head: { ref: "claude/issue-7" } }), false);
    assert.equal(isOwnPull(null), false);
  });

  it("PR を開いた・Ready にした・マージした・閉じた: fork の PR なら null", () => {
    for (const action of ["opened", "ready_for_review", "closed"]) {
      assert.notEqual(toTurnEvent("pull_request", pullRequest(action), T), null, action);
      assert.equal(toTurnEvent("pull_request", pullRequest(action, { headRepo: FORK }), T), null);
      assert.equal(toTurnEvent("pull_request", pullRequest(action, { headRepo: null }), T), null);
    }
    const merged = pullRequest("closed", { merged: true, headRepo: FORK });
    assert.equal(toTurnEvent("pull_request", merged, T), null);
  });

  it("チェック: fork の PR に付いたものは数えない（同じ名前・同じ App でも）", () => {
    for (const conclusion of ["success", "failure"]) {
      const fork = checkRun(conclusion, { headRepo: { id: 2 } });
      assert.equal(toTurnEvent("check_run", fork, T), null, conclusion);
      const forged = checkRun(conclusion, {
        name: PULLFROG_CHECK_NAME,
        slug: PULLFROG_APP_SLUG,
        headRepo: { id: 2 },
      });
      assert.equal(toTurnEvent("check_run", forged, T), null, conclusion);
    }
  });

  it("Ready にする頼み: PR が fork から出たものなら古い頼み（Ready にしない）", () => {
    const request = { kind: "ready", issue: 7, pr: 30, sha: A } as const;
    const pull = (headRepo: unknown) => ({
      state: "open",
      draft: true,
      node_id: "PR_node",
      head: { ref: "claude/issue-7", sha: A, repo: headRepo },
      base: { repo: REPO },
    });
    assert.equal(readyCheck(request, pull(REPO)).kind, "go");
    assert.deepEqual(readyCheck(request, pull(FORK)), { kind: "stale" });
  });
});

describe("B. 変更を求めるレビューは、書き込みの権限のある人と Pullfrog のもので、PR の頭へのものだけ", () => {
  const changes = { issue: 7, event: { type: "review-changes", at: T } };

  it("OWNER・MEMBER・COLLABORATOR のレビューは数える", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.deepEqual(toTurnEvent("pull_request_review", review({ association }), T), changes);
    }
  });

  it("外の人（CONTRIBUTOR・FIRST_TIME_CONTRIBUTOR・NONE など）のレビューは数えない", () => {
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"]) {
      assert.equal(toTurnEvent("pull_request_review", review({ association }), T), null);
    }
    const noAssociation = review();
    delete (noAssociation.review as Record<string, unknown>).author_association;
    assert.equal(toTurnEvent("pull_request_review", noAssociation, T), null);
  });

  it("Pullfrog のレビューは、関わりが NONE でも数える。名前を似せた人は数えない", () => {
    const pullfrog = review({ association: "NONE", login: PULLFROG_REVIEWER });
    assert.deepEqual(toTurnEvent("pull_request_review", pullfrog, T), changes);
    for (const login of ["pullfrog", "pullfrog-bot", "pullfrog[bot]x"]) {
      assert.equal(
        toTurnEvent("pull_request_review", review({ association: "NONE", login }), T),
        null,
      );
    }
  });

  it("レビューの対象の commit が PR の頭でなければ（古い commit へのレビュー）、数えない", () => {
    assert.equal(toTurnEvent("pull_request_review", review({ commit: B }), T), null);
    assert.equal(toTurnEvent("pull_request_review", review({ commit: null }), T), null);
  });

  it("fork から出た PR へのレビューは、書き手が OWNER でも数えない", () => {
    assert.equal(toTurnEvent("pull_request_review", review({ headRepo: FORK }), T), null);
  });
});

describe("G. 直す仕事が PR を探す形（docs/jobs/fix.md）", () => {
  const fix = read("docs/jobs/fix.md");

  it("前の一致（startswith）で探さず、fork の PR を選ばない", () => {
    assert.doesNotMatch(fix, /startswith/u);
    assert.match(fix, /select\(\.head\.repo\.full_name == \.base\.repo\.full_name\)/u);
  });

  it("手順の正規表現は、Worker（issueOfBranch）と同じ PR を選ぶ", () => {
    const pattern = /test\("\^" \+ env\.BRANCH \+ "(\([^"]+\))"\)/u.exec(fix);
    assert.ok(pattern, "手順に正規表現がある");
    const refs = [
      "claude/issue-1",
      "claude/issue-1-x",
      "claude/issue-1/y",
      "claude/issue-12",
      "claude/issue-10-x",
      "claude/issue-1x",
      "claude/issue-1-r2",
      "claude/issue-12-r2",
      "feat/claude/issue-1",
    ];
    const patternFor = (issue: number): RegExp =>
      new RegExp(`^${branchFor(issue)}${pattern[1]}`, "u");
    for (const issue of [1, 12]) {
      // BRANCH は /claim の答えの branch（既定の設定では claude/issue-<番号>）
      const branchPattern = patternFor(issue);
      for (const ref of refs) {
        assert.equal(branchPattern.test(ref), issueOfBranch(ref) === issue, `${issue} ${ref}`);
      }
    }
  });

  it("$BRANCH・$ISSUE をどこで置くかを書いている（/claim の答え・回の進め方の「値を置く」）", () => {
    assert.match(fix, /`\/claim` の答えの `branch`/u);
    assert.match(fix, /BRANCH=<branch の値>/u);
    assert.match(fix, /`\$ISSUE` は、回の進め方/u);
    assert.match(read("docs/jobs/start.md"), /^ISSUE=\$\(jq -r \.issue/mu);
  });
});

describe("書き方の検査だけが落ちた直しの、短い進め方（docs/jobs/fix.md。Issue #2455）", () => {
  const fix = read("docs/jobs/fix.md");
  const section = (fix.split("\n## 書き方の検査だけが落ちたときの短い進め方\n")[1] ?? "").split(
    "\n## ",
  )[0];
  const [conditions = "", steps = ""] = section.split("\n### 進め方\n");

  it("直しの回だけが、ブランチを取った後・直すものを読む前に分かれる", () => {
    const [before = ""] = (fix.split("\n## すること\n")[1] ?? "").split("\n3. ");
    const gate = before.split("\n2. ")[1] ?? "";
    assert.match(gate, /`job` が `fix` で `pull` が無ければ、コードを読み込む前に/u);
    assert.match(gate, /「書き方の検査だけが落ちたときの短い進め方」の「使う条件」/u);
  });

  it("ほかの理由が 1 つでもあれば、今までの進め方で直す", () => {
    assert.match(conditions, /1 つでも欠けるか迷ったら、今までの進め方/u);
    assert.match(conditions, /^- 土台と衝突していない。マージの列のテストで落ちていない。$/mu);
    assert.match(conditions, /^- 変更を求めるレビューと、まだ直していない止める指摘が無い。$/mu);
    assert.match(conditions, /^- 落ちているチェックが次の表のものだけで.*commit status が無い/mu);
    assert.match(conditions, /安全の指摘.*カバレッジの不足.*人が確かめる指摘.*1 つも無い/u);
    assert.match(conditions, /種類が少ないか、何も出なければ.*名前が空.*分からなければ今までの/u);
  });

  it("表の 3 つの検査は、GATE_CHECKS の名前と App のまま", () => {
    const rows = [...conditions.matchAll(/^ {2}\| `([^`]+)` +\| `([^`]+)` +\|/gmu)].map(
      ([, name, appSlug]) => `${name} ${appSlug}`,
    );
    const gates = GATE_CHECKS.filter(({ appSlug }) =>
      ["codescene-access", "codacy-production", "sonarqubecloud"].includes(appSlug),
    ).map(({ name, appSlug }) => `${name} ${appSlug}`);
    assert.equal(rows.length, 3);
    assert.deepEqual(new Set(rows), new Set(gates));
  });

  it("sonnet を名前で指定し、呼べなければ本体が直す。確かめとレビューは本体に残る", () => {
    assert.match(steps, /`model` に `sonnet` を指定して 1 体呼び/u);
    assert.match(steps, /どちらの種類でも呼べないときは、本体が今までの進め方で直します/u);
    assert.match(steps, /`AGENTS\.md` の「コマンド」の 4 つを本体が流し/u);
    assert.match(steps, /「すること」の 5（push の前のレビューから）・6・7 に進みます/u);
    assert.match(steps, /この PR が変えたほかの関数.*も同じ規則に当たらないかを見て/u);
  });

  it("commit に残す行を、次の回が読んで、同じ検査なら今までの進め方に戻る", () => {
    const mark = "直し方: 軽いモデル（<チェックの名前>）";
    assert.ok(steps.includes(`commit の本文に、落ちていた検査ごとに \`${mark}\` の 1 行を`));
    const rule = conditions.split("\n").find((line) => line.includes(`\`${mark}\``)) ?? "";
    assert.match(rule, /`git log --format=%B origin\/<base>\.\.HEAD`.*行があれば、使わない/u);
  });
});

describe("G. 実装の PR が Issue に結ぶ形（docs/jobs/implement.md・fix.md。Issue #239）", () => {
  const implement = read("docs/jobs/implement.md");
  const fix = read("docs/jobs/fix.md");

  it("終わりの条件をすべて満たしたら Closes、一部だけなら Refs と残りを本文に書く", () => {
    assert.match(implement, /すべて\*{0,2}満たしたときは、`Closes #<issue>` と書きます/u);
    assert.match(
      implement,
      /一部だけ\*{0,2}のときは、`Refs #<issue>` と書き、残り（満たしていない条件）を本文に書きます/u,
    );
  });

  it("迷ったら Refs にする（閉じる側に倒さない）", () => {
    assert.match(implement, /迷ったら `Refs` にします/u);
  });

  it("直しの回で本文を変えるときも、結び方を崩さず、範囲が変われば合わせる", () => {
    assert.match(fix, /`Closes #<issue>`・`Refs #<issue>`/u);
    assert.match(fix, /本文の結び方も合わせます/u);
  });

  it("大きさで止められて一部を外す直しは、送る前に Refs に替え、残りを leftovers で知らせる", () => {
    const [, rest = ""] = fix.split("\n### 分ける");
    const [split = ""] = rest.split("\n### 分けない");
    const refs = split.indexOf("`Closes #<issue>` を `Refs #<issue>` に替えます");
    const push = split.indexOf("**7 で送り、");
    assert.ok(refs !== -1 && refs < push);
    assert.match(split, /`git log --format=%B origin\/<base>\.\.HEAD` で確かめます/u);
    assert.match(split.slice(push), /`leftovers` を足し/u);
    assert.match(
      read("docs/jobs/start.md"),
      /`Refs` で結ぶ PR がこの Issue に残した分は、.*入れます/u,
    );
  });
});

describe("不具合を直すとき、同じ形の誤りを探す決まり（docs/jobs/implement.md・fix.md。Issue #2101）", () => {
  const sectionOf = (text: string): string =>
    (text.split("\n## 同じ形の誤りを探す\n")[1] ?? "").split("\n## ")[0];
  const implement = read("docs/jobs/implement.md");
  const section = sectionOf(implement);

  it("不具合の直しだけにかかり、探さずに終えてよい場合がある", () => {
    assert.match(section, /種類が `fix` になる変更）だけで行い/u);
    assert.match(section, /その場所だけの事情なら、ここで終えます/u);
    assert.match(implement, /^ {3}- 不具合の直しなら、.*下の「同じ形の誤りを探す」/mu);
  });

  it("同じ PR に収まらないものは、leftovers で残す", () => {
    assert.match(section, /ほかは直さず、`leftovers` に入れます/u);
  });

  it("直しの回は、決まりを写さずに指し、この PR が足した変更の中だけを探す", () => {
    const fix = read("docs/jobs/fix.md");
    assert.equal(sectionOf(fix), "");
    const rule = fix.split("\n").find((line) => line.includes("の「同じ形の誤りを探す」"));
    assert.match(
      rule ?? "",
      /この PR が足した変更（`git diff origin\/<base>\.\.\.HEAD`）の中だけ/u,
    );
    assert.match(rule ?? "", /前からあった誤りは直さず、`leftovers` で残します/u);
  });
});

describe("PR を作る App の無いリポジトリでは、人の名義の PR を作らずに止まる（docs/jobs/。Issue #2261）", () => {
  const implement = read("docs/jobs/implement.md");
  const reassess = read("docs/jobs/reassess.md");

  it("実装の回は、作り始める前に pr_creator を見る", () => {
    const steps = implement.split("\n## すること\n")[1] ?? "";
    const before = steps.split("\n2. ")[0] ?? "";
    assert.match(before, /`pr_creator` を見ます。`app` でなければ（項目が無いときも）/u);
    assert.match(before, /下の「PR を作る App が無いとき」/u);
  });

  it("理由と、値を置く文書を Issue に残して blocked で終える", () => {
    const section = (implement.split("\n## PR を作る App が無いとき\n")[1] ?? "").split("\n## ")[0];
    assert.match(section, /docs\/runbooks\/setup\.md#秘密の値を置く/u);
    assert.match(read("docs/runbooks/setup.md"), /^## 秘密の値を置く$/mu);
    assert.match(section, /`comment_id` に入れ、`blocked` で終えます/u);
  });

  it("見直しの回は、作り直しを選ばず、今の PR を閉じない", () => {
    const rule = reassess.split("\n").find((line) => line.includes("- **作り直す**: "));
    assert.match(rule ?? "", /`pr_creator` が `app` でなければ（項目が無いときも）.*「人に渡す」/u);
    assert.match(rule ?? "", /今の PR は閉じず/u);
  });
});

describe("PR の本文の見出し（.github/pull_request_template.md・docs/jobs/implement.md）", () => {
  it("手順に書いた見出しと順が、ひな形と同じ（手順は、ひな形の無いリポジトリの回にも渡る）", () => {
    const headings = [...read(".github/pull_request_template.md").matchAll(/^## (.+)$/gmu)].map(
      (match) => `「${match[1]}」`,
    );
    assert.ok(headings.length > 0);
    assert.ok(
      read("docs/jobs/implement.md").includes(`PR の本文は、${headings.join("")}の順の見出し`),
    );
  });

  it("400 行を超えるときの小見出しと 2 行の名前が、ひな形・手順書・決まり・レビューの基準で同じ", () => {
    const [, scope = ""] = read(".github/pull_request_template.md").split(
      "## スコープと影響範囲\n",
    );
    const heading = /^### .+$/mu.exec(scope)?.[0] ?? "";
    const names = [...scope.matchAll(/^([^\s:<]+): </gmu)].map((match) => `${match[1]}:`);
    assert.equal(heading, "### これ以上分けられない根拠");
    assert.deepEqual(names, ["考えた分け方:", "分けない理由:"]);
    for (const path of [
      "docs/jobs/implement.md",
      "docs/jobs/fix.md",
      "docs/jobs/record.md",
      "AGENTS.md",
      ".pullfrog/review.md",
    ]) {
      const text = read(path);
      assert.ok(text.includes(`\`${heading}\``), path);
      assert.ok(text.includes("400 行"), path);
    }
    for (const path of ["docs/jobs/implement.md", "docs/jobs/fix.md", ".pullfrog/review.md"]) {
      for (const name of names) assert.ok(read(path).includes(name), `${path}: ${name}`);
    }
  });
});

describe("D. 書き込みの結果を残す（core）", () => {
  it("GraphQL の誤り: 最初の誤りの type と、message の先頭 200 文字", () => {
    assert.equal(graphqlError({ data: { x: 1 } }), null);
    assert.equal(graphqlError({ errors: [] }), null);
    assert.equal(graphqlError(null), null);
    assert.deepEqual(
      graphqlError({ errors: [{ type: "FORBIDDEN", message: "no" }, { type: "OTHER" }] }),
      { type: "FORBIDDEN", message: "no" },
    );
    assert.deepEqual(graphqlError({ errors: ["x"] }), { type: null, message: null });
    assert.deepEqual(graphqlError({ errors: [{ type: "", message: 1 }] }), {
      type: null,
      message: null,
    });
    assert.equal(graphqlError({ errors: "x" }), null);
    const long = graphqlError({ errors: [{ message: "x".repeat(500) }] });
    assert.equal(long?.type, null);
    assert.equal(long?.message?.length, MAX_GRAPHQL_MESSAGE);
    assert.equal(MAX_GRAPHQL_MESSAGE, 200);
  });

  it("結果の決め方: fatal はあきらめた、受け直しは上限の回数であきらめた、ok は書く前に分かったこと", () => {
    assert.equal(writeResult({ kind: "fatal" }, "written", 1), "gave-up");
    assert.equal(writeResult({ kind: "retry", delaySeconds: 30 }, "written", 1), "retry");
    assert.equal(
      writeResult({ kind: "retry", delaySeconds: 30 }, "written", GITHUB_SYNC_MAX_ATTEMPTS),
      "gave-up",
    );
    assert.equal(writeResult({ kind: "ok" }, "written", 1), "written");
    assert.equal(writeResult({ kind: "ok" }, "unchanged", 1), "unchanged");
    assert.equal(writeResult({ kind: "ok" }, "stale", 1), "stale");
  });

  it("受け直しの上限は、wrangler.jsonc の写しのキューの max_retries と同じ", () => {
    const wrangler = read("wrangler.jsonc");
    const match = /"queue": "routines-metrics-github-sync", "max_retries": (\d+)/u.exec(wrangler);
    assert.ok(match);
    assert.equal(Number(match[1]), GITHUB_SYNC_MAX_ATTEMPTS);
  });
});

describe("H. マージせずに閉じた PR・取り消しや承認待ちのチェック", () => {
  it("マージせずに閉じた → pr-closed（時刻は closed_at）", () => {
    const closed = pullRequest("closed");
    assert.deepEqual(toTurnEvent("pull_request", closed, T), {
      issue: 7,
      event: { type: "pr-closed", at: T },
    });
    const at = (o: Record<string, unknown>) => ({
      ...closed,
      pull_request: { ...closed.pull_request, ...o },
    });
    const closedAt = new Date(T + 5000).toISOString();
    const updatedAt = new Date(T + 9000).toISOString();
    assert.equal(
      githubEventTime("pull_request", at({ closed_at: closedAt, updated_at: updatedAt })),
      T + 5000,
    );
    assert.equal(githubEventTime("pull_request", at({ updated_at: updatedAt })), T + 9000);
  });

  it("CI・Pullfrog の合否が cancelled か action_required → check-halted。neutral・skipped は直さない", () => {
    const pullfrog = { name: PULLFROG_CHECK_NAME, slug: PULLFROG_APP_SLUG };
    for (const conclusion of ["cancelled", "action_required"]) {
      for (const o of [{}, pullfrog]) {
        assert.deepEqual(toTurnEvent("check_run", checkRun(conclusion, o), T), {
          issue: 7,
          event: { type: "check-halted", at: T },
        });
      }
      // 古い commit・数えないチェックの取り消しは、直さない
      assert.equal(toTurnEvent("check_run", checkRun(conclusion, { prHead: B }), T), null);
      assert.equal(toTurnEvent("check_run", checkRun(conclusion, { name: "lint" }), T), null);
    }
    for (const conclusion of ["neutral", "skipped", "stale"]) {
      assert.equal(toTurnEvent("check_run", checkRun(conclusion), T), null, conclusion);
    }
  });
});
