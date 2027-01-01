/** 第三者役の判定の対象にするレビューのスレッドの選び方。値はすべて作り物。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { NO_REPLY, repliersOf, threadTargets } from "../../src/dispatch/core/review-threads.ts";
import { reviewThreadsRequestOf } from "../../src/github/core/review-threads-request.ts";
import { refusalTypeOf, threadsPageOf } from "../../src/github/core/review-threads.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const T = Date.UTC(2031, 0, 6, 9, 0);
const MIN = 60_000;

type Author = { type: string; login: string } | null;
const user = (login: string): Author => ({ type: "User", login });
const bot = (login: string): Author => ({ type: "Bot", login });

const comment = (id: number, author: Author, at = T - 60 * MIN) => ({
  fullDatabaseId: String(id),
  createdAt: new Date(at).toISOString(),
  lastEditedAt: null,
  url: `https://github.test/pull/7#discussion_r${id}`,
  body: `文 ${id}`,
  author,
});

const thread = (id: string, comments: object[], over: object = {}) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  line: 3,
  diffSide: "RIGHT",
  comments: { pageInfo: { hasNextPage: false }, nodes: comments },
  ...over,
});

const answer = (threads: unknown[], over: object = {}, pageInfo: object = {}) => ({
  data: {
    repository: {
      pullRequest: {
        state: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        title: "題",
        body: "本文",
        baseRefOid: "b".repeat(40),
        headRefName: "topic",
        headRefOid: "a".repeat(40),
        author: user("dev-a"),
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null, ...pageInfo },
          nodes: threads,
        },
        ...over,
      },
    },
  },
});

function pageOf(threads: unknown[], over: object = {}) {
  const page = threadsPageOf(answer(threads, over));
  assert.ok(page);
  return page;
}

const targets = (threads: unknown[], { writers = ["dev-a"], passed = true, draft = false } = {}) =>
  threadTargets(pageOf(threads, { isDraft: draft }), {
    writers: new Set(writers),
    passed,
    now: T,
  });

describe("スレッドの読み方", () => {
  it("bot の名前は [bot] を補って account に持ち、author には入れない", () => {
    const names = (author: Author) => {
      const finding = pageOf([thread("t1", [comment(1, author)])]).threads[0]?.finding;
      return [finding?.author, finding?.account];
    };
    assert.deepEqual(names(bot("codacy-production")), [null, "codacy-production[bot]"]);
    assert.deepEqual(names(user("dev-a")), ["dev-a", "dev-a"]);
    assert.deepEqual(names(null), [null, null]);
  });

  it("指摘・返信・ファイル・行・書いた人・古くなったかを読む。片付いたスレッドは除く", () => {
    const page = pageOf([
      thread("t1", [comment(1, bot("pullfrog")), comment(2, user("dev-a"))], { isOutdated: true }),
      thread("t2", [comment(3, user("dev-b"))], { isResolved: true }),
    ]);
    const rest = (id: number) => {
      const url = `https://github.test/pull/7#discussion_r${id}`;
      return { id, at: T - 60 * MIN, editedAt: null, url, body: `文 ${id}` };
    };
    assert.deepEqual(page.threads, [
      {
        id: "t1",
        path: "src/a.ts",
        line: 3,
        outdated: true,
        finding: { ...rest(1), author: null, account: "pullfrog[bot]", by: "bot" },
        replies: [{ ...rest(2), author: "dev-a", account: "dev-a", by: "person" }],
      },
    ]);
    assert.equal(page.unreadable, 0);
  });

  it("消した行への指摘の行は、変える前のファイルの行なので読まない", () => {
    const [found] = pageOf([thread("t1", [comment(1, null)], { diffSide: "LEFT" })]).threads;
    assert.equal(found?.line, null);
  });

  it("32 ビットを超えるコメントの ID も読む", () => {
    const [found] = pageOf([thread("t1", [comment(8_191_848_275, user("dev-a"))])]).threads;
    assert.equal(found?.finding.id, 8_191_848_275);
  });

  it("コメントを最後まで読めないスレッドと、形の合わないスレッドは、数だけ残す", () => {
    const cut = { comments: { pageInfo: { hasNextPage: true }, nodes: [comment(1, null)] } };
    const page = pageOf([thread("t1", [], cut), { id: "t2" }, thread("t3", [comment(3, null)])]);
    assert.deepEqual(
      page.threads.map((t) => t.id),
      ["t3"],
    );
    assert.equal(page.unreadable, 2);
  });

  it("次のページの印を読む。誤りの付いた答えと、PR の無い答えは読まない", () => {
    assert.equal(threadsPageOf(answer([], {}, { hasNextPage: true, endCursor: "c1" }))?.next, "c1");
    assert.equal(threadsPageOf({ ...answer([]), errors: [{ message: "x" }] }), null);
    assert.equal(threadsPageOf({ data: { repository: { pullRequest: null } } }), null);
  });

  it("誤りの種類は、初めの誤りの、決まった語の形のものだけを読む", () => {
    const typed = (...types: unknown[]) =>
      refusalTypeOf({ data: null, errors: types.map((type) => ({ type, message: "x" })) });
    assert.equal(typed("RATE_LIMITED", "FORBIDDEN"), "RATE_LIMITED");
    for (const type of [undefined, 3, "", "a b", "A".repeat(41)]) assert.equal(typed(type), null);
    for (const other of [typed(), refusalTypeOf(answer([])), refusalTypeOf("<html>")])
      assert.equal(other, null);
  });
});

describe("対象にしない PR", () => {
  const judged = (over: object) => pageOf([], over).judged;

  it("閉じた PR・fork の PR・列の試しの PR・版の PR", () => {
    assert.equal(judged({}), true);
    assert.equal(judged({ state: "MERGED" }), false);
    assert.equal(judged({ isCrossRepository: true }), false);
    const queue = { headRefName: "mergify/merge-queue/abc", author: bot("mergify") };
    assert.equal(judged(queue), false);
    const release = { headRefName: "release-please--main", author: bot("github-actions") };
    assert.equal(judged(release), false);
  });

  it("ブランチの名前だけをまねた、人の PR は対象にする", () => {
    assert.equal(judged({ headRefName: "mergify/merge-queue/abc" }), true);
    assert.equal(judged({ headRefName: "release-please--main" }), true);
  });
});

describe("対象の選び方", () => {
  const replied = (at = T - 10 * MIN) =>
    thread("t1", [comment(1, bot("pullfrog")), comment(2, user("Dev-A"), at)]);
  const bare = thread("t1", [comment(1, user("dev-b"))]);

  it("返信の付いたスレッドは、検査が通っていなくても、最後の返信で対象にする", () => {
    assert.deepEqual(targets([replied()], { passed: false }), [{ thread: "t1", lastReply: 2 }]);
  });

  it("返信の無いスレッドは、人が書いたものも、検査が通ってから対象にする", () => {
    assert.deepEqual(targets([bare], { passed: false }), []);
    assert.deepEqual(targets([bare]), [{ thread: "t1", lastReply: NO_REPLY }]);
  });

  it("古くなったスレッドも対象にする", () => {
    assert.equal(targets([thread("t1", [comment(1, null)], { isOutdated: true })]).length, 1);
  });

  it("返信したばかりのスレッドは、検査が通っていても、まだ対象にしない", () => {
    assert.deepEqual(targets([replied(T - MIN)]), []);
  });

  it("draft の PR は、検査が通るまで、返信があっても対象にしない", () => {
    assert.deepEqual(targets([replied(), bare], { draft: true, passed: false }), []);
    assert.equal(targets([replied()], { draft: true }).length, 1);
  });

  it("権限の無い人・bot（第三者役の App を含む）・消えた人の返信は、無いものとして扱う", () => {
    for (const author of [user("stranger"), bot("n-factory-orchestrator"), null]) {
      const only = thread("t1", [comment(1, bot("pullfrog")), comment(2, author)]);
      assert.deepEqual(targets([only], { passed: false }), []);
      assert.deepEqual(targets([only]), [{ thread: "t1", lastReply: NO_REPLY }]);
      const after = thread("t1", [
        comment(1, bot("pullfrog")),
        comment(2, user("dev-a")),
        comment(3, author),
      ]);
      assert.deepEqual(targets([after]), [{ thread: "t1", lastReply: 2 }]);
    }
  });

  it("権限を聞くのは、返信した人だけ（指摘だけの人と bot は聞かない）", () => {
    const { threads } = pageOf([bare, replied(), replied()]);
    assert.deepEqual(repliersOf(threads), ["dev-a"]);
  });
});

describe("きっかけの出来事", () => {
  const ask = (event: string, payload: object) =>
    reviewThreadsRequestOf(event, payload, DEFAULT_NAMING);
  const request = { kind: "review-threads", pr: 7 };
  const check = (over: object) => ({
    action: "completed",
    check_run: {
      name: "check",
      conclusion: "success",
      app: { slug: "github-actions" },
      pull_requests: [{ number: 7 }],
      ...over,
    },
  });

  it("レビュー（返信）・push・Ready で頼む", () => {
    const pull_request = { number: 7 };
    assert.deepEqual(ask("pull_request_review", { action: "submitted", pull_request }), request);
    assert.deepEqual(ask("pull_request", { action: "synchronize", pull_request }), request);
    assert.deepEqual(ask("pull_request", { action: "ready_for_review", pull_request }), request);
    assert.equal(ask("pull_request_review", { action: "dismissed", pull_request }), null);
    assert.equal(ask("pull_request", { action: "labeled", pull_request }), null);
    assert.equal(ask("issues", { action: "opened", issue: { number: 7 } }), null);
  });

  it("CI・門・レビューの合否のチェックが通ったときだけ頼む", () => {
    assert.deepEqual(ask("check_run", check({})), request);
    const review = { name: "pullfrog-approval", app: { slug: "pullfrog" } };
    assert.deepEqual(ask("check_run", check(review)), request);
    assert.equal(ask("check_run", check({ conclusion: "failure" })), null);
    assert.equal(ask("check_run", check({ name: "other" })), null);
    assert.equal(ask("check_run", check({ pull_requests: [] })), null);
    assert.equal(ask("check_run", { ...check({}), action: "created" }), null);
  });
});
