/**
 * だれの操作かを、ログイン名だけで見分けない（Issue #70）を、受け口から指揮・キュー・/claim・/done まで、端から端まで流す。
 *
 * この PoC では、持ち主（人）・Routine のセッション・係の書き込みが同じ GitHub のアカウントで動く。ここでは、どの Webhook も
 * 送り手を同じログイン名（SHARED）にする。係の書き込みのこだまは、偽の GitHub が本当に変えたラベル（`echoes`）から作り、
 * 届けるか・いつ届けるかをテストが決める（すぐ・人の操作の後に遅れて）。
 * どの場面も、設定が無いときと、無くした設定 GITHUB_WRITE_LOGIN を同じログイン名にして置いたときの、両方で同じ結果になる。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ignoredEvents from "../../queries/ignored-events.sql?raw";
import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
import type { FakeLabelChange } from "./support/fake-github.ts";
import { clearRecords, Factory, issueLabel, MIN, pullRequest, rows } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 人も Routine も係も使う、同じアカウント（作り物の名前） */
const SHARED = "shared-account";
const SHA1 = "1".repeat(40);
const prOf = (issue: number) => 700 + (issue % 100);

const SETTINGS: { name: string; vars: Record<string, string> }[] = [
  { name: "設定なし", vars: {} },
  { name: "GITHUB_WRITE_LOGIN を同じアカウントにした", vars: { GITHUB_WRITE_LOGIN: SHARED } },
];

/** Webhook の送り手を、同じアカウントにする */
const shared = <W extends { event: string; payload: Record<string, unknown> }>(w: W): W => ({
  ...w,
  payload: { ...w.payload, sender: { login: SHARED } },
});

/** 人がラベルを付けた・外した: 偽の GitHub を変えてから、変えた後のラベルの一覧を載せた Webhook を届ける（配送の ID を返す） */
async function human(
  f: Factory,
  issue: number,
  label: string,
  action: "labeled" | "unlabeled" = "labeled",
): Promise<string> {
  if (action === "labeled") f.github.addLabel(issue, label);
  else f.github.removeLabel(issue, label);
  const others = f.github.labelsOf(issue).filter((l) => l !== label);
  const sent = await f.webhook(shared(issueLabel(issue, label, f.now, action, others)));
  expect(sent.status).toBe(200);
  return sent.delivery;
}

/** 係の書き込みで変わったラベル（まだ届けていないこだま）を取り出す */
function takeEchoes(f: Factory, issue: number): FakeLabelChange[] {
  const taken = f.github.echoes.filter((e) => e.issue === issue);
  for (const e of taken) f.github.echoes.splice(f.github.echoes.indexOf(e), 1);
  return taken;
}

/** こだまを Webhook として届ける。時刻は、GitHub でラベルが変わった時刻（本物の GitHub の issue.updated_at と同じ） */
async function deliver(f: Factory, echoes: FakeLabelChange[]): Promise<string[]> {
  const deliveries: string[] = [];
  for (const e of echoes) {
    const others = e.labels.filter((l) => l !== e.label);
    const sent = await f.webhook(shared(issueLabel(e.issue, e.label, e.at, e.action, others)));
    expect(sent.status).toBe(200);
    deliveries.push(sent.delivery);
  }
  return deliveries;
}

/** 写しをキューから GitHub に書き、そのこだまを取り出す（届けない） */
async function write(f: Factory, issue: number): Promise<FakeLabelChange[]> {
  await f.pump();
  return takeEchoes(f, issue);
}

/** 写しを書き、こだまをすぐに届ける */
async function writeAndEcho(f: Factory, issue: number): Promise<void> {
  await deliver(f, await write(f, issue));
}

const ignoredOf = async (deliveries: string[]) =>
  (
    await rows<{ ignored: string | null }>(
      `SELECT ignored FROM github_events WHERE delivery_id IN (${deliveries.map(() => "?").join(",")})
       ORDER BY received_at, delivery_id`,
      ...deliveries,
    )
  ).map((r) => r.ignored);

