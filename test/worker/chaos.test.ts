/**
 * 壊す試験（計画の P4）。わざと落とす・重ねる・遅らせる場面を、受け口から指揮・キュー・/claim・/done・
 * 毎時の Cron（渡し直しと突き合わせ）まで、端から端まで流す。外は偽の /fire と偽の GitHub だけ。
 * 時刻は偽の時計で進め、アラームは掛かった時刻の順に鳴らす（test/worker/support/factory.ts）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import doubleLaunch from "../../queries/double-launch.sql?raw";
import emptyLaunchRatio from "../../queries/empty-launch-ratio.sql?raw";
import inboxBacklog from "../../queries/inbox-backlog.sql?raw";
import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
import wranglerConfig from "../../wrangler.jsonc?raw";
import { AI_DEADLINE_MS, START_DEADLINE_MS, WIP_LIMIT } from "../../src/core/rules.ts";
import { RETRY_MS } from "../../src/director.ts";
import {
  clearRecords,
  count,
  Factory,
  HOUR,
  issueLabel,
  MIN,
  pullRequest,
  rows,
  T0,
} from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const transitions = (issue: number) =>
  rows<{ from_turn: string; to_turn: string; reason: string; run: number }>(
    "SELECT from_turn, to_turn, reason, run FROM turn_transitions WHERE issue = ? ORDER BY rowid",
    issue,
  );
const fireActions = (issue: number) =>
  count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = ? AND type = 'fire'", issue);
const attempts = (issue: number) =>
  rows<{ run: number; result: string }>(
    "SELECT run, result FROM routine_fire_attempts WHERE issue = ? ORDER BY called_at, rowid",
    issue,
  );
const query = async <T = Record<string, unknown>>(sql: string) => (await rows<T>(sql))[0];
const occupied = async (f: Factory) =>
  (await f.stub.snapshot()).filter((s) => s.turn === "ai" || s.turn === "outside").length;

describe("1. 同じ Webhook を 3 回", () => {
  it("同じ配送の ID が 3 回（同時に）届いても、番の移りは 1 回、起動の依頼は 1 つ", async () => {
    const f = await Factory.create("live");
    const ready = issueLabel(101, "status:ready", T0);

    const results = await Promise.all([1, 2, 3].map(() => f.webhook(ready, "same-delivery")));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(
      results.filter((r) => r.body.stored === true),
      "入れたのは 1 回",
    ).toHaveLength(1);
    expect(results.filter((r) => r.body.duplicate === true)).toHaveLength(2);

    expect(await count("SELECT COUNT(*) AS n FROM github_events")).toBe(1);
    expect(await transitions(101), "人 → 待ち → AI を 1 回だけ").toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready", run: 0 },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1 },
    ]);
    expect(
      f.fireQueue.map((m) => m.body),
      "起動の依頼は 1 つ",
    ).toEqual([{ issue: 101, run: 1, job: "implement" }]);
    expect(await fireActions(101)).toBe(1);

    await f.pump();
    expect(f.fire.calls).toHaveLength(1);
    // 少し後にもう一度（GitHub の画面からの送り直し）
    await f.advance(10 * MIN);
    expect((await f.webhook(ready, "same-delivery")).body).toEqual({
      stored: false,
      duplicate: true,
    });
    expect(await transitions(101)).toHaveLength(2);
    expect(f.fireQueue).toHaveLength(0);

    // 合図（T0）から、関門で起動を頼むまで 0 分・回を取るまで 12 分（集計の問い合わせで読む）
    await f.advance(2 * MIN);
    expect((await f.claim(101, 1)).claimed).toBe(true);
    expect(await query(readyToLaunch)).toEqual({
      ready_events: 1,
      launched: 1,
      not_yet_launched: 0,
      median_ms: 12 * MIN,
      max_ms: 12 * MIN,
      requested: 1,
      request_median_ms: 0,
    });
  });
});

describe("2. /fire を 2 回呼んでしまう", () => {
  it("キューが同じ依頼を 2 回届けても、/fire を呼ぶのは 1 回", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(201, "status:ready", T0));
    f.duplicateFire();
    f.duplicateFire();
    expect(f.fireQueue).toHaveLength(3);

    await f.pump();
    expect(f.fire.calls, "同じ batch の 3 通").toHaveLength(1);
    expect(f.fire.fired).toBe(1);
  });

  it("/fire の後、結果を渡す前に受け手が落ちると 2 つ起動するが、/claim で取れるのは 1 つだけ。集計の二重の着手は 0 件", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(202, "status:ready", T0));
    f.crashAfterFire = 1;

    await f.pump();
    expect(f.fire.fired, "1 つめのセッションは起動した").toBe(1);
    expect(f.fireQueue, "結果が届かないので、キューが受け直す").toHaveLength(1);
    // 受け直しが来ても、起動の手の印（2 分）が残る間は呼ばない
    await f.advance(MIN);
    await f.pump();
    expect(f.fire.calls).toHaveLength(1);
    await f.advance(MIN);
    await f.pump();
    expect(f.fire.fired, "印が切れた後の受け直しで、2 つめのセッションが起動した").toBe(2);
    expect(await attempts(202), "1 回めは結果の分からない試みとして残る").toEqual([
      { run: 1, result: null },
      { run: 1, result: "fired" },
    ]);

    // 2 つのセッションが同時に /claim する
    const claims = await Promise.all([f.claim(202, 1), f.claim(202, 1)]);
    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
    expect(claims.filter((c) => !c.claimed)).toHaveLength(1);
    expect(await f.stateOf(202)).toMatchObject({ turn: "ai", run: 1, claimed: true });

    expect(await query(doubleLaunch)).toEqual({
      double_runs: 0,
      extra_claims: 0,
      issues: 0,
      turned_away: 1,
      double_fired: 1,
      double_requests: 0,
    });
  });

  it("1 つめのセッションが受け直しより先に /claim したら、2 つめは起動しない", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(203, "status:ready", T0));
    f.crashAfterFire = 1;
    await f.pump();
    expect((await f.claim(203, 1)).claimed).toBe(true);

    await f.advance(5 * MIN);
    await f.pump();
    expect(f.fire.calls, "その回はもう取られているので呼ばない").toHaveLength(1);
    expect(f.fireQueue).toHaveLength(0);
    expect(await query(doubleLaunch)).toMatchObject({ double_runs: 0, turned_away: 0 });
  });
});

describe("3. 起動したのに着手しない（/claim が来ない）", () => {
  it("15 分で期限切れ、回を上げて出し直し。2 回続くと人の番。前の回の遅い /claim・/done は断る", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(301, "status:ready", T0));
    await f.pump();
    expect(f.fire.fired).toBe(1);

    await f.advanceTo(T0 + START_DEADLINE_MS - 1);
    expect(await f.stateOf(301)).toMatchObject({ turn: "ai", run: 1, expired: 0 });
    await f.advanceTo(T0 + START_DEADLINE_MS);
    expect(await f.stateOf(301), "出し直し").toMatchObject({
      turn: "ai",
      run: 2,
      expired: 1,
      claimed: false,
      deadline: T0 + 2 * START_DEADLINE_MS,
    });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 301, run: 2, job: "implement" }]);
    await f.pump();
    expect(f.fire.fired).toBe(2);

    // 回 1 のセッションが遅れて /claim する
    expect(await f.claim(301, 1), "前の回は取れない").toEqual({ claimed: false, action: "exit" });
    // 回 1 のセッションは合言葉を持たないので、/done は通らない
    expect(await f.done(301, 1, "pr-created", "guessed-token")).toBe(401);

    await f.advanceTo(T0 + 2 * START_DEADLINE_MS);
    expect(await f.stateOf(301), "2 回続いたので人の番").toMatchObject({
      turn: "human",
      run: 2,
      expired: 2,
      deadline: null,
    });
    expect(f.fireQueue, "もう出し直さない").toHaveLength(0);
    await f.pump();
    expect(f.github.labelsOf(301), "status:needs-human を写した").toEqual(["needs:help"]);
    for (const run of [1, 2]) {
      expect((await f.claim(301, run)).claimed, `回 ${run} の遅い /claim`).toBe(false);
    }

    expect(await transitions(301)).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready", run: 0 },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1 },
      { from_turn: "ai", to_turn: "ai", reason: "expire", run: 2 },
      { from_turn: "ai", to_turn: "human", reason: "expire", run: 2 },
    ]);
    expect(await query(emptyLaunchRatio), "2 回起動して、どちらも空振り").toEqual({
      fires: 2,
      empty_fires: 2,
      unknown_fires: 0,
      open_fires: 0,
      empty_ratio: 1,
    });
  });

  it("出し直した回のセッションが取れば、前の回のセッションが遅れて /claim しても断る", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(302, "status:ready", T0));
    await f.pump();
    await f.advanceTo(T0 + START_DEADLINE_MS);
    await f.pump();

    const won = await f.claim(302, 2);
    expect(won.claimed).toBe(true);
    expect((await f.claim(302, 1)).claimed, "前の回は遅れても取れない").toBe(false);
    expect(await f.done(302, 1, "pr-created", won.token!), "回 2 の合言葉は回 1 に効かない").toBe(
      401,
    );
    expect(await f.stateOf(302)).toMatchObject({ turn: "ai", run: 2, claimed: true });
    expect(await f.done(302, 2, "pr-created", won.token!)).toBe(200);
    expect((await f.stateOf(302))?.turn).toBe("outside");
    expect(await query(emptyLaunchRatio)).toEqual({
      fires: 2,
      empty_fires: 1,
      unknown_fires: 0,
      open_fires: 0,
      empty_ratio: 0.5,
    });
  });
});

describe("4. 着手した後に黙る（heartbeat も /done も来ない）", () => {
  it("heartbeat が来ている間は延び、黙ってから AI の番の期限で切れる。前の回の遅い heartbeat・/done は断る", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(401, "status:ready", T0));
    await f.pump();
    await f.advance(MIN);
    const claimed = await f.claim(401, 1);
    expect(claimed.claimed).toBe(true);
    const claimedAt = f.now;
    expect((await f.stateOf(401))?.deadline).toBe(claimedAt + AI_DEADLINE_MS);

    // 期限の半分ごとに heartbeat。最初の期限（着手から AI_DEADLINE_MS）を過ぎても切れない
    const step = AI_DEADLINE_MS / 2;
    for (const n of [1, 2, 3, 4]) {
      await f.advanceTo(claimedAt + n * step);
      expect(await f.heartbeat(401, 1, "session-a")).toBe(200);
    }
    const lastBeat = claimedAt + 4 * step;
    expect(await f.stateOf(401)).toMatchObject({
      turn: "ai",
      run: 1,
      claimed: true,
      deadline: lastBeat + AI_DEADLINE_MS,
    });
    await f.advanceTo(claimedAt + AI_DEADLINE_MS + MIN);
    expect(await f.stateOf(401), "最初の期限を過ぎても、延びているので切れない").toMatchObject({
      run: 1,
      expired: 0,
    });

    // 黙る: 最後の heartbeat から AI_DEADLINE_MS で切れ、回を上げて出し直す
    await f.advanceTo(lastBeat + AI_DEADLINE_MS - 1);
    expect((await f.stateOf(401))?.run).toBe(1);
    await f.advanceTo(lastBeat + AI_DEADLINE_MS);
    const reissued = { turn: "ai", run: 2, expired: 0, stalled: 1, claimed: false };
    expect(await f.stateOf(401)).toMatchObject(reissued);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 401, run: 2, job: "implement" }]);

    // 回 1 のセッションが遅れて知らせる・終える
    const deadline = (await f.stateOf(401))?.deadline;
    expect(await f.heartbeat(401, 1, "session-a")).toBe(200);
    expect((await f.stateOf(401))?.deadline, "前の回の heartbeat では延びない").toBe(deadline);
    expect(await f.done(401, 1, "pr-created", claimed.token!), "回が古いので 409").toBe(409);
    expect(await f.stateOf(401)).toMatchObject(reissued);
    expect(await rows("SELECT run, outcome, result FROM routine_dones WHERE issue = 401")).toEqual([
      { run: 1, outcome: "pr-created", result: "stale" },
    ]);
  });
});

describe("5. Webhook を落とす", () => {
  it("status:ready の Webhook が届かなくても、毎時の突き合わせが拾い、1 時間以内に番が合う", async () => {
    const f = await Factory.create("live");
    // 人が 09:05 に status:ready を付けたが、Webhook は届かない
    f.github.addLabel(501, "status:ready");
    f.github.addLabel(501, "implement:auto");
    expect(await f.stateOf(501)).toBeUndefined();

    // 毎時の Cron（wrangler.jsonc）は毎時 0 分に動く。ラベルの後の最初の Cron で直れば、1 時間以内に番が合う
    const crons = /"crons":\s*(\[[^\]]*\])/.exec(wranglerConfig)?.[1];
    expect(JSON.parse(crons ?? "null"), "Cron は毎時 0 分").toEqual(["0 * * * *"]);
    const nextHour = Math.ceil(T0 / HOUR) * HOUR;
    await f.advanceTo(nextHour);
    const result = await f.cron();
    expect(result.status).toBe("ok");
    expect(result.findings.map((x) => [x.issue, x.kind, x.reason])).toEqual([
      [501, "fix", "ready"],
    ]);
    expect(await f.stateOf(501)).toMatchObject({ turn: "ai", run: 1 });
    await f.pump();
    expect(f.fire.fired).toBe(1);
    expect((await f.claim(501, 1)).claimed).toBe(true);
    await f.pump();
    expect(await query(inboxBacklog)).toMatchObject({ pending: 0, skipped: 0 });

    // 落ちた Webhook が後から届いても（GitHub の送り直し）、古いので番は動かず、2 回起動しない
    await f.advance(10 * MIN);
    await f.webhook(issueLabel(501, "status:ready", T0));
    expect(await transitions(501)).toHaveLength(2);
    expect(await count("SELECT COUNT(*) AS n FROM director_stale_events WHERE issue = 501")).toBe(
      1,
    );
    await f.pump();
    expect(f.fire.calls).toHaveLength(1);
    // 次の時間帯の突き合わせでも、食い違いは無い
    await f.advanceTo(nextHour + HOUR);
    expect((await f.cron()).findings).toEqual([]);
  });

  it("マージの Webhook が届かなくても、突き合わせが終わりにして枠が空き、待っていた Issue が通る", async () => {
    const f = await Factory.create("live");
    for (const issue of [511, 512, 513, 514]) {
      f.github.addLabel(issue, "status:ready");
      f.github.addLabel(issue, "implement:auto");
      await f.webhook(issueLabel(issue, "status:ready", T0));
    }
    expect(await occupied(f)).toBe(WIP_LIMIT);
    expect((await f.stateOf(514))?.turn).toBe("waiting");
    await f.pump();

    // 3 つとも着手する。511 は PR を開き、マージされる。マージの Webhook だけが届かない
    await f.advance(MIN);
    const won = await f.claim(511, 1);
    for (const issue of [512, 513]) expect((await f.claim(issue, 1)).claimed).toBe(true);
    await f.pump();
    // 着手した 3 つは、作業中に生存を知らせる（AI の番の期限より長く待っても、期限切れにしない）
    await f.advanceWorking(f.now + 10 * MIN, [
      [511, 1],
      [512, 1],
      [513, 1],
    ]);
    await f.webhook(pullRequest(511, 91, f.now, "opened"));
    expect(await f.done(511, 1, "pr-created", won.token!)).toBe(200);
    expect((await f.stateOf(511))?.turn).toBe("outside");
    await f.advanceWorking(f.now + 10 * MIN, [
      [512, 1],
      [513, 1],
    ]);
    f.github.pulls.push({
      number: 91,
      ref: "claude/issue-511",
      sha: "sha-91",
      state: "closed",
      draft: false,
      mergedAt: new Date(f.now).toISOString(),
    });
    f.github.close(511);
    expect((await f.stateOf(514))?.turn, "まだ枠が空かない").toBe("waiting");

    await f.advanceWorking(Math.ceil(f.now / HOUR) * HOUR, [
      [512, 1],
      [513, 1],
    ]);
    const result = await f.cron();
    expect(result.findings.filter((x) => x.kind === "fix").map((x) => [x.issue, x.reason])).toEqual(
      [[511, "merged"]],
    );
    expect((await f.stateOf(511))?.turn).toBe("done");
    expect((await f.stateOf(514))?.turn, "空いた枠に、待っていた Issue が通る").toBe("ai");
    expect(await occupied(f)).toBe(WIP_LIMIT);
    await f.pump();
    const fired = f.fire.calls.map((c) => JSON.parse((c.body as { text: string }).text));
    expect(
      fired.filter((c) => c.issue === 514),
      "通った Issue を 1 回起動",
    ).toEqual([{ issue: 514, run: 1, claim_url: "https://worker.example/claim" }]);
  });
});

describe("6. 順が入れ替わる", () => {
  it("unready が先、古い ready が後から届いても、起動しない", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(601, "status:ready", T0 + MIN, "unlabeled"));
    await f.webhook(issueLabel(601, "status:ready", T0));

    expect((await f.stateOf(601))?.turn ?? "human").toBe("human");
    expect(await transitions(601)).toEqual([]);
    expect(f.fireQueue).toHaveLength(0);
    expect(await fireActions(601)).toBe(0);
    expect(
      await rows(
        "SELECT event_type, event_at, last_at FROM director_stale_events WHERE issue = 601",
      ),
    ).toEqual([{ event_type: "ready", event_at: T0, last_at: T0 + MIN }]);
  });

  it("ready が指揮へ渡せず、unready が先に渡り、毎時の渡し直しで ready が後から渡っても、起動しない", async () => {
    const f = await Factory.create("live");
    f.directorDown = true;
    expect((await f.webhook(issueLabel(602, "status:ready", T0))).status).toBe(500);
    f.directorDown = false;
    await f.advance(MIN);
    await f.webhook(issueLabel(602, "status:ready", T0 + MIN, "unlabeled"));

    await f.advanceTo(Math.ceil(f.now / HOUR) * HOUR);
    const result = await f.cron();
    expect(result.findings, "GitHub にも status:ready は無い").toEqual([]);
    expect(await query(inboxBacklog)).toMatchObject({ pending: 0 });
    expect(await transitions(602)).toEqual([]);
    expect(f.fireQueue).toHaveLength(0);
    expect(await count("SELECT COUNT(*) AS n FROM director_stale_events WHERE issue = 602")).toBe(
      1,
    );
  });
});

describe("7. 関門", () => {
  it("4 つを同時に ready にしても動くのは 3 つまで。1 つ終わると、待ち始めた順に次が通る", async () => {
    const f = await Factory.create("live");
    await Promise.all(
      [701, 702, 703, 704].map((issue) => f.webhook(issueLabel(issue, "status:ready", T0))),
    );
    const states = await f.stub.snapshot();
    expect(await occupied(f)).toBe(3);
    const waiting = states.filter((s) => s.turn === "waiting").map((s) => s.issue);
    expect(waiting).toHaveLength(1);
    const running = states.filter((s) => s.turn === "ai").map((s) => s.issue);
    expect(f.fireQueue).toHaveLength(3);
    await f.pump();

    // 後から待ち始めた Issue（番号は小さい）
    await f.advance(MIN);
    await f.webhook(issueLabel(700, "status:ready", f.now));
    expect((await f.stateOf(700))?.turn).toBe("waiting");

    // 1 つが終わる（マージ）→ 先に待った方が通る
    await f.advance(MIN);
    await f.webhook(pullRequest(running[0], 80, f.now, "merged"));
    expect((await f.stateOf(running[0]))?.turn).toBe("done");
    expect((await f.stateOf(waiting[0]))?.turn, "先に待ち始めた方").toBe("ai");
    expect((await f.stateOf(700))?.turn, "番号が小さくても、後から待った方は待つ").toBe("waiting");
    expect(await occupied(f)).toBe(3);
    await f.pump();

    // もう 1 つ終わる（/done の失敗で人の番）→ 次が通る
    await f.advance(MIN);
    const won = await f.claim(running[1], 1);
    expect(await f.done(running[1], 1, "failed", won.token!)).toBe(200);
    expect((await f.stateOf(700))?.turn).toBe("ai");
    expect(await occupied(f)).toBe(3);

    await f.pump();
    expect(f.fire.fired, "通った 5 つに 1 回ずつ").toBe(5);
  });
});

describe("8. 起動の上限（429）", () => {
  it("Retry-After の時間だけ遅らせ、番は AI のまま。待つ間は期限が切れず、起動できた時刻から 15 分で数える", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited-once";
    f.fire.retryAfterSeconds = 30 * 60;
    await f.webhook(issueLabel(801, "status:ready", T0));

    await f.pump();
    expect(f.fire.calls).toHaveLength(1);
    expect(
      f.fireQueue.map((m) => m.notBefore),
      "30 分遅らせて受け直す",
    ).toEqual([T0 + 30 * MIN]);
    expect(await f.stateOf(801)).toMatchObject({
      turn: "ai",
      run: 1,
      deadline: T0 + 30 * MIN + START_DEADLINE_MS,
    });

    // 元の期限（15 分）を過ぎても、待っている間は出し直さない
    await f.advanceTo(T0 + START_DEADLINE_MS + MIN);
    expect(await f.stateOf(801)).toMatchObject({ turn: "ai", run: 1, expired: 0 });
    await f.pump();
    expect(f.fire.calls, "待つ間は呼ばない").toHaveLength(1);

    await f.advanceTo(T0 + 30 * MIN);
    await f.pump();
    expect(f.fire.fired, "待ち時間の後に起動").toBe(1);
    expect(await attempts(801)).toEqual([
      { run: 1, result: "rate-limited" },
      { run: 1, result: "fired" },
    ]);

    // 起動した後に着手しなければ、起動できた時刻から 15 分で出し直す
    await f.advanceTo(T0 + 30 * MIN + START_DEADLINE_MS);
    expect(await f.stateOf(801)).toMatchObject({ turn: "ai", run: 2, expired: 1 });
  });
});

describe("9. 影", () => {
  it("1〜3 を影で流しても、偽の /fire と偽の GitHub は 1 回も呼ばれない", async () => {
    const f = await Factory.create("shadow");
    // 1. 同じ Webhook を 3 回
    const ready = issueLabel(901, "status:ready", T0);
    for (let i = 0; i < 3; i++) await f.webhook(ready, "shadow-delivery");
    expect(await transitions(901)).toHaveLength(2);
    expect(
      await rows("SELECT run, shadow FROM director_actions WHERE issue = 901 AND type = 'fire'"),
      "起動は頼むはずだった記録だけ",
    ).toEqual([{ run: 1, shadow: 1 }]);
    expect(f.fireQueue, "キューに送らない").toHaveLength(0);

    // 2. キューに同じ依頼が 2 回残っていた（live の間に積まれたものとする）
    f.fireQueue.push(
      { id: "left-1", body: { issue: 901, run: 1, job: "implement" }, notBefore: T0, attempts: 1 },
      { id: "left-2", body: { issue: 901, run: 1, job: "implement" }, notBefore: T0, attempts: 1 },
    );
    await f.pump();
    expect(await attempts(901)).toEqual([
      { run: 1, result: "dropped-shadow" },
      { run: 1, result: "dropped-shadow" },
    ]);

    // 3. 着手しない → 出し直し → 人の番（どれも外へは出ない）
    await f.advanceTo(T0 + 2 * START_DEADLINE_MS);
    expect(await f.stateOf(901)).toMatchObject({ turn: "human", run: 2, expired: 2 });
    expect(await f.claim(901, 1)).toEqual({ claimed: false, action: "exit" });
    await f.pump();

    expect(f.fire.calls).toHaveLength(0);
    expect(f.github.calls).toHaveLength(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 901 AND shadow = 0"),
    ).toBe(0);
  });

  it("live から影へ戻した後に、キューに残った依頼と写しは外へ出ない", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(902, "status:ready", T0));
    await f.webhook(issueLabel(903, "status:ready", T0));
    await f.pump();
    expect(f.fire.calls).toHaveLength(2);
    // 902 は着手したので、ラベルの写しが積まれる。903 は期限切れで出し直しの依頼が積まれる
    expect((await f.claim(902, 1)).claimed).toBe(true);
    await f.advanceTo(T0 + START_DEADLINE_MS);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 903, run: 2, job: "implement" }]);
    expect(f.syncQueue).toHaveLength(1);

    f.mode = "shadow";
    await f.pump();
    expect(f.fire.calls, "/fire は増えない").toHaveLength(2);
    expect(f.github.calls, "GitHub に書かない").toHaveLength(0);
    expect(await attempts(903)).toEqual([
      { run: 1, result: "fired" },
      { run: 2, result: "dropped-shadow" },
    ]);
  });

  it("live の間に送れずに指揮に残った「すること」は、影へ戻した後に送らない", async () => {
    const f = await Factory.create("live");
    f.queueDown = true;
    await f.webhook(issueLabel(904, "status:ready", T0));
    expect(f.fireQueue).toHaveLength(0);
    expect(await fireActions(904), "D1 にもまだ書いていない").toBe(0);

    f.mode = "shadow";
    f.queueDown = false;
    await f.advance(RETRY_MS);
    expect(f.fireQueue, "送らない").toHaveLength(0);
    expect(
      await rows("SELECT run, shadow FROM director_actions WHERE issue = 904 AND type = 'fire'"),
      "送らなかった記録として残す",
    ).toEqual([{ run: 1, shadow: 1 }]);
  });
});

describe("10. 指揮が落ちて戻る", () => {
  it("D1 に書けない: 状態は進み、記録は次のアラームで書く。送った依頼は送り直さず、重なっても 1 回だけ起動", async () => {
    const f = await Factory.create("live");
    f.directorDbDown = true;
    await f.webhook(issueLabel(1001, "status:ready", T0));
    expect(await f.stateOf(1001)).toMatchObject({ turn: "ai", run: 1 });
    expect(await transitions(1001), "まだ D1 に無い").toEqual([]);
    expect(f.fireQueue, "D1 より先に送った").toHaveLength(1);
    expect(await f.alarmAt()).toBe(T0 + RETRY_MS);

    // 次のアラームでも書けない → また 1 分後
    await f.advance(RETRY_MS);
    expect(await f.alarmAt()).toBe(T0 + 2 * RETRY_MS);
    f.directorDbDown = false;
    await f.advance(RETRY_MS);
    expect(await transitions(1001)).toHaveLength(2);
    expect(await fireActions(1001), "D1 には 1 行").toBe(1);
    expect(f.fireQueue.length, "送る口に渡せた依頼は、D1 に書けなくても送り直さない（#79）").toBe(
      1,
    );
    // キューが同じ依頼を 2 回届けても、/fire は 1 回
    f.duplicateFire();

    await f.pump();
    expect(f.fire.calls, "/fire は 1 回").toHaveLength(1);
    expect(await query(doubleLaunch)).toMatchObject({ double_requests: 0, double_fired: 0 });
    expect(await f.stateOf(1001)).toMatchObject({ turn: "ai", run: 1, expired: 0 });
  });

  it("キューに送れない: 状態は進み、送れるようになったアラームで 1 回だけ送る", async () => {
    const f = await Factory.create("live");
    f.queueDown = true;
    await f.webhook(issueLabel(1002, "status:ready", T0));
    expect(await f.stateOf(1002)).toMatchObject({ turn: "ai", run: 1 });
    expect(f.fireQueue).toHaveLength(0);

    f.queueDown = false;
    await f.advance(RETRY_MS);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 1002, run: 1, job: "implement" }]);
    expect(await transitions(1002)).toHaveLength(2);
    await f.pump();
    expect(f.fire.fired).toBe(1);
  });

  it("アラームの処理の途中で送れない: 期限切れは 1 回だけ進め、次のアラームで追いつく（回は 2 つ飛ばない）", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1003, "status:ready", T0));
    await f.pump();
    f.queueDown = true;

    await f.advanceTo(T0 + START_DEADLINE_MS);
    expect(await f.stateOf(1003)).toMatchObject({ turn: "ai", run: 2, expired: 1 });
    expect(f.fireQueue).toHaveLength(0);
    expect(await f.alarmAt(), "失敗したので 1 分後にやり直す").toBe(
      T0 + START_DEADLINE_MS + RETRY_MS,
    );

    f.queueDown = false;
    await f.advance(RETRY_MS);
    expect(await f.stateOf(1003), "やり直しで回は上がらない").toMatchObject({
      run: 2,
      expired: 1,
    });
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 1003, run: 2, job: "implement" }]);
    await f.pump();
    expect(f.fire.fired).toBe(2);
    expect(await transitions(1003)).toHaveLength(3);
  });

  it("指揮に届かない: 受け口は 500 で受け箱に残し、毎時の渡し直しで追いつく。送り直しで 2 回は移らない", async () => {
    const f = await Factory.create("live");
    f.directorDown = true;
    const ready = issueLabel(1004, "status:ready", T0);
    expect((await f.webhook(ready, "down-delivery")).status).toBe(500);
    expect(await query(inboxBacklog)).toMatchObject({ pending: 1, oldest_issue: 1004 });

    f.directorDown = false;
    f.github.addLabel(1004, "status:ready");
    f.github.addLabel(1004, "implement:auto");
    await f.advanceTo(Math.ceil(T0 / HOUR) * HOUR);
    const result = await f.cron();
    expect(result.findings, "渡し直しで先に合ったので、突き合わせは直さない").toEqual([]);
    expect(await query(inboxBacklog)).toMatchObject({ pending: 0, skipped: 0 });
    expect(await f.stateOf(1004)).toMatchObject({ turn: "ai", run: 1 });

    expect((await f.webhook(ready, "down-delivery")).body).toEqual({
      stored: false,
      duplicate: true,
    });
    expect(await transitions(1004)).toHaveLength(2);
    await f.pump();
    expect(f.fire.fired).toBe(1);
  });

  it("指揮が作り直されても（中の物が消えても）、番と期限は残り、次のアラームで期限切れを拾う", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1005, "status:ready", T0));
    await f.pump();
    const before = await f.stateOf(1005);

    // 指揮を落とす（次の呼び出しで作り直される）
    await f.restart();
    expect(await f.stateOf(1005)).toEqual(before);
    expect(await f.alarmAt()).toBe(T0 + START_DEADLINE_MS);

    await f.advanceTo(T0 + START_DEADLINE_MS);
    expect(await f.stateOf(1005)).toMatchObject({ run: 2, expired: 1 });
    await f.pump();
    expect(f.fire.fired).toBe(2);
  });
});

describe("live の前に直したこと（Issue #13）", () => {
  it("1. ラベルの写しが GitHub の 5xx で遅れても、後の番の写しを古い写しで上書きしない", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(1301, "status:ready");
    f.github.addLabel(1301, "implement:auto");
    await f.webhook(issueLabel(1301, "status:ready", T0));
    await f.pump();
    await f.advance(MIN);
    const won = await f.claim(1301, 1);
    expect(won.claimed).toBe(true);
    // 着手の写し（status:in-progress）は、GitHub の 502 で遅らせて受け直す
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    expect(f.syncQueue, "着手の写しは受け直し待ち").toHaveLength(1);

    // その間に失敗で終わり、人の番の写し（status:needs-human）が先に GitHub に書かれる
    expect(await f.done(1301, 1, "failed", won.token!)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(1301)).toEqual(["implement:auto", "needs:help"]);

    // 遅れた着手の写しが後から届いても、古いので書かない
    await f.advance(10 * MIN);
    await f.pump();
    expect(f.syncQueue).toHaveLength(0);
    expect(f.github.labelsOf(1301), "番（人）と合うラベルのまま").toEqual([
      "implement:auto",
      "needs:help",
    ]);
  });

  it("2. /fire の後、結果を渡す前に受け手が落ちた起動も、結果の分からない試みとして残す", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1302, "status:ready", T0));
    f.crashAfterFire = 1;
    await f.pump();
    await f.advance(2 * MIN);
    await f.pump();
    expect(f.fire.fired, "2 つのセッションが起動した").toBe(2);
    expect(await attempts(1302), "1 回めは結果が分からない").toEqual([
      { run: 1, result: null },
      { run: 1, result: "fired" },
    ]);
    const claims = await Promise.all([f.claim(1302, 1), f.claim(1302, 1)]);
    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
    expect(
      await query(emptyLaunchRatio),
      "結果の分からない試みも起動に数え、空振りは 1 つ",
    ).toMatchObject({
      fires: 2,
      empty_fires: 1,
      unknown_fires: 1,
    });
  });

  it("3. 429 の待ちの後、受け直しが期限より後になっても、期限切れに数えず、起動できた時刻から 15 分を数える", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited-once";
    f.fire.retryAfterSeconds = 60;
    await f.webhook(issueLabel(1303, "status:ready", T0));
    await f.pump();
    const deadline = T0 + MIN + START_DEADLINE_MS;
    expect((await f.stateOf(1303))?.deadline).toBe(deadline);

    // キューが詰まり、受け直しが期限より後になった
    await f.advanceTo(deadline);
    expect(await f.stateOf(1303), "起動を待っている回は、期限切れにしない").toMatchObject({
      turn: "ai",
      run: 1,
      expired: 0,
    });
    expect(f.fireQueue).toHaveLength(1);

    await f.advance(5 * MIN);
    await f.pump();
    expect(f.fire.fired).toBe(1);
    const firedAt = f.now;
    expect((await f.stateOf(1303))?.deadline, "起動できた時刻から 15 分").toBe(
      firedAt + START_DEADLINE_MS,
    );
    await f.advanceTo(firedAt + START_DEADLINE_MS);
    expect(await f.stateOf(1303), "起動した後に着手しなければ、出し直す").toMatchObject({
      run: 2,
      expired: 1,
    });
  });

  it("3. 429 が続いて、起動を待つ長さが上限を超えたら、人の番にする", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited";
    f.fire.retryAfterSeconds = 10 * 60;
    f.github.addLabel(1304, "status:ready");
    f.github.addLabel(1304, "implement:auto");
    await f.webhook(issueLabel(1304, "status:ready", T0));
    for (let i = 0; i < 12 && (await f.stateOf(1304))?.turn === "ai"; i++) {
      await f.pump();
      await f.advance(10 * MIN);
    }
    expect(await f.stateOf(1304)).toMatchObject({ turn: "human", run: 1 });
    expect(f.fire.fired, "1 度も起動していない").toBe(0);
    expect(f.fire.calls.length, "待つ間は 10 分ごとに試した").toBeGreaterThanOrEqual(6);
    expect(f.now - T0, "上限（1 時間）の後、次のアラームで人の番").toBeLessThanOrEqual(
      HOUR + 10 * MIN,
    );
    const callsBefore = f.fire.calls.length;
    await f.pump();
    expect(f.fire.calls, "あきらめた後は呼ばない").toHaveLength(callsBefore);
    expect(f.github.labelsOf(1304)).toEqual(["implement:auto", "needs:help"]);
  });

  it("4. 前の回が空振りでも、出し直した回が着手した後に黙ったら、人の番ではなく出し直す", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1305, "status:ready", T0));
    await f.pump();
    await f.advanceTo(T0 + START_DEADLINE_MS);
    expect(await f.stateOf(1305)).toMatchObject({ run: 2, expired: 1 });
    await f.pump();

    await f.advance(MIN);
    expect((await f.claim(1305, 2)).claimed).toBe(true);
    expect((await f.stateOf(1305))?.expired, "着手したので、続いた期限切れは 0 に戻る").toBe(0);
    await f.advance(AI_DEADLINE_MS);
    expect(await f.stateOf(1305), "黙ったのは 1 回めなので出し直す").toMatchObject({
      turn: "ai",
      run: 3,
      expired: 0,
      stalled: 1,
    });

    // 出し直した回も取った後に黙ったら（取る → 黙る の 2 回め）、人の番にする
    await f.pump();
    await f.advance(MIN);
    expect((await f.claim(1305, 3)).claimed).toBe(true);
    await f.advance(AI_DEADLINE_MS);
    expect(await f.stateOf(1305), "取っては黙る輪を 2 回で止める").toMatchObject({
      turn: "human",
      run: 3,
      stalled: 2,
    });
    await f.advance(START_DEADLINE_MS);
    expect(f.fireQueue, "もう出し直さない").toHaveLength(0);
  });

  it("1. 同じ Issue の写しは 1 つずつ書く（古い写しを書いている間に新しい写しが来たら、書き終えるまで待たせる）", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1306, "status:ready", T0));
    await f.pump();
    const won = await f.claim(1306, 1);
    const claimSync = f.syncQueue[0].body;
    expect(await f.stub.beginLabel(claimSync), "着手の写しを書き始める").toEqual({ go: true });

    expect(await f.done(1306, 1, "failed", won.token!)).toBe(200);
    const stopSync = f.syncQueue[1].body;
    expect(stopSync.seq).toBe(claimSync.seq + 1);
    expect(await f.stub.beginLabel(stopSync), "古い写しを書いている間は待たせる").toMatchObject({
      go: false,
      reason: "busy",
    });
    await f.stub.endLabel(claimSync, true);
    expect(await f.stub.beginLabel(stopSync), "書き終えたら書ける").toEqual({ go: true });
    await f.stub.endLabel(stopSync, true);
    expect(await f.stub.beginLabel(claimSync), "古い写しは捨てる").toEqual({
      go: false,
      reason: "stale",
    });
    expect(await f.stub.beginLabel(stopSync), "書いた写しの 2 通めも捨てる").toEqual({
      go: false,
      reason: "stale",
    });
  });

  it("5. 着手したことのある Issue に人が status:ready を付け直した Webhook を落としても、次の毎時の突き合わせで番が合う", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(1307, "status:ready");
    f.github.addLabel(1307, "implement:auto");
    await f.webhook(issueLabel(1307, "status:ready", T0));
    await f.pump();
    const won = await f.claim(1307, 1);
    expect(await f.done(1307, 1, "failed", won.token!)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(1307), "指揮の写しが status:ready を外した").toEqual([
      "implement:auto",
      "needs:help",
    ]);
    expect(await f.stateOf(1307)).toMatchObject({ turn: "human", run: 1 });

    // 人が needs:help を外して status:ready を付け直したが、Webhook は届かない（needs:help が残る間は、合図がそろわない。#66）
    await f.advance(10 * MIN);
    f.github.removeLabel(1307, "needs:help");
    f.github.addLabel(1307, "status:ready");
    await f.advanceTo(Math.ceil(f.now / HOUR) * HOUR);
    const result = await f.cron();
    expect(result.findings.map((x) => [x.issue, x.kind, x.reason])).toEqual([
      [1307, "fix", "ready-again"],
    ]);
    expect(await f.stateOf(1307)).toMatchObject({ turn: "ai", run: 2 });
    await f.pump();
    expect(f.fire.fired).toBe(2);
  });

  it("5. 指揮の写しを書き終える前・影の間に残っている status:ready は、付け直しと見分けられないので記録だけにする", async () => {
    // 影: ラベルを写さないので、指揮が人の番にしても status:ready が残る
    const shadow = await Factory.create("shadow");
    shadow.github.addLabel(1308, "status:ready");
    shadow.github.addLabel(1308, "implement:auto");
    await shadow.webhook(issueLabel(1308, "status:ready", T0));
    await shadow.advanceTo(T0 + 2 * START_DEADLINE_MS);
    expect(await shadow.stateOf(1308)).toMatchObject({ turn: "human", run: 2 });
    await shadow.advanceTo(Math.ceil(shadow.now / HOUR) * HOUR);
    expect((await shadow.cron()).findings.map((x) => [x.issue, x.kind, x.reason])).toEqual([
      [1308, "record", "ready-after-start"],
    ]);
    expect((await shadow.stateOf(1308))?.turn).toBe("human");

    // live でも、止めた写し（status:ready を外す）をまだ書けていなければ記録だけ
    const live = await Factory.create("live");
    live.github.addLabel(1309, "status:ready");
    live.github.addLabel(1309, "implement:auto");
    await live.webhook(issueLabel(1309, "status:ready", T0));
    await live.pump();
    const won = await live.claim(1309, 1);
    live.github.failNext = { count: 10, status: 502 };
    await live.pump();
    expect(await live.done(1309, 1, "failed", won.token!)).toBe(200);
    await live.pump();
    live.github.failNext = { count: 0, status: 502 };
    await live.advanceTo(Math.ceil(live.now / HOUR) * HOUR);
    expect((await live.cron()).findings.map((x) => [x.issue, x.kind, x.reason])).toEqual([
      [1309, "record", "ready-after-start"],
    ]);
    expect((await live.stateOf(1309))?.turn).toBe("human");
  });
});

describe("レビューで直したこと（Issue #13 の PR）", () => {
  it("Retry-After が上限より長くても、最初の試みから 1 時間で人の番にし、待ちの後も呼ばない", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited";
    f.fire.retryAfterSeconds = 2 * 60 * 60;
    await f.webhook(issueLabel(1310, "status:ready", T0));
    await f.pump();
    expect((await f.stateOf(1310))?.deadline, "期限は、最初の試みから 1 時間で頭打ち").toBe(
      T0 + HOUR,
    );
    await f.advanceTo(T0 + HOUR);
    expect(await f.stateOf(1310)).toMatchObject({ turn: "human", run: 1 });
    await f.advanceTo(T0 + 2 * HOUR);
    await f.pump();
    expect(f.fire.calls, "あきらめた後は呼ばない").toHaveLength(1);
  });

  it("アラームより先に依頼が届いても、起動を待つ長さが上限を過ぎていれば、呼ばずに人の番にする", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited";
    f.fire.retryAfterSeconds = 30 * 60;
    await f.webhook(issueLabel(1311, "status:ready", T0));
    await f.pump();
    // アラームを鳴らさずに、上限の後まで進める（アラームが遅れた）
    vi.setSystemTime(T0 + HOUR + MIN);
    await f.pump();
    expect(f.fire.calls, "上限の後は呼ばない").toHaveLength(1);
    expect(await f.stateOf(1311)).toMatchObject({ turn: "human", run: 1 });
  });

  it("人の番の写しが遅れている間に、人が付け直して AI の番になったら、古い写しは書かない", async () => {
    const f = await Factory.create("live");
    f.github.addLabel(1312, "status:ready");
    f.github.addLabel(1312, "implement:auto");
    await f.webhook(issueLabel(1312, "status:ready", T0));
    await f.pump();
    await f.advance(MIN);
    const won = await f.claim(1312, 1);
    await f.pump();
    expect(f.github.labelsOf(1312)).toEqual(["implement:auto", "status:in-progress"]);

    // 失敗で人の番。その写し（status:needs-human）は GitHub の 502 で遅れる
    f.github.failNext = { count: 1, status: 502 };
    expect(await f.done(1312, 1, "failed", won.token!)).toBe(200);
    await f.pump();
    expect(f.syncQueue).toHaveLength(1);

    // 写しが書かれる前に、人が status:ready を付け直し、関門を通って AI の番（回 2）になる
    f.github.addLabel(1312, "status:ready");
    f.github.addLabel(1312, "implement:auto");
    await f.webhook(issueLabel(1312, "status:ready", f.now));
    expect(await f.stateOf(1312)).toMatchObject({ turn: "ai", run: 2, claimed: false });
    await f.advance(10 * MIN);
    await f.pump();
    expect(f.github.labelsOf(1312), "人の付け直しを、古い写しで消さない").toEqual([
      "implement:auto",
      "status:in-progress",
      "status:ready",
    ]);
  });

  it("Issue と回の属性が無い OpenTelemetry の記録でも、/claim で名乗ったセッションなら、その回の期限を延ばす", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1313, "status:ready", T0));
    await f.pump();
    await f.advance(MIN);
    expect((await f.claim(1313, 1, "sess-1313-a")).claimed).toBe(true);
    const claimedAt = f.now;

    await f.advanceTo(claimedAt + AI_DEADLINE_MS / 2);
    expect(await f.toolResult("sess-unknown"), "知らないセッションの記録も受ける").toBe(200);
    expect((await f.stateOf(1313))?.deadline, "知らないセッションでは延びない").toBe(
      claimedAt + AI_DEADLINE_MS,
    );
    expect(await f.toolResult("sess-1313-a")).toBe(200);
    expect((await f.stateOf(1313))?.deadline).toBe(f.now + AI_DEADLINE_MS);
    await f.advanceTo(claimedAt + AI_DEADLINE_MS + MIN);
    expect(await f.stateOf(1313), "延びたので、最初の期限では切れない").toMatchObject({
      run: 1,
      stalled: 0,
    });

    // 道具を使わずに考えている間も、API の呼び出しの記録で延びる（#48）
    expect(await f.toolResult("sess-1313-a", "api_request")).toBe(200);
    const thinking = f.now;
    expect((await f.stateOf(1313))?.deadline).toBe(thinking + AI_DEADLINE_MS);
    await f.advanceTo(thinking + AI_DEADLINE_MS - 1);
    expect((await f.stateOf(1313))?.run, "延びた期限の前は切れない").toBe(1);
    await f.advanceTo(thinking + AI_DEADLINE_MS);
    expect(await f.stateOf(1313), "黙れば短い期限で切れ、出し直す").toMatchObject({
      run: 2,
      claimed: false,
      stalled: 1,
    });

    // 期限切れの回のセッションが後から動き出しても、回が古いので受け流す（延ばさない）
    const deadline = (await f.stateOf(1313))?.deadline;
    expect(await f.toolResult("sess-1313-a", "api_request")).toBe(200);
    expect(await f.toolResult("sess-1313-a")).toBe(200);
    expect(await f.stateOf(1313)).toMatchObject({ run: 2, claimed: false, deadline });
  });

  it("フックの知らせに Issue と回が無くても、/claim で名乗ったセッションなら延ばす。出し直した後の前の回のセッションでは延ばさない", async () => {
    const f = await Factory.create("live");
    await f.webhook(issueLabel(1314, "status:ready", T0));
    await f.pump();
    await f.advance(MIN);
    expect((await f.claim(1314, 1, "sess-1314-a")).claimed).toBe(true);
    const claimedAt = f.now;
    await f.advanceTo(claimedAt + AI_DEADLINE_MS / 2);
    expect(await f.heartbeat(null, null, "sess-1314-a")).toBe(200);
    expect((await f.stateOf(1314))?.deadline).toBe(f.now + AI_DEADLINE_MS);

    // 黙って出し直し（回 2）。前の回のセッションの知らせでは延ばさない
    await f.advanceTo(claimedAt + AI_DEADLINE_MS / 2 + AI_DEADLINE_MS);
    expect(await f.stateOf(1314)).toMatchObject({ run: 2, claimed: false });
    const deadline = (await f.stateOf(1314))?.deadline;
    expect(await f.heartbeat(null, null, "sess-1314-a")).toBe(200);
    expect(await f.toolResult("sess-1314-a")).toBe(200);
    expect((await f.stateOf(1314))?.deadline).toBe(deadline);
  });
});
