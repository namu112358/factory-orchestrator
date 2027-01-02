/**
 * 離れていた人（AFK）が戻った後、重なる PR の衝突は、次に入れる 1 本だけを直す（src/director/merge-order-store.ts）。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { ATTENDED_QUIET_MS } from "../../src/director/core/attended.ts";
import { testAppPem } from "./support/app-key.ts";
import { awaitMarkOf, deliver, opened, ownerApproves } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import {
  approvable,
  checks,
  fires,
  label,
  openPull,
  PR,
  pullOf,
  SHA,
  STOP,
} from "./support/plan-flow.ts";
import { leave, startEachTestClean } from "./support/records.ts";

const APP = 12345;
/** 変更ファイルが 1 つ・2 つ・3 つで、どれも同じファイル a に触る */
const [FIRST, SECOND, THIRD] = [23_061, 23_062, 23_063];
/** ほかと重ならない */
const APART = 23_064;
/** 会話で進めた PR */
const TALK = 7601;
/** 会話で進めた、TALK と重ならない PR */
const OTHER_TALK = 7602;

startEachTestClean();

const paths = (...names: string[]) =>
  names.map((name) => ({ filename: `src/${name}.ts`, status: "modified" }));

function answer(f: Factory, { sha }: Pick<FakePull, "sha">): void {
  checks(f, sha, "success");
  const app = { id: APP };
  f.github.checks
    .get(sha)!
    .push({ name: "merge-approval", status: "completed", conclusion: "neutral", app });
}

async function begin(): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
  return f;
}

/** Issue の PR が、衝突せずに dev-a の Approve を待っている */
async function waiting(f: Factory, issue: number, files: string[]): Promise<void> {
  f.github.issueAssignees.set(issue, ["dev-a"]);
  f.github.files.set(PR(issue), paths(...files));
  await approvable(f, issue);
  const pull = pullOf(f, issue)!;
  answer(f, pull);
  await deliver(f, pull);
  await f.settle();
}

const conflicts = (pull: FakePull) =>
  Object.assign(pull, { mergeable: false, mergeableState: "dirty" });
const fits = (pull: FakePull) => Object.assign(pull, { mergeable: true, mergeableState: "clean" });

const review = async (f: Factory, issue: number) => {
  await label(f, issue, [...f.github.labelsOf(issue)]);
  await f.settle();
};

/** dev-a が 10 時間の予定で離れ、その間に issues の PR が全部、土台と衝突した */
async function away(f: Factory, issues: number[]): Promise<void> {
  await f.advance(MIN);
  await leave("dev-a", f.now, f.now + 10 * HOUR);
  for (const issue of issues) await review(f, issue);
  for (const issue of issues) {
    conflicts(pullOf(f, issue)!);
    await review(f, issue);
  }
  await f.advance(MIN);
}

/** 終わりの予定の時刻を過ぎた（出来事は届かない） */
async function back(f: Factory): Promise<void> {
  await f.advance(10 * HOUR);
  await f.settle();
}

/** 重なる 3 つの PR がたまり、dev-a が戻った */
async function piled(): Promise<Factory> {
  const f = await begin();
  await waiting(f, THIRD, ["a", "b", "c"]);
  await waiting(f, SECOND, ["a", "b"]);
  await waiting(f, FIRST, ["a"]);
  await away(f, [THIRD, SECOND, FIRST]);
  return f;
}

/** 実装の回を除いた起動の数 */
const asked = (f: Factory, ...issues: number[]) =>
  issues.map((issue) => fires(f, issue).length - 1);

/** 直しの回が衝突を解いた */
async function solved(f: Factory, issue: number): Promise<void> {
  const claim = await f.claim(issue, 2, `fix-${issue}`);
  const pull = fits(pullOf(f, issue)!);
  pull.sha = SHA(issue * 10);
  answer(f, pull);
  await deliver(f, pull);
  expect(await f.done(issue, 2, "fixed", claim.token as string)).toBe(200);
  await f.settle();
}

/** 閉じたと出来事が届いた。土台は動かない */
const closes = (f: Factory, pull: FakePull) =>
  deliver(f, Object.assign(pull, { state: "closed" }), "closed");

