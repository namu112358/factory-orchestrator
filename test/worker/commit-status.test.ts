/** draft の PR に付いた commit status を Ready の条件にする（受け口・偽の GitHub・起動・台帳まで通す）。値はすべて作り物 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { MIN, pullRequest } from "./support/inputs.ts";
import { checks, fires, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const status = (state: string, context = "deploy/preview", login = "deployer[bot]") => ({
  context,
  state,
  creator: { login },
});
type Status = ReturnType<typeof status>;

/** 検査とレビューは通り、commit status が付いた draft の PR の Issue を見直す */
async function see(f: Factory, issue: number, statuses: Status[]): Promise<void> {
  checks(f, SHA(issue), "success");
  f.github.statuses.set(SHA(issue), statuses);
  await poke(f, issue);
  await f.settle();
}

/** 台帳に draft の PR を載せる */
async function opened(f: Factory, issue: number): Promise<void> {
  await implemented(f, issue);
  const pull = pullOf(f, issue)!;
  const w = pullRequest(issue, pull.number, f.now, "opened");
  const was = w.payload.pull_request;
  const head = { ...was.head, sha: pull.sha, ref: pull.ref };
  const user = { login: ROUTINE_PR_AUTHOR };
  const pull_request = { ...was, state: "open", draft: true, user, head };
  await f.webhook({ ...w, payload: { ...w.payload, pull_request } });
  await f.settle();
}

/** commit status が替わった出来事だけを届ける */
const arrive = (f: Factory, sha: string, { context, state, creator }: Status) =>
  f.webhook({ event: "status", payload: { sha, context, state, sender: creator } });

describe("draft の PR の commit status", () => {
  it("pending の間は draft のまま。success になった出来事で見直し、Ready にする", async () => {
    const f = await Factory.create("live");
    await opened(f, 8601);
    await see(f, 8601, [status("pending")]);
    expect(pullOf(f, 8601)?.draft).toBe(true);
    await f.advance(10 * MIN);

    f.github.statuses.set(SHA(8601), [status("success"), status("pending")]);
    const answer = await arrive(f, SHA(8601), status("success"));
    expect(answer).toMatchObject({ status: 200, body: { stored: false, skipped: true } });
    await f.advance(MIN);
    await f.settle();
    expect(pullOf(f, 8601)?.draft).toBe(false);
  });

  it("途中の出来事・数えないもの・知らない commit では見直さない", async () => {
    const f = await Factory.create("live");
    await opened(f, 8602);
    await see(f, 8602, [status("pending")]);
    await f.advance(10 * MIN);
    const reads = f.github.calls.length;
    await arrive(f, SHA(8602), status("pending"));
    await arrive(f, SHA(8602), status("failure", "Trunk Merge Protection"));
    await arrive(f, SHA(8602), status("failure", "queue", "mergify[bot]"));
    await arrive(f, "f".repeat(40), status("success"));
    await f.advance(5 * MIN);
    await f.settle();
    expect(f.github.calls.length).toBe(reads);
  });

  it("落ちていれば直しの回を起動し、数えない commit status の一覧を渡す", async () => {
    const f = await Factory.create("live");
    await opened(f, 8603);
    await see(f, 8603, [status("failure")]);
    expect(pullOf(f, 8603)?.draft).toBe(true);
    expect(fires(f, 8603)).toHaveLength(2);
    expect(await f.claim(8603, 2, "session-fix")).toMatchObject({
      job: "fix",
      tools: {
        uncounted_statuses: [
          { creator: "mergify[bot]", context: null },
          { creator: null, context: "Trunk Merge Protection" },
        ],
      },
    });
  });

  it("後ろのページの落ちたものも見落とさない", async () => {
    const f = await Factory.create("live");
    await opened(f, 8604);
    const many = Array.from({ length: 120 }, (_, i) => status("success", `ci-${i}`));
    await see(f, 8604, [...many, status("error", "last")]);
    expect(pullOf(f, 8604)?.draft).toBe(true);
  });

  it("Mergify と Trunk Merge Protection は、待っていても落ちていても Ready を止めない", async () => {
    const f = await Factory.create("live");
    await opened(f, 8605);
    await see(f, 8605, [
      status("pending", "Mergify Merge Queue", "mergify[bot]"),
      status("failure", "Trunk Merge Protection", "github-actions[bot]"),
    ]);
    expect(pullOf(f, 8605)?.draft).toBe(false);
  });

  for (const { issue, code, message } of [
    { issue: 8606, code: 403, message: "Resource not accessible by integration" },
    { issue: 8607, code: 404, message: "Not Found" },
  ]) {
    it(`読む権限が無ければ（${code}）、check run だけで Ready にし、読めなかったことを記録に残す`, async () => {
      const f = await Factory.create("live");
      await opened(f, issue);
      f.github.statusesAnswer = { status: code, message };
      await see(f, issue, [status("failure")]);
      expect(pullOf(f, issue)?.draft).toBe(false);
      const records = await rows<{ detail: string | null }>(
        "SELECT detail FROM plan_shadow WHERE issue = ? AND outcome = 'ok'",
        issue,
      );
      expect(records.some((r) => r.detail?.includes("commit status を読む権限が無い"))).toBe(true);
    });
  }

  for (const { issue, name, answer, outcome } of [
    {
      issue: 8608,
      name: "残りが 0 の 403",
      answer: { status: 403, message: "x", headers: { "x-ratelimit-remaining": "0" } },
      outcome: "rate-limited",
    },
    {
      issue: 8609,
      name: "二次の上限（文）",
      answer: { status: 403, message: "You have exceeded a secondary rate limit." },
      outcome: "failed",
    },
    {
      issue: 8610,
      name: "二次の上限（retry-after）",
      answer: { status: 403, message: "x", headers: { "retry-after": "60" } },
      outcome: "failed",
    },
    {
      issue: 8611,
      name: "GitHub の失敗",
      answer: { status: 502, message: "x" },
      outcome: "failed",
    },
  ]) {
    it(`${name}では、権限が無いと読まず、Ready にしない`, async () => {
      const f = await Factory.create("live");
      await opened(f, issue);
      f.github.statusesAnswer = answer;
      await see(f, issue, []);
      // 読み直し（1 分・2 分後）もあきらめるまで進める
      await f.advance(5 * MIN);
      await f.settle();
      expect(pullOf(f, issue)?.draft).toBe(true);
      const records = await rows<{ outcome: string }>(
        "SELECT outcome FROM plan_shadow WHERE issue = ? AND outcome != 'ok'",
        issue,
      );
      expect(records[0]).toEqual({ outcome });
    });
  }
});
