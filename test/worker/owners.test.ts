/**
 * 人ごとの Routine を起動し、並行の上限を人ごとに数える（Issue #125。口の値の形は #128）。受け口から指揮・起動の受け手・/claim まで端から端まで流す。
 * 外は偽の /fire（口ごとに分けられる）と偽の GitHub だけ（test/worker/support/factory.ts）。ログイン名・URL・トークンはすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleClaim } from "../../src/routine.ts";
import { clearRecords, Factory, pullRequest, rows } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { checks } from "./support/plan-flow.ts";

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

/** 人ごとの起動の口（人ごとの秘密の値 ROUTINE_FIRE_PORTS_<ログイン名> の形。1 組だけの値と、並びの値。Issue #128） */
const PORTS = {
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({ url: URL_A, token: "test-token-a" }),
  ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify([{ url: URL_B, token: "test-token-b" }]),
};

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

/**
 * sender が implement:auto を付け、続けて status:ready を付ける（着手の合図がそろう）。偽の GitHub のラベルも変える
 * （指揮は今の姿を読んで決める。Webhook は見直しの合図と、回の持ち主の材料）。見直しは f.settle() で流す
 */
async function start(f: Factory, issue: number, sender: string, author = "dev-z") {
  const at = f.now;
  f.github.addLabel(issue, "implement:auto");
  f.github.addLabel(issue, "status:ready");
  await f.webhook(labeled(issue, "implement:auto", at, sender, [], author));
  await f.webhook(labeled(issue, "status:ready", at + 1, sender, ["implement:auto"], author));
}

const turns = async (f: Factory, issues: number[]) =>
  Promise.all(issues.map(async (issue) => (await f.planOf(issue))?.turn));

/** 係の PR を偽の GitHub に開き、その Webhook を届ける（頭の commit は `sha-<PR の番号>`） */
async function openPr(f: Factory, issue: number, pr: number, ref = `claude/issue-${issue}`) {
  f.github.pulls.push({
    number: pr,
    ref,
    sha: `sha-${pr}`,
    state: "open",
    draft: true,
    mergedAt: null,
  });
  const opened = pullRequest(issue, pr, f.now, "opened");
  opened.payload.pull_request.head.ref = ref;
  await f.webhook(opened);
}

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
    f.extraVars = { ...PORTS };
    // dev-a が先に 4 件。4 件めは dev-a の枠が埋まっているので待つが、後から来た dev-b の Issue は起動する
    for (const issue of [12501, 12502, 12503, 12504]) await start(f, issue, "dev-a");
    for (const issue of [12511, 12512, 12513, 12514]) await start(f, issue, "dev-b");
    await f.settle();
    expect(await turns(f, [12501, 12502, 12503, 12504])).toEqual(["ai", "ai", "ai", "waiting"]);
    expect(await turns(f, [12511, 12512, 12513, 12514])).toEqual(["ai", "ai", "ai", "waiting"]);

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

  it("1 人が 9 件の合図を出しても、作業中（AI の番とレビュー待ち）は 3 を超えない。Approve 待ちに入ると枠が空く", async () => {
    const f = await Factory.create("live");
    const issues = [12521, 12522, 12523, 12524, 12525, 12526, 12527, 12528, 12529];
    for (const issue of issues) await start(f, issue, "dev-a");
    await f.settle();
    const busy = async () =>
      (await f.stub.planSnapshot()).filter(
        (s) =>
          issues.includes(s.issue) &&
          (s.turn === "ai" || (s.turn === "outside" && s.phase !== "approve-wait")),
      ).length;
    expect(await busy()).toBe(3);

    // 3 件とも PR を作ってレビュー待ち（外の番）になっても、枠は空かない（PR が際限なく増えない）
    for (const issue of [12521, 12522, 12523]) {
      const claimed = await f.claim(issue, 1);
      await openPr(f, issue, issue + 80000);
      expect(await f.done(issue, 1, "pr-created", claimed.token!)).toBe(200);
    }
    await f.settle();
    expect(await turns(f, [12521, 12522, 12523])).toEqual(["outside", "outside", "outside"]);
    expect(await f.planOf(12524)).toMatchObject({ turn: "waiting" });
    expect(await busy()).toBe(3);

    // 1 件の CI と Pullfrog の合否が通り Approve 待ちに入ると、枠が 1 つ空き、待っていた Issue が 1 件通る
    await f.advance(60_000);
    checks(f, "sha-92521", "success");
    await f.webhook(checkRun(92521, "claude/issue-12521", f.now, "check", "success"));
    await f.webhook(
      checkRun(92521, "claude/issue-12521", f.now + 1, "pullfrog-approval", "success", "pullfrog"),
    );
    await f.settle();
    expect(await f.planOf(12521)).toMatchObject({ turn: "outside", phase: "approve-wait" });
    expect(await f.planOf(12524)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.planOf(12525)).toMatchObject({ turn: "waiting" });
    expect(await busy()).toBe(3);

    // レビュー待ちの 2 件に失敗が届くと、直しの待ちも関門の前に並ぶ。空いた枠は、先に待っていた Issue から通る
    // （直しは、待ちに入った順で後ろになる）。作業中は 3 のまま
    await f.advance(60_000);
    for (const issue of [12522, 12523]) {
      checks(f, `sha-${issue + 80000}`, "failure", "success");
      await f.webhook(checkRun(issue + 80000, `claude/issue-${issue}`, f.now, "check", "failure"));
    }
    await f.settle();
    for (const issue of [12522, 12523]) {
      expect(await f.planOf(issue)).toMatchObject({
        phase: "fix-wait",
        turn: "waiting",
        job: "fix",
        run: null,
      });
    }
    expect(await turns(f, [12524, 12525, 12526, 12527])).toEqual(["ai", "ai", "ai", "waiting"]);
    expect(await busy()).toBe(3);
  });

  it("全体の上限（WIP_LIMIT_TOTAL）を置くと、人ごとの空きがあっても全体で止める。人ごとの上限も替えられる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: "3", WIP_LIMIT_PER_OWNER: "2" };
    for (const issue of [12531, 12532, 12533]) await start(f, issue, "dev-a");
    for (const issue of [12541, 12542]) await start(f, issue, "dev-b");
    await f.settle();
    expect(await turns(f, [12531, 12532, 12533])).toEqual(["ai", "ai", "waiting"]);
    expect(await turns(f, [12541, 12542])).toEqual(["ai", "waiting"]);
  });

  it("持ち主を決める: 札を付けた人。bot が付けた札は持ち主にせず、作った人にする", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...PORTS };
    await start(f, 12551, "helper[bot]", "dev-a");
    await f.settle();
    expect(fired(f.fire)).toEqual([
      { url: URL_A, authorization: "Bearer test-token-a", issue: 12551 },
    ]);
  });
});