const merges = (f: Factory, pull: FakePull) =>
  closes(f, Object.assign(pull, { mergedAt: new Date(f.now).toISOString() }));

const takesOver = (f: Factory) => label(f, FIRST, STOP);

const holdsPull = (f: Factory, pull: FakePull) => {
  f.github.labels.set(pull.number, new Set(STOP));
  return deliver(f, pull, "labeled");
};

/** 担当者が、離れている dev-b に替わった出来事。issue は Issue か、会話で進めた PR の番号 */
async function handsTo(f: Factory, issue: number): Promise<void> {
  await leave("dev-b", f.now);
  const people = { sender: null, assignee: null, author: null, mark: false };
  await f.stub.receive({
    deliveryId: `handed-${issue}`,
    issue,
    event: null,
    people: { ...people, assignees: ["dev-b"], at: f.now },
  });
}

/** Issue だけが閉じ、PR は開いたまま残る */
async function dropsIssue(f: Factory): Promise<void> {
  f.github.closed.add(FIRST);
  await review(f, FIRST);
}

describe("離れていた人が戻った後の、重なる PR の衝突", () => {
  it("予定の時刻で切れても、次に入れる 1 本だけを直し、後ろは 100 時間たっても起こさず、人待ちにもしない", async () => {
    const f = await piled();
    expect(asked(f, FIRST, SECOND, THIRD), "離れている間").toEqual([0, 0, 0]);
    await back(f);
    expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 0, 0]);
    await solved(f, FIRST);
    await f.advance(100 * HOUR);
    await f.settle();
    expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 0, 0]);
    for (const issue of [SECOND, THIRD]) {
      expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait", wait: null });
    }
  });

  it.each([merges, closes, takesOver, holdsPull, dropsIssue])(
    "先頭が抜けたら、突き合わせを待たずに次の 1 本だけを直す（%o）",
    async (leaves) => {
      const f = await piled();
      await back(f);
      await solved(f, FIRST);
      await f.advance(5 * MIN);
      await leaves(f, pullOf(f, FIRST)!);
      await f.advance(2 * MIN);
      await f.settle();
      expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 1, 0]);
    },
  );

  it("次の AFK で D1 の行が上書きされた後と、D1 を読めない間も、一斉に直さない", async () => {
    const f = await piled();
    await env.DB.exec("DELETE FROM afk");
    await leave("dev-a", f.now, f.now + HOUR);
    await back(f);
    for (const issue of [THIRD, SECOND, FIRST]) await review(f, issue);
    expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 0, 0]);
  });

  it("離れている間に D1 を読めなくても、一斉に直さない", async () => {
    const f = await piled();
    await env.DB.exec("ALTER TABLE afk RENAME TO afk_away");
    try {
      for (const issue of [THIRD, SECOND, FIRST]) await review(f, issue);
    } finally {
      await env.DB.exec("ALTER TABLE afk_away RENAME TO afk");
    }
    expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 0, 0]);
  });

  it("後ろの PR も、Approve されたら順番を待たずに直す", async () => {
    const f = await piled();
    await back(f);
    await ownerApproves(f, pullOf(f, THIRD)!);
    await f.advance(2 * MIN);
    await f.settle();
    expect(asked(f, FIRST, SECOND, THIRD)).toEqual([1, 0, 1]);
  });

  it("後ろの PR も、衝突のほかに落ちていれば直す", async () => {
    const f = await piled();
    await back(f);
    checks(f, SHA(THIRD), "failure");
    await review(f, THIRD);
    expect(asked(f, SECOND, THIRD)).toEqual([0, 1]);
  });

  it("重ならない PR と、変更ファイルを全部は読めていない PR は、順番を待たずに直す", async () => {
    const f = await begin();
    await waiting(f, SECOND, ["a", "b"]);
    await waiting(f, FIRST, ["a"]);
    await waiting(f, APART, ["z"]);
    await waiting(f, THIRD, ["a", ...Array.from({ length: 99 }, (_, i) => `many-${i}`)]);
    await away(f, [SECOND, FIRST, APART, THIRD]);
    await back(f);
    expect(asked(f, FIRST, SECOND, APART, THIRD)).toEqual([1, 0, 1, 1]);
  });

  it("戻った後に Approve 待ちになった PR は、順番を待たない", async () => {
    const f = await begin();
    await waiting(f, FIRST, ["a"]);
    await away(f, [FIRST]);
    await back(f);
    await waiting(f, SECOND, ["a", "b"]);
    conflicts(pullOf(f, SECOND)!);
    await review(f, SECOND);
    expect(await awaitMarkOf(f, PR(SECOND))).toBeNull();
    expect(asked(f, FIRST, SECOND)).toEqual([1, 1]);
  });

  it("先頭の変更ファイルが替わって重ならなくなるか、担当者が離れている人に替わったら、突き合わせを待たずに次を直す", async () => {
    const rewritten = async (f: Factory) => {
      const pull = Object.assign(pullOf(f, FIRST)!, { sha: SHA(FIRST * 10) });
      f.github.files.set(PR(FIRST), paths("z"));
      answer(f, pull);
      await deliver(f, pull);
    };
    const handed = async (f: Factory) => {
      f.github.issueAssignees.set(FIRST, ["dev-b"]);
      await handsTo(f, FIRST);
    };
    for (const change of [rewritten, handed]) {
      await env.DB.exec("DELETE FROM afk");
      const f = await piled();
      fits(pullOf(f, FIRST)!);
      await review(f, FIRST);
      await back(f);
      expect(asked(f, FIRST, SECOND, THIRD), change.name).toEqual([0, 0, 0]);
      await change(f);
      await f.advance(2 * MIN);
      await f.settle();
      expect(asked(f, FIRST, SECOND, THIRD), change.name).toEqual([0, 1, 0]);
    }
  });

  it("人が Issue のブランチで進める PR は順番に入れない", async () => {
    const f = await begin();
    await waiting(f, SECOND, ["a", "b"]);
    openPull(f, FIRST, SHA(FIRST), false);
    f.github.issueAssignees.set(FIRST, ["dev-a"]);
    f.github.files.set(PR(FIRST), paths("a"));
    const pull = pullOf(f, FIRST)!;
    answer(f, pull);
    await deliver(f, pull);
    await f.settle();
    await away(f, [FIRST, SECOND]);
    expect(await f.planOf(FIRST)).toMatchObject({ phase: "human-driven" });
    expect(await awaitMarkOf(f, PR(FIRST))).not.toBeNull();
    await back(f);
    expect(asked(f, SECOND)).toEqual([1]);
    expect(fires(f, FIRST)).toEqual([]);
  });

  it("まだ離れている人の PR は順番に入れない", async () => {
    const f = await begin();
    await waiting(f, FIRST, ["a"]);
    await waiting(f, SECOND, ["a", "b"]);
    f.github.issueAssignees.set(FIRST, ["dev-b"]);
    await leave("dev-b", f.now);
    await away(f, [FIRST, SECOND]);
    await back(f);
    expect(asked(f, FIRST, SECOND)).toEqual([0, 1]);
  });
});

