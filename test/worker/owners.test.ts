/**
 * 人ごとの Routine を起動し、並行の上限を人ごとに数える（Issue #125）。受け口から指揮・起動の受け手・/claim まで端から端まで流す。
 * 外は偽の /fire（口ごとに分けられる）と偽の GitHub だけ（test/worker/support/factory.ts）。ログイン名・URL・トークンはすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleClaim } from "../../src/routine.ts";
import { clearRecords, count, Factory, pullRequest, rows } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const URL_A = "https://fire-a.invalid/v1/claude_code/routines/trig_a/fire";
const URL_B = "https://fire-b.invalid/v1/claude_code/routines/trig_b/fire";
/** 既定の口（vitest.config.ts の ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN。テストだけの値） */
const URL_DEFAULT = "https://fire.invalid/v1/claude_code/routines/trig_test/fire";
const TOKEN_DEFAULT = "test-routine-fire-token";

/** 人ごとの起動の口（秘密の値 ROUTINE_FIRE_PORTS の形） */
const PORTS = JSON.stringify({
  "dev-a": { url: URL_A, token: "test-token-a" },
  "Dev-B": { url: URL_B, token: "test-token-b" },
});

const iso = (t: number) => new Date(t).toISOString();

/** GitHub の Webhook の本文（Issue のラベルを付けた）。sender: 付けた人・author: Issue を作った人 */
const labeled = (
  issue: number,
  label: string,
  at: number,
  sender: string,
  others: string[] = [],
  author = "dev-z",
) => ({
  event: "issues",
  payload: {
    action: "labeled",
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: [label, ...others].map((name) => ({ name })),
      user: { login: author },
    },
    label: { name: label },
    sender: { login: sender },
  },
});

/** sender が implement:auto を付け、続けて status:ready を付ける（着手の合図がそろう） */
async function start(f: Factory, issue: number, sender: string, author = "dev-z") {
  const at = f.now;
  f.github.addLabel(issue, "implement:auto");
  f.github.addLabel(issue, "status:ready");
  await f.webhook(labeled(issue, "implement:auto", at, sender, [], author));
  await f.webhook(labeled(issue, "status:ready", at + 1, sender, ["implement:auto"], author));
}

const turns = async (f: Factory, issues: number[]) =>
  Promise.all(issues.map(async (issue) => (await f.stateOf(issue))?.turn));

/** 偽の /fire に届いた起動（URL・トークン・Issue） */
const fired = (fire: FakeFire) =>
  fire.calls.map((c) => ({
    url: c.url,
    authorization: c.authorization,
    issue: (JSON.parse((c.body as { text: string }).text) as { issue: number }).issue,
  }));

describe("人ごとの枠", () => {
  it("2 人がそれぞれ 4 件ずつ着手の合図を出すと、1 人 3 件ずつ起動し、残りは待つ（1 人の枠が埋まっても、もう 1 人は起動する）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS };
    // dev-a が先に 4 件。4 件めは dev-a の枠が埋まっているので待つが、後から来た dev-b の Issue は起動する
    for (const issue of [12501, 12502, 12503, 12504]) await start(f, issue, "dev-a");
    for (const issue of [12511, 12512, 12513, 12514]) await start(f, issue, "dev-b");
    expect(await turns(f, [12501, 12502, 12503, 12504])).toEqual(["ai", "ai", "ai", "waiting"]);
    expect(await turns(f, [12511, 12512, 12513, 12514])).toEqual(["ai", "ai", "ai", "waiting"]);

    await f.pump();
    // 起動は、持ち主の口に向く（ログイン名の大文字と小文字は区別しない）
    expect(fired(f.fire)).toEqual([
      ...[12501, 12502, 12503].map((issue) => ({
        url: URL_A,
        authorization: "Bearer test-token-a",
        issue,
      })),
      ...[12511, 12512, 12513].map((issue) => ({
        url: URL_B,
        authorization: "Bearer test-token-b",
        issue,
      })),
    ]);
    // 回の持ち主を、することの記録と回の表に残す
    expect(
      await rows("SELECT issue, owner FROM runs WHERE issue IN (12501, 12511) ORDER BY issue"),
    ).toEqual([
      { issue: 12501, owner: "dev-a" },
      { issue: 12511, owner: "dev-b" },
    ]);
    expect(
      await rows(
        "SELECT DISTINCT port FROM routine_fire_attempts WHERE issue BETWEEN 12501 AND 12514 ORDER BY port",
      ),
    ).toEqual([{ port: "login:dev-a" }, { port: "login:dev-b" }]);
  });

  it("レビュー待ち・Approve 待ち（外の番）の PR が何本あっても、枠を使わない", async () => {
    const f = await Factory.create("live");
    for (const [i, issue] of [12521, 12522, 12523].entries()) {
      await start(f, issue, "dev-a");
      const claimed = await f.claim(issue, 1);
      await f.webhook(pullRequest(issue, 92521 + i, f.now, "opened"));
      expect(await f.done(issue, 1, "pr-created", claimed.token!)).toBe(200);
    }
    expect(await turns(f, [12521, 12522, 12523])).toEqual(["outside", "outside", "outside"]);
    for (const issue of [12524, 12525, 12526, 12527]) await start(f, issue, "dev-a");
    expect(await turns(f, [12524, 12525, 12526, 12527])).toEqual(["ai", "ai", "ai", "waiting"]);
  });

  it("全体の上限（WIP_LIMIT_TOTAL）を置くと、人ごとの空きがあっても全体で止める。人ごとの上限も替えられる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: "3", WIP_LIMIT_PER_OWNER: "2" };
    for (const issue of [12531, 12532, 12533]) await start(f, issue, "dev-a");
    for (const issue of [12541, 12542]) await start(f, issue, "dev-b");
    expect(await turns(f, [12531, 12532, 12533])).toEqual(["ai", "ai", "waiting"]);
    expect(await turns(f, [12541, 12542])).toEqual(["ai", "waiting"]);
  });

  it("持ち主を決める: 札を付けた人。bot が付けた札は持ち主にせず、作った人にする", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS };
    await start(f, 12551, "helper[bot]", "dev-a");
    await f.pump();
    expect(fired(f.fire)).toEqual([
      { url: URL_A, authorization: "Bearer test-token-a", issue: 12551 },
    ]);
  });
});