describe("整えの完了", () => {
  it("係が implement:auto を書いた後、人が status:ready を付けると、整えを頼んだ人の Routine で実装を起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...PORTS };
    f.github.addLabel(12601, "refine");
    await f.webhook(labeled(12601, "refine", f.now, "dev-b"));
    await f.settle();
    const refining = await claim(f, 12601, 1);
    expect(refining).toMatchObject({ claimed: true, job: "refine" });
    await f.settle();
    await f.advance(60_000);
    expect(await f.done(12601, 1, "refined", refining.token!)).toBe(200);
    await f.settle();
    // 係は implement:auto だけを書き、status:ready は人が付けるまで待つ
    expect(f.github.labelsOf(12601)).toEqual(["implement:auto"]);
    expect(await f.planOf(12601)).toMatchObject({ phase: "human-wait", wait: "missing" });
    // 人（札を付けた人とは別の人）が status:ready を付けた。status:ready は札ではないので、持ち主は変わらない
    f.github.addLabel(12601, "status:ready");
    await f.webhook(labeled(12601, "status:ready", f.now, "dev-a", ["implement:auto"]));
    await f.settle();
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
  it("登録の無い人は既定の口、既定も無ければ起動せずに人待ち（起動の失敗）にし、理由を残す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...PORTS };
    await start(f, 12561, "dev-c");
    await f.settle();
    expect(fired(f.fire)).toEqual([
      { url: URL_DEFAULT, authorization: `Bearer ${TOKEN_DEFAULT}`, issue: 12561 },
    ]);

    // 既定の口を空にする: 登録の無い人の Issue は人待ち（needs:help）。登録のある人は、その人の口で起動する
    f.extraVars = { ...PORTS, ROUTINE_FIRE_URL: "" };
    await start(f, 12562, "dev-c");
    await start(f, 12563, "dev-a");
    await f.settle();
    expect(await f.planOf(12562)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12562)).toContain("needs:help");
    expect(
      await rows(
        "SELECT result, http_status, port, detail FROM routine_fire_attempts WHERE issue = 12562",
      ),
    ).toEqual([{ result: "fatal", http_status: null, port: null, detail: "no-routine" }]);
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
    f.extraVars = { ...PORTS };
    const portA = new FakeFire("rate-limited", { retryAfterSeconds: 600 });
    f.fireByUrl.set(URL_A, portA);
    await start(f, 12571, "dev-a");
    await start(f, 12572, "dev-a");
    await start(f, 12581, "dev-b");
    await f.settle();
    // dev-a の口は 1 回だけ呼ぶ（429 の後、同じ口の 2 件めは呼ばずに待たせる）。dev-b は起動する
    expect(portA.calls).toHaveLength(1);
    expect(fired(f.fire)).toEqual([
      { url: URL_B, authorization: "Bearer test-token-b", issue: 12581 },
    ]);
    expect(await turns(f, [12571, 12572])).toEqual(["ai", "ai"]);

    // 上限が戻ると、dev-a の 2 件とも起動する（期限切れの出し直しにしない）
    portA.mode = "ok";
    await f.advance(10 * 60_000);
    await f.settle();
    expect(portA.calls.length).toBe(3);
    expect((await f.planOf(12571))?.run).toBe(1);
    expect((await f.planOf(12572))?.run).toBe(1);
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

describe("設定の誤りの記録", () => {
  it("合わない口の値・WIP_LIMIT_* は、同じ値については 1 回だけ記録に出す（ログイン名も値も出さない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ROUTINE_FIRE_PORTS_DEV_A: "{not json", WIP_LIMIT_TOTAL: "many" };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const issue of [12611, 12612, 12613]) await start(f, issue, "dev-a");
      await f.settle();
      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.startsWith("起動の口の設定"))).toEqual([
        "起動の口の設定: 人ごとの口の値の 1 人め（名前の順）が JSON として読めません",
        "起動の口の設定: 人ごとの口の値の 1 人め（名前の順）に使える口が無いので、その人の Issue は起動しません",
      ]);
      for (const l of lines) expect(l).not.toMatch(/dev-a|DEV_A/);
      expect(lines.filter((l) => l.startsWith("枠の設定"))).toEqual([
        "枠の設定: WIP_LIMIT_TOTAL が合いません。既定を使います",
      ]);
      // その人の値が読めなければ、既定の口（ほかの人のアカウント）では起動せず、人待ちにする（Issue #128）
      expect(fired(f.fire)).toEqual([]);
      const phases = await Promise.all(
        [12611, 12612, 12613].map(async (issue) => (await f.planOf(issue))?.wait),
      );
      expect(phases).toEqual(["fire-failed", "fire-failed", "fire-failed"]);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("Routine に渡すブランチ", () => {
  it("新しい回は持ち主のログイン名の形（PR を作る bot のアカウントの名前は入れない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ISSUE_BRANCH: "{login}/issue-{issue}", ROUTINE_PR_AUTHOR: "factory-bot[bot]" };
    await start(f, 12592, "dev-a");
    await f.settle();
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
    await f.settle();
    const first = await claim(f, 12591, 1);
    expect(first).toMatchObject({ claimed: true, branch: "dev-a/issue-12591" });
    await f.settle();

    // PR は別の人の形のブランチで開かれた（人と対話するセッションが作り直した、など）
    await openPr(f, 12591, 92591, "dev-c/issue-12591-r2");
    expect(await f.done(12591, 1, "pr-created", first.token!)).toBe(200);
    await f.settle();
    await f.advance(60_000);
    checks(f, "sha-92591", "failure", "success");
    await f.webhook(checkRun(92591, "dev-c/issue-12591-r2", f.now));
    await f.settle();
    expect(await f.planOf(12591)).toMatchObject({ turn: "ai", job: "fix", run: 2 });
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

/** チェックが終わった（PR の頭の commit で）。既定は CI（check）の失敗 */
const checkRun = (
  pr: number,
  ref: string,
  at: number,
  name = "check",
  conclusion = "failure",
  slug = "github-actions",
) => ({
  event: "check_run",
  payload: {
    action: "completed",
    check_run: {
      name,
      conclusion,
      status: "completed",
      head_sha: `sha-${pr}`,
      completed_at: iso(at),
      app: { slug },
      pull_requests: [
        {
          number: pr,
          head: { ref, sha: `sha-${pr}`, repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
      ],
    },
    sender: { login: `${slug}[bot]` },
  },
});