describe("会話で進めた PR の入った組", () => {
  /** 会話の PR は、離れている間は衝突していない */
  async function withTalk({ files = ["a"], assignee = "dev-a", gate = "true" } = {}): Promise<{
    f: Factory;
    talk: FakePull;
  }> {
    const f = await begin();
    f.extraVars = { ...f.extraVars, PLAN_OVERLAP_GATE: gate };
    f.github.files.set(TALK, paths(...files));
    answer(f, { sha: SHA(TALK) });
    const talk = await opened(f, TALK, { assignees: [assignee] });
    if (assignee !== "dev-a") await leave(assignee, f.now);
    await waiting(f, SECOND, ["a", "b"]);
    await away(f, [SECOND]);
    expect(await awaitMarkOf(f, TALK)).not.toBeNull();
    await f.advance(ATTENDED_QUIET_MS);
    return { f, talk };
  }

  const conflicted = async (f: Factory, talk: FakePull) => {
    await deliver(f, conflicts(talk));
    await f.settle();
  };

  it("先頭なら直し、後ろの Issue の PR を待たせる", async () => {
    const { f, talk } = await withTalk();
    await back(f);
    expect(asked(f, SECOND), "先頭は衝突していない").toEqual([0]);
    await conflicted(f, talk);
    expect([fires(f, TALK).length, ...asked(f, SECOND)]).toEqual([1, 0]);
  });

  it("重なりの関門が切でも、衝突していない会話の PR を先頭に数える", async () => {
    const { f } = await withTalk({ gate: "false" });
    await back(f);
    expect(asked(f, SECOND)).toEqual([0]);
  });

  it("衝突したことの無い会話の PR も、担当者がまだ離れていれば、順番に入れない", async () => {
    const { f } = await withTalk({ assignee: "dev-b" });
    await back(f);
    expect(asked(f, SECOND)).toEqual([1]);
  });

  const human = (f: Factory, talk: FakePull) => {
    f.github.labels.set(TALK, new Set(STOP));
    return deliver(f, talk, "edited");
  };

  const retargeted = (f: Factory, talk: FakePull) =>
    deliver(f, Object.assign(talk, { base: "someone/below" }), "edited");

  const handed = (f: Factory, talk: FakePull) => {
    talk.assignees = ["dev-b"];
    return handsTo(f, TALK);
  };

  it.each([human, closes, retargeted, handed])(
    "衝突したことの無い先頭が抜けても、突き合わせを待たずに後ろを直す（%o）",
    async (leaves) => {
      const { f, talk } = await withTalk();
      await back(f);
      await leaves(f, talk);
      await f.advance(2 * MIN);
      await f.settle();
      expect(asked(f, SECOND)).toEqual([1]);
    },
  );

  it("後ろなら、会話に任せたまま置き、先頭が抜けたら直す", async () => {
    const { f, talk } = await withTalk({ files: ["a", "b", "c"] });
    await back(f);
    await conflicted(f, talk);
    expect([fires(f, TALK).length, ...asked(f, SECOND)]).toEqual([0, 1]);
    expect(await f.planOf(TALK)).toMatchObject({ phase: "human-driven", wait: null });
    await closes(f, pullOf(f, SECOND)!);
    await f.advance(2 * MIN);
    await f.settle();
    expect(fires(f, TALK)).toHaveLength(1);
  });

  it("先頭が 2 本とも、新しい頭の衝突を計算中でも、互いを見直しに積み合わない", async () => {
    const { f, talk } = await withTalk();
    f.github.files.set(OTHER_TALK, paths("y"));
    answer(f, { sha: SHA(OTHER_TALK) });
    const other = await opened(f, OTHER_TALK, { assignees: ["dev-a"] });
    await f.settle();
    const reads = () => f.github.calls.filter((c) => c.path.endsWith(`/pulls/${TALK}`)).length;
    const before = reads();
    for (const pull of [talk, other]) {
      await conflicted(f, pull);
      Object.assign(pull, { sha: SHA(pull.number * 10), mergeable: null });
      Object.assign(pull, { mergeableState: "unknown" });
      answer(f, pull);
      await deliver(f, pull);
      await f.settle();
    }
    await back(f);
    for (let i = 0; i < 10; i += 1) {
      await f.advance(MIN);
      await f.settle();
    }
    // 出来事と、計算中の読み直し（上限あり）の分だけ。積み合うと千回を超える
    expect(reads() - before).toBeLessThan(30);
  });
});

it("だれも離れなければ、重なる PR の衝突をどれもすぐ直し、変更ファイルを読まない", async () => {
  const f = await begin();
  await waiting(f, FIRST, ["a"]);
  await waiting(f, SECOND, ["a", "b"]);
  for (const issue of [FIRST, SECOND]) {
    conflicts(pullOf(f, issue)!);
    await review(f, issue);
  }
  expect(asked(f, FIRST, SECOND)).toEqual([1, 1]);
  expect(f.github.calls.filter((c) => c.path.endsWith("/files"))).toEqual([]);
});