describe("整えの完了", () => {
  it("係が付けた implement:auto（こだま）は持ち主にせず、整えを頼んだ人の Routine で実装を起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS };
    f.github.addLabel(12601, "refine");
    await f.webhook(labeled(12601, "refine", f.now, "dev-b"));
    await f.pump();
    const refining = await claim(f, 12601, 1);
    expect(refining).toMatchObject({ claimed: true, job: "refine" });
    await f.pump();
    await f.advance(60_000);
    expect(await f.done(12601, 1, "refined", refining.token!)).toBe(200);
    await f.pump();
    expect(f.github.labelsOf(12601)).toEqual(
      expect.arrayContaining(["status:ready", "implement:auto"]),
    );
    // 係の書き込みのこだま（同じアカウントで動くので、送り手は人に見える）。持ち主にしない
    const echo = labeled(12601, "implement:auto", f.now, "dev-z", ["status:ready"]);
    await f.webhook(echo);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM github_events WHERE issue = 12601 AND ignored = 'echo'",
      ),
    ).toBe(1);
    expect(fired(f.fire).map((c) => [c.issue, c.url])).toEqual([
      [12601, URL_B],
      [12601, URL_B],
    ]);
    expect(await rows("SELECT run, job, owner FROM runs WHERE issue = 12601 ORDER BY run")).toEqual(
      [
        { run: 1, job: "refine", owner: "dev-b" },
        { run: 2, job: "implement", owner: "dev-b" },
      ],
    );
  });
});

