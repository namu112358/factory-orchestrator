/**
 * AI が作った PR をオーケストレーターの App が作るときの決め方（作るか・ブランチ・本文・答えの読み方）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createdPullNumber,
  artifactBody,
  artifactWaitMs,
  headFitsIssue,
  openPullBody,
  openPullNumber,
  openPullNumbers,
  prAppId,
  prAppKey,
  prCreator,
  refusalText,
  stackStep,
  tooLongArtifact,
} from "../../src/dispatch/core/open-pull.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/repository/core/naming.ts";

describe("prCreator（/claim の答えの pr_creator）", () => {
  const app = {
    GITHUB_PR_APP_ID: "1",
    GITHUB_PR_APP_PRIVATE_KEY: "pem",
    GITHUB_REPOSITORY: "example-owner/example-app",
  };

  it("PR を作る App の値が 2 つそろい、リポジトリの名前が読めるときだけ app", () => {
    assert.equal(prCreator(app), "app");
    for (const env of [
      {},
      { ...app, GITHUB_PR_APP_ID: undefined },
      { ...app, GITHUB_PR_APP_PRIVATE_KEY: undefined },
      { ...app, GITHUB_PR_APP_ID: " " },
      { ...app, GITHUB_REPOSITORY: undefined },
      { ...app, GITHUB_REPOSITORY: "" },
      { ...app, GITHUB_REPOSITORY: "example-app" },
    ]) {
      assert.equal(prCreator(env), "routine", JSON.stringify(env));
    }
  });

  it("秘密鍵は、ID が読み書きの App と同じときだけ、読み書きの App の鍵で足りる", () => {
    const one = {
      GITHUB_PR_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "shared",
      GITHUB_REPOSITORY: app.GITHUB_REPOSITORY,
    };
    assert.equal(prCreator({ ...one, GITHUB_APP_ID: " 1 " }), "app");
    assert.equal(prAppKey({ ...one, GITHUB_APP_ID: "1" }), "shared");
    assert.equal(
      prAppKey({ ...app, GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "shared" }),
      "shared",
      "別の App だったころの鍵が Cloudflare に残っていても、ID が同じなら読み書きの App の鍵",
    );
    assert.equal(prAppKey({ ...app, GITHUB_APP_ID: "2", GITHUB_APP_PRIVATE_KEY: "other" }), "pem");
    assert.equal(prAppKey({ ...app, GITHUB_APP_ID: "1" }), "pem");
    assert.equal(prCreator({ ...one, GITHUB_APP_ID: "2" }), "routine");
    assert.equal(prCreator(one), "routine");
  });

  it("GITHUB_PR_APP_ID を置かなければ、読み書きの App で PR を作る", () => {
    const only = {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "shared",
      GITHUB_REPOSITORY: app.GITHUB_REPOSITORY,
    };
    assert.equal(prAppId(only), "1");
    assert.equal(prAppId({ ...only, GITHUB_PR_APP_ID: " 2 " }), "2");
    assert.equal(prAppKey(only), "shared");
    assert.equal(prCreator(only), "app");
    assert.equal(prCreator({ ...only, GITHUB_APP_PRIVATE_KEY: "" }), "routine");
    for (const id of ["", " "]) {
      const stale = {
        GITHUB_APP_ID: "1",
        GITHUB_PR_APP_ID: id,
        GITHUB_PR_APP_PRIVATE_KEY: "old",
        GITHUB_REPOSITORY: app.GITHUB_REPOSITORY,
      };
      assert.equal(prCreator(stale), "routine", "残った別の App の鍵には倒さない");
      assert.equal(prAppKey({ ...stale, GITHUB_APP_PRIVATE_KEY: "shared" }), "shared");
    }
    assert.equal(
      prCreator({ ...only, GITHUB_PR_APP_ID: "2" }),
      "routine",
      "別の App を名指ししたら、その App の鍵が要る",
    );
  });
});

describe("headFitsIssue（ブランチがその Issue のものか）", () => {
  it("設定の形でその Issue に戻るブランチだけ", () => {
    assert.equal(headFitsIssue("claude/issue-7", 7, DEFAULT_NAMING), true);
    assert.equal(headFitsIssue("claude/issue-7-fix-label", 7, DEFAULT_NAMING), true);
    assert.equal(headFitsIssue("claude/issue-70", 7, DEFAULT_NAMING), false);
    assert.equal(headFitsIssue("claude/issue-8", 7, DEFAULT_NAMING), false);
    assert.equal(headFitsIssue("main", 7, DEFAULT_NAMING), false);
  });

  it("ブランチの形の設定（ISSUE_BRANCH）に従う", () => {
    const { naming } = parseNaming({ ISSUE_BRANCH: "{login}/issue-{issue}" });
    assert.equal(headFitsIssue("someone/issue-7", 7, naming), true);
    assert.equal(headFitsIssue("claude/issue-7", 7, naming), true, "{login} の無い既定の形も読む");
  });
});

describe("PR を作る本文と答え", () => {
  it("draft で、渡された題・本文・ブランチと、設定の元のブランチに向ける", () => {
    assert.deepEqual(
      openPullBody({ head: "claude/issue-7", title: "fix: 直す", body: "Closes #7" }, "main"),
      { title: "fix: 直す", head: "claude/issue-7", base: "main", body: "Closes #7", draft: true },
    );
  });

  it("作った PR の番号と、同じブランチの開いた PR の番号を読む", () => {
    assert.equal(createdPullNumber({ number: 12 }), 12);
    assert.equal(openPullNumber([{ number: 12 }, { number: 9 }]), 12);
    assert.deepEqual(openPullNumbers([{ number: 12 }, {}, null, { number: 9 }]), [12, 9]);
    for (const bad of [undefined, null, {}, { number: "12" }, { number: 0 }, { number: 1.5 }]) {
      assert.equal(createdPullNumber(bad), null, JSON.stringify(bad));
    }
    for (const bad of [undefined, [], {}, [{}]]) {
      assert.equal(openPullNumber(bad), null, JSON.stringify(bad));
      assert.deepEqual(openPullNumbers(bad), [], JSON.stringify(bad));
    }
  });
});

describe("stackStep（積んだ PR のつなぎ方）", () => {
  const stack = (number: unknown, pulls: unknown[], open: unknown = true) => ({
    number,
    open,
    pull_requests: pulls.map((pull) => ({ number: pull })),
  });

  const layers = { lower: 10, upper: 11 };

  it("下の PR のスタックに、上の PR がもう入っていればそのまま、無ければ足す", () => {
    assert.deepEqual(stackStep([stack(5, [10, 11])], layers), { kind: "linked", number: 5 });
    assert.deepEqual(stackStep([stack(5, [9, 10])], layers), { kind: "add", number: 5 });
  });

  it("使えるスタックが無ければ、新しく作る", () => {
    for (const json of [
      [],
      undefined,
      {},
      [stack(5, [10], false)],
      [stack(5, [8, 9])],
      [stack("5", [10])],
      [{}, null],
    ]) {
      assert.deepEqual(stackStep(json, layers), { kind: "create" }, JSON.stringify(json));
    }
    const brokenPull = [{ number: 5, open: true, pull_requests: [null, { number: 10 }] }];
    assert.deepEqual(stackStep(brokenPull, layers), { kind: "add", number: 5 });
    const closedFirst = [stack(4, [10], false), stack(5, [10])];
    assert.deepEqual(stackStep(closedFirst, layers), { kind: "add", number: 5 });
  });
});

describe("refusalText（GitHub が断った答えの文）", () => {
  it("message と errors の文を並べる。文の無い行は、欄と code で書く", () => {
    const errors = [
      { resource: "PullRequest", code: "custom", message: "No commits between\n main and x" },
      { resource: "PullRequest", field: "head", code: "invalid" },
      "文だけの行",
      {},
      7,
    ];
    assert.equal(
      refusalText({ message: "Validation Failed", errors, documentation_url: "https://x" }),
      "Validation Failed / No commits between main and x / PullRequest head invalid / 文だけの行",
    );
  });

  it("読めない本文は空にし、長い文は 500 字で切る", () => {
    for (const bad of [undefined, null, "<html>", {}, { message: 1, errors: "x" }]) {
      assert.equal(refusalText(bad), "", JSON.stringify(bad));
    }
    assert.equal(refusalText({ message: "x".repeat(2000) }).length, 500);
  });
});

describe("PR の Artifacts に置く証拠と解説", () => {
  it("HTML として置き、commit に結ばない（次の push の後も既定の一覧に残す）", () => {
    assert.deepEqual(artifactBody("<p>前と後</p>"), {
      type: "embedded_html",
      body: "<p>前と後</p>",
    });
  });

  it("長さの上限までは受け、超えたら断る。無ければ受ける", () => {
    const [fits, long] = ["x".repeat(900_000), "x".repeat(900_001)];
    assert.equal(tooLongArtifact({}), null);
    assert.equal(tooLongArtifact({ evidence: fits, explainer: fits }), null);
    assert.equal(tooLongArtifact({ evidence: long, explainer: fits }), "evidence");
    assert.equal(tooLongArtifact({ evidence: fits, explainer: long }), "explainer");
  });

  it("一時的な失敗だけ、2 回まで置き直す", () => {
    assert.deepEqual(
      [0, 1, 2].map((tried) => artifactWaitMs(500, tried)),
      [1000, 3000, null],
    );
    assert.equal(artifactWaitMs(0, 0), 1000);
    for (const status of [403, 404, 422]) assert.equal(artifactWaitMs(status, 0), null);
  });
});
