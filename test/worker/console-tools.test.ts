/**
 * 推奨するツールが動いているかの表示と、live にする前の注意（src/console/tools.ts・core/tools.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  arrive,
  call,
  clearPulls,
  cleanConsole,
  NOW,
  prepareConsole,
  QUEUE,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(cleanConsole);

const MODES = "/api/accounts/acme/repositories";
const CI = ["check", "github-actions"] as const;
const TITLE = ["pr-title", "github-actions"] as const;
const MERGIFY = [QUEUE, "mergify"] as const;

type Shown = {
  tools: { name: string; state: string; at: number | null; note: string | null }[];
  warnings: string[];
};

async function shown(): Promise<Shown> {
  const answer = await call(MODES, await signIn("code-admin"));
  const { repositories } = (await answer.json()) as { repositories: Shown[] };
  return repositories[0] ?? { tools: [], warnings: [] };
}

const states = ({ tools }: Shown) => Object.fromEntries(tools.map((t) => [t.name, t.state]));
const noteOf = ({ tools }: Shown, name: string) => tools.find((t) => t.name === name)?.note;
const about = ({ warnings }: Shown) => warnings.filter((w) => /Pullfrog|Mergify|CI|other/u.test(w));

const settings = (value: Record<string, string>) =>
  env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?")
    .bind(JSON.stringify(value), REPOSITORY)
    .run();

const review = (reviewer: string) =>
  env.DB.prepare(
    "INSERT INTO reviews (repository, pr, reviewer, reviewer_kind) VALUES (?, 1, ?, 'other')",
  )
    .bind(REPOSITORY, reviewer)
    .run();

describe("推奨するツール", () => {
  it("待つチェックが届いていれば、動作中と最後の時刻を出し、注意に出さない", async () => {
    const seen = await shown();
    expect(seen.tools).toEqual(
      ["Pullfrog", "Mergify", "CI"].map((name) => ({
        name,
        state: "running",
        at: NOW,
        note: null,
      })),
    );
    expect(about(seen)).toEqual([]);
  });

  it("レビューは届くのに合否のチェックが届かない Pullfrog を、動作中と出さない", async () => {
    await arrive(CI, TITLE, MERGIFY, ["pullfrog", "pullfrog"]);
    await review("pullfrog[bot]");
    const seen = await shown();
    expect(states(seen)).toEqual({ Pullfrog: "missing", Mergify: "running", CI: "running" });
    expect(noteOf(seen, "Pullfrog")).toMatch(/レビューは届いていますが.*pullfrog-approval/u);
    expect(about(seen)).toEqual([expect.stringMatching(/^Pullfrog: .*REVIEW_CHECK/u)]);
  });

  it("同じ名前のチェックでも、設定の App が付けたものでなければ数えない", async () => {
    await arrive(CI, MERGIFY, ["pullfrog-approval", "someone-else"]);
    expect(states(await shown())["Pullfrog"]).toBe("missing");
  });

  it("使わない設定のツールは、届いていなくても注意に出さない", async () => {
    await arrive(CI, TITLE);
    await settings({ REVIEW_CHECK: "none", MERGE_QUEUE_CHECK: "none" });
    const seen = await shown();
    expect(states(seen)).toEqual({ Pullfrog: "unused", Mergify: "unused", CI: "running" });
    expect(about(seen)).toEqual([]);
  });

  it.each([{}, { REVIEW_CHECK: "none" }])(
    "CI は、設定の名前が全部届くまで動作中と読まない（%o）",
    async (value) => {
      await arrive(CI);
      await settings(value);
      const seen = await shown();
      expect(states(seen)["CI"]).toBe("missing");
      expect(noteOf(seen, "CI")).toMatch(/（pr-title）$/u);
    },
  );

  it("本体の Worker の環境の値の設定も読み、台帳の行がそれに勝つ", async () => {
    const tools = { REVIEW_CHECK: "none", MERGE_QUEUE_CHECK: "none" };
    await env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
    )
      .bind(JSON.stringify({ tools }), NOW)
      .run();
    await settings({ REVIEW_CHECK: "other-app/verdict" });
    await arrive(CI, TITLE, ["verdict", "other-app"]);
    expect(states(await shown())).toEqual({
      "other-app": "running",
      Mergify: "unused",
      CI: "running",
    });
  });

  it("PR の記録が無ければ、確かめられないと 1 つの注意にまとめる", async () => {
    await clearPulls();
    const seen = await shown();
    expect(new Set(Object.values(states(seen)))).toEqual(new Set(["missing"]));
    expect(about(seen)).toEqual([expect.stringMatching(/^Pullfrog、Mergify、CI .*まだない/u)]);
  });

  it("直近の PR だけを読む（外したツールの昔の記録で、動作中と読まない）", async () => {
    await env.DB.batch(
      Array.from({ length: 20 }, (_, i) =>
        env.DB.prepare("INSERT INTO pull_requests (repository, pr) VALUES (?, ?)").bind(
          REPOSITORY,
          i + 2,
        ),
      ),
    );
    const seen = await shown();
    expect(states(seen)).toEqual({ Pullfrog: "missing", Mergify: "missing", CI: "missing" });
    expect(noteOf(seen, "Mergify")).toMatch(/直近の PR 20 件/u);
  });

  it("届いていないものがあれば、live への切り替えをいったん断り、読んだうえでの要求は通す", async () => {
    await arrive(CI, MERGIFY);
    const boss = await signIn("code-admin");
    const live = (confirmed: boolean) =>
      call(MODES, {
        ...boss,
        method: "PUT",
        body: { repository: REPOSITORY, mode: "live", confirmed },
      });
    const first = await live(false);
    expect(first.status).toBe(409);
    expect(((await first.json()) as Shown).warnings.join("\n")).toMatch(/Pullfrog: /u);
    expect((await live(true)).status).toBe(200);
  });
});