describe("人ごとの起動の口", () => {
  it("登録の無い人は既定の口、既定も無ければ起動せずに人の番にし、理由を残す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS };
    await start(f, 12561, "dev-c");
    await f.pump();
    expect(fired(f.fire)).toEqual([
      { url: URL_DEFAULT, authorization: `Bearer ${TOKEN_DEFAULT}`, issue: 12561 },
    ]);

    // 既定の口を空にする: 登録の無い人の Issue は人の番（needs:help）。登録のある人は、その人の口で起動する
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS, ROUTINE_FIRE_URL: "" };
    await start(f, 12562, "dev-c");
    await start(f, 12563, "dev-a");
    await f.pump();
    expect(await f.stateOf(12562)).toMatchObject({ turn: "human" });
    expect(f.github.labelsOf(12562)).toContain("needs:help");
    expect(
      await rows(
        "SELECT result, http_status, port, detail FROM routine_fire_attempts WHERE issue = 12562",
      ),
    ).toEqual([{ result: "fatal", http_status: null, port: null, detail: "no-routine" }]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM turn_transitions WHERE issue = 12562 AND to_turn = 'human' AND reason = 'fire-failed'",
      ),
    ).toBe(1);
    expect(await rows("SELECT end_kind FROM runs WHERE issue = 12562")).toEqual([
      { end_kind: "fire-failed" },
    ]);
    expect(fired(f.fire).map((c) => [c.issue, c.url])).toEqual([
      [12561, URL_DEFAULT],
      [12563, URL_A],
    ]);
  });

  it("1 人の口が 429 を返している間も、ほかの人の起動は進む（429 は口ごとに数え、同じ口は待たせる）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS: PORTS };
    const portA = new FakeFire("rate-limited", { retryAfterSeconds: 600 });
    f.fireByUrl.set(URL_A, portA);
    await start(f, 12571, "dev-a");
    await start(f, 12572, "dev-a");
    await start(f, 12581, "dev-b");
    await f.pump();
    // dev-a の口は 1 回だけ呼ぶ（429 の後、同じ口の 2 件めは呼ばずに待たせる）。dev-b は起動する
    expect(portA.calls).toHaveLength(1);
    expect(fired(f.fire)).toEqual([
      { url: URL_B, authorization: "Bearer test-token-b", issue: 12581 },
    ]);
    expect(await turns(f, [12571, 12572])).toEqual(["ai", "ai"]);

    // 上限が戻ると、dev-a の 2 件とも起動する（期限切れの出し直しにしない）
    portA.mode = "ok";
    await f.advance(10 * 60_000);
    await f.pump();
    expect(portA.calls.length).toBe(3);
    expect((await f.stateOf(12571))?.run).toBe(1);
    expect((await f.stateOf(12572))?.run).toBe(1);
    expect(
      await rows(
        "SELECT issue, result FROM routine_fire_attempts WHERE port = 'login:dev-a' AND result IS NOT NULL ORDER BY called_at, issue",
      ),
    ).toEqual([
      { issue: 12571, result: "rate-limited" },
      { issue: 12571, result: "fired" },
      { issue: 12572, result: "fired" },
    ]);
  });
});

describe("Routine に渡すブランチ", () => {
  it("新しい回は持ち主のログイン名の形（PR を作る bot のアカウントの名前は入れない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ISSUE_BRANCH: "{login}/issue-{issue}", ROUTINE_PR_AUTHOR: "factory-bot[bot]" };
    await start(f, 12592, "dev-a");
    expect(await claim(f, 12592, 1)).toMatchObject({
      claimed: true,
      job: "implement",
      branch: "dev-a/issue-12592",
    });
  });

  it("直しの回の /claim は、今ある PR のブランチを返す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ISSUE_BRANCH: "{login}/issue-{issue}", ROUTINE_PR_AUTHOR: "factory-bot[bot]" };
    await start(f, 12591, "dev-a");
    const first = await claim(f, 12591, 1);
    expect(first).toMatchObject({ claimed: true, branch: "dev-a/issue-12591" });

    // PR は別の人の形のブランチで開かれた（人と対話するセッションが作り直した、など）
    const opened = pullRequest(12591, 92591, f.now, "opened");
    opened.payload.pull_request.head.ref = "dev-c/issue-12591-r2";
    await f.webhook(opened);
    expect(await f.done(12591, 1, "pr-created", first.token!)).toBe(200);
    await f.advance(60_000);
    await f.webhook(checkFailed(92591, "dev-c/issue-12591-r2", f.now));
    expect(await f.stateOf(12591)).toMatchObject({ turn: "ai", work: "fix", run: 2 });
    expect(await claim(f, 12591, 2)).toMatchObject({
      claimed: true,
      job: "fix",
      branch: "dev-c/issue-12591-r2",
    });
  });
});

/** /claim を呼び、答えを返す（Factory.claim は branch を返さないので、受け口を直に呼ぶ） */
async function claim(f: Factory, issue: number, run: number) {
  const request = new Request("https://worker.example/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}`,
    },
    body: JSON.stringify({ issue, run }),
  });
  return (await (await handleClaim(request, f.workerEnv())).json()) as {
    claimed: boolean;
    job?: string;
    branch?: string;
    token?: string;
  };
}

/** CI のチェックが落ちた（PR の頭の commit で） */
const checkFailed = (pr: number, ref: string, at: number) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name: "check",
      conclusion: "failure",
      status: "completed",
      head_sha: `sha-${pr}`,
      completed_at: iso(at),
      app: { slug: "github-actions" },
      pull_requests: [
        {
          number: pr,
          head: { ref, sha: `sha-${pr}`, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: "github-actions[bot]" },
  },
});
