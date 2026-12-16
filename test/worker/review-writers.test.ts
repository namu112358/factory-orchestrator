/**
 * 書き込みの権限を持つ人のレビューを、籍の見え方に関係なく、指揮の見直し（readObserved）でも数える（Issue #216）。
 *
 * 受け口を通さず（Webhook のレビューは届かない）、偽の GitHub のレビューだけを置いて見直しの合図を送る。見直しは、
 * author_association で数えない人（Pullfrog を除く）の書き込みの権限を、指揮の覚え → 無ければ偽の GitHub
 * （`collaborators/{username}/permission`）の順に知る。ログイン名はどれも作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PULLFROG_REVIEWER } from "../../src/core/rules.ts";
import { clearRecords, count, Factory } from "./support/factory.ts";
import { checks, fires, implemented, poke, PR, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 頭の commit へのレビューを、偽の GitHub に足す（見直しが読む今の姿） */
const review = (
  f: Factory,
  issue: number,
  login: string,
  association: string,
  state: "CHANGES_REQUESTED" | "APPROVED" | "COMMENTED" = "CHANGES_REQUESTED",
) => {
  f.github.reviews.set(PR(issue), [
    ...(f.github.reviews.get(PR(issue)) ?? []),
    {
      state,
      commit_id: SHA(issue),
      submitted_at: new Date().toISOString(),
      author_association: association,
      user: { login },
    },
  ]);
};

/** 権限の問い合わせ（偽の GitHub が受けたもの） */
const permissionAsks = (f: Factory) =>
  f.github.calls.filter((c) => c.path.endsWith("/permission")).map((c) => c.path);

/** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
const reads = (issue: number) =>
  count(
    "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
    issue,
  );

/**
 * レビューを置いた後に見直す。見直し 1 回で読んだ回数を返す。CI は流れている途中にしておく（土台との衝突を読む 1 回が
 * 足されないように。needsConflictRead）
 */
async function reviewNow(f: Factory, issue: number): Promise<number> {
  checks(f, SHA(issue), "pending");
  const before = await reads(issue);
  await poke(f, issue);
  await f.settle();
  return (await reads(issue)) - before;
}

/** 直しを起動した（回 2 が直し） */
async function expectFix(f: Factory, issue: number): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2 });
  expect(fires(f, issue)).toHaveLength(2);
  expect(await f.claim(issue, 2)).toMatchObject({ claimed: true, job: "fix" });
}

/** 直しを起動しない（レビュー待ちのまま） */
async function expectNoFix(f: Factory, issue: number): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait", run: null });
  expect(fires(f, issue)).toHaveLength(1);
}

/** レビュー待ちの見直し 1 回で読む回数（Issue・PR・チェック・レビュー） */
const BASE_READS = 4;

describe("見直しが、書き込みの権限を持つ人のレビューを数える（Issue #216）", () => {
  for (const [association, role] of [
    ["CONTRIBUTOR", "write"],
    ["NONE", "maintain"],
    ["NONE", "admin"],
  ] as const) {
    it(`${association} で権限が ${role} の人の「変更を求める」を数え、直しを起動する。聞いた 1 回を読みの回数に足す`, async () => {
      const f = await Factory.create("live");
      await implemented(f, 9801);
      f.github.permissions.set("hidden-member", role);
      review(f, 9801, "Hidden-Member", association);
      // 大文字を含むログイン名でも、小文字で聞いて数える
      expect(await reviewNow(f, 9801), "権限を聞いた 1 回が足される").toBe(BASE_READS + 1);
      expect(permissionAsks(f)).toEqual([
        "/repos/owner/repo/collaborators/hidden-member/permission",
      ]);
      await expectFix(f, 9801);
      expect(await f.stub.reviewerPermission("hidden-member"), "答えを覚えた").toBe(true);
    });
  }

  it("権限が read の人の「変更を求める」は数えない（聞いた 1 回は読みの回数に足す）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9802);
    f.github.permissions.set("reader", "read");
    review(f, 9802, "reader", "CONTRIBUTOR");
    expect(await reviewNow(f, 9802)).toBe(BASE_READS + 1);
    expect(permissionAsks(f)).toHaveLength(1);
    await expectNoFix(f, 9802);
    expect(await f.stub.reviewerPermission("reader"), "答えを覚えた").toBe(false);
  });

  it("指揮が権限を覚えているときは、問い合わせを送らず、覚えで数える（読みの回数も今のまま）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9803);
    await f.stub.rememberPermission("remembered", true);
    review(f, 9803, "remembered", "NONE");
    expect(await reviewNow(f, 9803)).toBe(BASE_READS);
    expect(permissionAsks(f)).toEqual([]);
    await expectFix(f, 9803);
  });

  it("覚えている「権限なし」でも問い合わせを送らず、数えない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9804);
    await f.stub.rememberPermission("outsider", false);
    f.github.permissions.set("outsider", "write");
    review(f, 9804, "outsider", "NONE");
    expect(await reviewNow(f, 9804)).toBe(BASE_READS);
    expect(permissionAsks(f)).toEqual([]);
    await expectNoFix(f, 9804);
  });

  for (const status of [403, 502]) {
    it(`権限を聞けない（${status}）ときは数えず、覚えない（聞いた 1 回は読みの回数に足す）`, async () => {
      const f = await Factory.create("live");
      await implemented(f, 9805);
      f.github.permissions.set("unknown", "write");
      f.github.permissionFailures.set("unknown", status);
      review(f, 9805, "unknown", "CONTRIBUTOR");
      expect(await reviewNow(f, 9805)).toBe(BASE_READS + 1);
      await expectNoFix(f, 9805);
      expect(await f.stub.reviewerPermission("unknown"), "聞けない答えは覚えない").toBeNull();
    });
  }

  it("REVIEW_WRITERS の人と Pullfrog だけのときは、問い合わせを送らない（読みの回数が今と同じ）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9806);
    review(f, 9806, PULLFROG_REVIEWER, "NONE", "APPROVED");
    review(f, 9806, "maintainer", "MEMBER");
    expect(await reviewNow(f, 9806)).toBe(BASE_READS);
    expect(permissionAsks(f)).toEqual([]);
    await expectFix(f, 9806);
  });

  it("同じ人の複数のレビューでも、聞くのは 1 回。後で Approve したら数えない（readChangesRequested の数え方のまま）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9807);
    f.github.permissions.set("twice", "write");
    review(f, 9807, "twice", "CONTRIBUTOR");
    vi.setSystemTime(Date.now() + 1_000);
    review(f, 9807, "twice", "CONTRIBUTOR", "APPROVED");
    expect(await reviewNow(f, 9807)).toBe(BASE_READS + 1);
    expect(permissionAsks(f)).toHaveLength(1);
    await expectNoFix(f, 9807);
  });

  it("コメントだけのレビュー・前の commit へのレビューの書き手には聞かない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9808);
    review(f, 9808, "commenter", "NONE", "COMMENTED");
    f.github.reviews.set(PR(9808), [
      ...(f.github.reviews.get(PR(9808)) ?? []),
      {
        state: "CHANGES_REQUESTED",
        commit_id: SHA(1),
        submitted_at: new Date().toISOString(),
        author_association: "NONE",
        user: { login: "old-head" },
      },
    ]);
    expect(await reviewNow(f, 9808)).toBe(BASE_READS);
    expect(permissionAsks(f)).toEqual([]);
    await expectNoFix(f, 9808);
  });
});