/** refine を付けて、整えの回 1 を取る（合言葉を返す） */
async function refining(f: Factory, issue: number): Promise<string> {
  await human(f, issue, "refine");
  const won = await f.claim(issue, 1);
  expect(won).toMatchObject({ claimed: true, job: "refine" });
  await writeAndEcho(f, issue);
  return won.token as string;
}

/** 着手の合図をそろえ、実装の回 1 を取る（合言葉を返す） */
async function implementing(f: Factory, issue: number): Promise<string> {
  await human(f, issue, "implement:auto");
  await human(f, issue, "status:ready");
  const won = await f.claim(issue, 1);
  expect(won).toMatchObject({ claimed: true, job: "implement" });
  await writeAndEcho(f, issue);
  return won.token as string;
}

/** 指揮が頼んだ起動（キューの受け手が受け取った後も、D1 の director_actions に残る） */
const firedJobs = async (issue: number) =>
  rows<{ issue: number; run: number; job: string }>(
    "SELECT issue, run, job FROM director_actions WHERE issue = ? AND type = 'fire' ORDER BY run",
    issue,
  );

describe.each(SETTINGS)("同じアカウントの操作を見分ける（$name）", ({ vars }) => {
  async function create(): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = vars;
    return f;
  }

  it("人が refine を付ける → 整える仕事が待ちに入る（関門を通って起動する）", async () => {
    const f = await create();
    const delivery = await human(f, 7001, "refine");
    expect(await f.stateOf(7001)).toMatchObject({ turn: "ai", run: 1, work: "refine" });
    expect(await firedJobs(7001)).toEqual([{ issue: 7001, run: 1, job: "refine" }]);
    expect(await ignoredOf([delivery])).toEqual([null]);
  });

  it("係が status:ready を写した直後に、こだまが届く → 受け流す。番は動かない", async () => {
    const f = await create();
    const token = await refining(f, 7002);
    await f.advance(MIN);
    expect(await f.done(7002, 1, "refined", token)).toBe(200);
    const before = await f.stateOf(7002);
    expect(before).toMatchObject({ turn: "ai", run: 2, work: "implement", claimed: false });

    // 係が status:ready と implement:auto を付け、status:in-progress を外す。こだまを、すぐに届ける
    const echoes = await write(f, 7002);
    expect(echoes.map((e) => `${e.action}:${e.label}`)).toEqual([
      "labeled:status:ready",
      "labeled:implement:auto",
      "unlabeled:status:in-progress",
    ]);
    const deliveries = await deliver(f, echoes);
    expect(await f.stateOf(7002)).toEqual(before);
    // 3 つとも、こだまとして残す（status:in-progress も、番を動かさない出来事 touch として届く。Issue #188）
    expect(await ignoredOf(deliveries)).toEqual(["echo", "echo", "echo"]);
    expect(await firedJobs(7002)).toEqual([
      { issue: 7002, run: 1, job: "refine" },
      { issue: 7002, run: 2, job: "implement" },
    ]);
    // 着手の合図の数に、係の写しを数えない
    const ready = await env.DB.prepare(readyToLaunch).first<{ ready_events: number }>();
    expect(ready?.ready_events).toBe(0);
  });

  it("係の status:ready のこだまが、人の番になった後に遅れて届いても、番は動かない", async () => {
    const f = await create();
    const token = await refining(f, 7003);
    expect(await f.done(7003, 1, "refined", token)).toBe(200);
    const late = await write(f, 7003);
    // 実装の回 2 を取り、確認事項で止まって人の番（needs:answer）
    const won = await f.claim(7003, 2);
    expect(won).toMatchObject({ claimed: true, job: "implement" });
    await writeAndEcho(f, 7003);
    await f.advance(10 * MIN);
    expect(await f.done(7003, 2, "blocked", won.token as string)).toBe(200);
    await writeAndEcho(f, 7003);
    expect(await f.stateOf(7003)).toMatchObject({ turn: "human", run: 2 });

    // 受け箱の渡し直しなどで、前の写しのこだまが遅れて届く（合図がそろった形の implement:auto を含む）
    const deliveries = await deliver(f, late);
    expect(await f.stateOf(7003)).toMatchObject({ turn: "human", run: 2 });
    expect(await ignoredOf(deliveries)).toEqual(["echo", "echo", "echo"]);
  });

  it("係が status:ready を写した後に、人がそれを外す → 人の操作として扱う（こだまが後から届いても）", async () => {
    const f = await create();
    const token = await refining(f, 7004);
    expect(await f.done(7004, 1, "refined", token)).toBe(200);
    const echoes = await write(f, 7004);
    // こだまより先に、人が status:ready を外す
    await f.advance(30_000);
    const removed = await human(f, 7004, "status:ready", "unlabeled");
    expect(await f.stateOf(7004)).toMatchObject({ turn: "human", run: 2 });
    const deliveries = await deliver(f, echoes);
    expect(await f.stateOf(7004)).toMatchObject({ turn: "human", run: 2 });
    expect(await ignoredOf([removed, ...deliveries])).toEqual([null, "echo", "echo", "echo"]);
  });

  it("係が status:ready を写し、こだまが届いた後に、人がそれを外す → 人の番に戻る", async () => {
    const f = await create();
    const token = await refining(f, 7005);
    expect(await f.done(7005, 1, "refined", token)).toBe(200);
    await writeAndEcho(f, 7005);
    expect(await f.stateOf(7005)).toMatchObject({ turn: "ai", run: 2, claimed: false });
    // 係の写しの直後（同じ秒）でも、向きの逆の操作は人の操作
    const removed = await human(f, 7005, "status:ready", "unlabeled");
    expect(await f.stateOf(7005)).toMatchObject({ turn: "human", run: 2 });
    expect(await ignoredOf([removed])).toEqual([null]);
  });

  it("係が needs:answer を写した後に、人がそれを外す → 前の仕事の待ちに戻る（遅れたこだまで人の番に戻らない）", async () => {
    const f = await create();
    const token = await implementing(f, 7006);
    await f.advance(5 * MIN);
    expect(await f.done(7006, 1, "blocked", token)).toBe(200);
    const late = await write(f, 7006);
    expect(late.map((e) => `${e.action}:${e.label}`)).toEqual([
      "labeled:needs:answer",
      "unlabeled:status:in-progress",
    ]);
    expect(await f.stateOf(7006)).toMatchObject({ turn: "human", run: 1, work: "implement" });

    await f.advance(5 * MIN);
    await human(f, 7006, "needs:answer", "unlabeled");
    expect(await f.stateOf(7006)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    await writeAndEcho(f, 7006);

    // needs:answer のこだまが、人が外した後に届く（そのまま読むと blocked で人の番に戻る）
    const deliveries = await deliver(f, late);
    expect(await f.stateOf(7006)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    expect(await ignoredOf(deliveries)).toEqual(["echo", "echo"]);
    expect((await firedJobs(7006)).map((b) => b.run)).toEqual([1, 2]);
  });

  it("人が付けた needs:answer を係が写し直した後に、人が外して付け直す → 付け直しも人の操作（こだまにしない）", async () => {
    const f = await create();
    await implementing(f, 7010);
    // 作業中に人が needs:answer を付ける → 人の番。係は needs:answer を写すが、もう付いているので GitHub は変わらない
    await human(f, 7010, "needs:answer");
    expect(await f.stateOf(7010)).toMatchObject({ turn: "human", run: 1 });
    expect((await write(f, 7010)).map((e) => `${e.action}:${e.label}`)).toEqual([
      "unlabeled:status:in-progress",
    ]);
    // 書き終えたすぐ後に、人が外して付け直す
    await human(f, 7010, "needs:answer", "unlabeled");
    expect(await f.stateOf(7010)).toMatchObject({ turn: "ai", run: 2 });
    const again = await human(f, 7010, "needs:answer");
    expect(await f.stateOf(7010)).toMatchObject({ turn: "human", run: 2 });
    expect(await ignoredOf([again])).toEqual([null]);
  });

  it("人の番のラベルの片方だけを人が外した後でも、係が後で同じラベルを写したこだまを見分ける", async () => {
    const f = await create();
    await implementing(f, 7011);
    await human(f, 7011, "needs:answer");
    await writeAndEcho(f, 7011);
    await human(f, 7011, "needs:help");
    // needs:answer が残るので、needs:help を外した出来事は番の出来事にならない（指揮に届かない）
    await human(f, 7011, "needs:help", "unlabeled");
    await human(f, 7011, "needs:answer", "unlabeled");
    expect(await f.stateOf(7011)).toMatchObject({ turn: "ai", run: 2 });
    await writeAndEcho(f, 7011);
    const won = await f.claim(7011, 2);
    await writeAndEcho(f, 7011);
    await f.advance(5 * MIN);
    // 回 2 が失敗で終わる → 係が needs:help を写す。そのこだまを、こだまとして見分ける
    expect(await f.done(7011, 2, "failed", won.token as string)).toBe(200);
    const echoes = await write(f, 7011);
    expect(echoes.map((e) => `${e.action}:${e.label}`)).toContain("labeled:needs:help");
    const deliveries = await deliver(
      f,
      echoes.filter((e) => e.label === "needs:help"),
    );
    expect(await ignoredOf(deliveries)).toEqual(["echo"]);
    expect(await f.stateOf(7011)).toMatchObject({ turn: "human", run: 2 });
  });

  it("係の needs:answer のこだまが遅れている間に、人が外して付け直す → 付け直しは人の止め（実装を起動しない）", async () => {
    const f = await create();
    const token = await implementing(f, 7012);
    await f.advance(5 * MIN);
    expect(await f.done(7012, 1, "blocked", token)).toBe(200);
    // 係が needs:answer を付ける。こだまはまだ届かない（受け箱の渡し直しに回った、など）
    const late = await write(f, 7012);
    expect(late.map((e) => `${e.action}:${e.label}`)).toContain("labeled:needs:answer");
    await f.advance(10_000);
    await human(f, 7012, "needs:answer", "unlabeled");
    expect(await f.stateOf(7012)).toMatchObject({ turn: "ai", run: 2, claimed: false });
    await f.advance(10_000);
    const again = await human(f, 7012, "needs:answer");
    expect(await ignoredOf([again])).toEqual([null]);
    expect(await f.stateOf(7012)).toMatchObject({ turn: "human", run: 2 });
    // 遅れたこだまが後から届いても、人の番のまま
    const deliveries = await deliver(f, late);
    expect(await f.stateOf(7012)).toMatchObject({ turn: "human", run: 2 });
    expect(await ignoredOf(deliveries.slice(0, 1))).toEqual(["echo"]);
  });

  it("係の status:ready のこだまが遅れている間に、人が外して付け直す → 付け直しは人の合図（待ちに戻る）", async () => {
    const f = await create();
    const token = await refining(f, 7013);
    expect(await f.done(7013, 1, "refined", token)).toBe(200);
    const late = await write(f, 7013);
    await f.advance(10_000);
    await human(f, 7013, "status:ready", "unlabeled");
    expect(await f.stateOf(7013)).toMatchObject({ turn: "human", run: 2 });
    await f.advance(10_000);
    const again = await human(f, 7013, "status:ready");
    expect(await ignoredOf([again])).toEqual([null]);
    expect(await f.stateOf(7013)).toMatchObject({ turn: "ai", run: 3, work: "implement" });
    // 遅れたこだまは、こだまとして受け流す（番は動かない）
    const deliveries = await deliver(f, late);
    expect(await f.stateOf(7013)).toMatchObject({ turn: "ai", run: 3, work: "implement" });
    expect(await ignoredOf(deliveries)).toEqual(["echo", "echo", "echo"]);
  });

  it("人が PR を閉じる → 人の番（needs:help）。人が外した後に needs:help のこだまが届いても、待ちに戻ったまま", async () => {
    const f = await create();
    f.github.pulls.push({
      number: prOf(7007),
      ref: "claude/issue-7007",
      sha: SHA1,
      state: "open",
      draft: true,
      mergedAt: null,
    });
    const token = await implementing(f, 7007);
    await f.webhook(shared(pullRequest(7007, prOf(7007), f.now + 1000, "opened")));
    expect(await f.done(7007, 1, "pr-created", token)).toBe(200);
    expect(await f.stateOf(7007)).toMatchObject({ turn: "outside", run: 1 });

    // 人が PR を閉じる（送り手は Routine・係と同じアカウント）
    await f.advance(5 * MIN);
    f.github.pulls[0].state = "closed";
    const closed = await f.webhook(shared(pullRequest(7007, prOf(7007), f.now, "closed")));
    expect(closed.status).toBe(200);
    expect(await f.stateOf(7007)).toMatchObject({ turn: "human", work: "implement" });
    const late = await write(f, 7007);
    expect(late.map((e) => `${e.action}:${e.label}`)).toContain("labeled:needs:help");

    await f.advance(5 * MIN);
    await human(f, 7007, "needs:help", "unlabeled");
    expect(await f.stateOf(7007)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    await writeAndEcho(f, 7007);
    // needs:help のこだまが遅れて届く（そのまま読むと hold で、まだ取られていない回を人の番に戻す）
    await deliver(f, late);
    expect(await f.stateOf(7007)).toMatchObject({ turn: "ai", run: 2, work: "implement" });
    expect(await ignoredOf([closed.delivery])).toEqual([null]);
  });

  it("人が、係の写しと同じラベルを、係より先に手で付ける → 2 重に数えない", async () => {
    const f = await create();
    const token = await implementing(f, 7008);
    expect(await f.done(7008, 1, "blocked", token)).toBe(200);
    await writeAndEcho(f, 7008);
    // 人が needs:answer を外す。係は status:ready を写すと決めるが、まだ GitHub に書いていない
    await f.advance(5 * MIN);
    await human(f, 7008, "needs:answer", "unlabeled");
    expect(await f.stateOf(7008)).toMatchObject({ turn: "ai", run: 2 });
    // 係より先に、人が同じ status:ready を手で付ける
    const byHand = await human(f, 7008, "status:ready");
    // 係の写しは、もう付いているので GitHub を変えない（こだまは無い）
    expect(await write(f, 7008)).toEqual([]);
    expect(await f.stateOf(7008)).toMatchObject({ turn: "ai", run: 2, claimed: false });
    expect((await firedJobs(7008)).map((b) => b.run)).toEqual([1, 2]);
    expect(await ignoredOf([byHand])).toEqual([null]);
    // 着手の合図の数は、人が付けた 2 つ（最初の合図と、手で付けた分）だけ
    const ready = await env.DB.prepare(readyToLaunch).first<{ ready_events: number }>();
    expect(ready?.ready_events).toBe(2);
    expect(
      await rows(
        "SELECT reason, COUNT(*) AS n FROM turn_transitions WHERE issue = 7008 AND to_turn = 'waiting' GROUP BY reason",
      ),
    ).toEqual([
      { reason: "ready", n: 1 },
      { reason: "resume", n: 1 },
    ]);
  });
});

describe("捨てた出来事を、理由ごとに数える（queries/ignored-events.sql）", () => {
  it("こだま（echo）と、権限の無いレビュー（no-permission）を、理由ごとに数える", async () => {
    const f = await Factory.create("live");
    const token = await refining(f, 7009);
    expect(await f.done(7009, 1, "refined", token)).toBe(200);
    await writeAndEcho(f, 7009);
    const review = {
      event: "pull_request_review",
      payload: {
        action: "submitted",
        review: {
          state: "changes_requested",
          commit_id: SHA1,
          submitted_at: new Date(f.now).toISOString(),
          author_association: "NONE",
          user: { login: "stranger" },
        },
        pull_request: {
          number: prOf(7009),
          head: { ref: "claude/issue-7009", sha: SHA1, repo: { full_name: "owner/repo" } },
          base: { repo: { full_name: "owner/repo" } },
        },
        sender: { login: "stranger" },
      },
    };
    expect((await f.webhook(review)).status).toBe(200);
    const result = await env.DB.prepare(ignoredEvents).all<Record<string, unknown>>();
    expect(result.results.map((r) => ({ reason: r.reason, events: r.events }))).toEqual([
      { reason: "echo", events: 5 },
      { reason: "no-permission", events: 1 },
    ]);
  });
});
