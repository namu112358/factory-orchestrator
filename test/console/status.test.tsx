/**
 * 管理画面の「Issue の状況」（console/src/routes/status.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatShortTime } from "../../console/src/lib/words.ts";
import { adminApi, MODES, modesAnswer, openAt, repository } from "./support.tsx";

const STATUS = "GET /api/accounts/acme/status";
const issue = (over: Record<string, unknown> = {}) => ({
  issue: 7,
  title: "書き出しを直す",
  pr: null,
  since: null,
  place: "person",
  state: "問いへの答え待ち",
  reasons: ["確かめることがあって止まった"],
  todo: "コメントで答える",
  people: ["dev-a"],
  retry_at: null,
  slot: null,
  owner: null,
  waits_slot: null,
  hold: null,
  overlap_with: [],
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  repositories: [
    {
      repository: "Acme/app",
      mode: "live",
      read_at: Date.now(),
      last_fired_at: null,
      stopped_until: null,
      issues: [issue()],
      ...over,
    },
  ],
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Issue の状況", () => {
  it("人の番の Issue に、理由と、だれが何をするかを出す", async () => {
    adminApi().on(STATUS, answer());
    await openAt("/status");
    const mine = within(await screen.findByRole("region", { name: "人の番" }));
    const link = mine.getByRole("link", { name: "#7 書き出しを直す" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/issues/7");
    const reason = mine.getByText("確かめることがあって止まった").closest("details");
    expect(reason?.open).toBe(false);
    await userEvent.click(mine.getByText("理由"));
    expect(reason?.open).toBe(true);
    expect(mine.getByText("次（dev-a）: コメントで答える")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "自動で進行中" })).toBeNull();
    expect(screen.queryByText(/古い可能性/u)).toBeNull();
  });

  it("PR のある Issue から、その PR のトレースを開ける", async () => {
    const manual = issue({ issue: 9, title: "手で進める", place: "manual", pr: 31 });
    adminApi().on(STATUS, answer({ issues: [issue({ pr: 30 }), manual, issue({ issue: 8 })] }));
    await openAt("/status");
    const link = await screen.findByRole("link", { name: "PR #30 のトレース" });
    expect(link.getAttribute("href")).toBe("/trace?repository=Acme%2Fapp&pr=30");
    expect(screen.getAllByText(/のトレース$/u)).toHaveLength(2);
  });

  it("必須の検査を動かし直している Issue に、次の時刻を出す", async () => {
    const at = Date.UTC(2026, 11, 27, 1, 0);
    adminApi().on(
      STATUS,
      answer({ issues: [issue({ place: "running", todo: null, retry_at: at })] }),
    );
    await openAt("/status");
    const running = within(await screen.findByRole("region", { name: "自動で進行中" }));
    expect(running.getByText(/次の動かし直し: .*ごろ/u)).toBeTruthy();
    // 人がすることが無ければ、理由を畳まずに出す
    expect(running.getByText("確かめることがあって止まった").closest("details")).toBeNull();
  });

  it("日時は、今年のものだけ年を省く", async () => {
    const year = new Date().getFullYear();
    const at = (y: number) => new Date(y, 0, 2, 3, 4).getTime();
    adminApi().on(
      STATUS,
      answer({ issues: [issue({ since: at(year) }), issue({ issue: 8, since: at(year - 1) })] }),
    );
    await openAt("/status");
    expect(await screen.findByText("1/2 3:04 から")).toBeTruthy();
    expect(screen.getByText(`${year - 1}/01/02 3:04 から`)).toBeTruthy();
  });

  it("自動に回っていない Issue は、先に片付ける理由ごとに、多い順でまとめる", async () => {
    const manual = (n: number, reasons: string[]) =>
      issue({ issue: n, title: `題 ${n}`, place: "manual", reasons, todo: "頼む" });
    adminApi().on(
      STATUS,
      answer({
        issues: [
          manual(1, ["優先度が無い"]),
          manual(2, ["印がある", "危険"]),
          manual(3, ["印がある"]),
        ],
      }),
    );
    await openAt("/status");
    const region = await screen.findByRole("region", { name: "自動に回っていない" });
    const groups = within(region).getAllByRole("group");
    expect(groups.map((g) => g.querySelector("summary")?.textContent)).toEqual([
      "2 件　印がある次: 頼む",
      "1 件　優先度が無い次: 頼む",
    ]);
    await userEvent.click(within(region).getByText(/印がある/u));
    expect(within(region).getByText("ほかの理由: 危険")).toBeTruthy();
  });

  it("読み取りが止まっている・まだ無いことを伝える", async () => {
    const api = adminApi().on(STATUS, answer({ read_at: Date.now() - 3 * 60 * 60 * 1000 }));
    await openAt("/status");
    expect(await screen.findByText(/毎時の読み取りが止まっています/u)).toBeTruthy();
    cleanup();
    api.on(STATUS, answer({ read_at: null, issues: [] }));
    await openAt("/status");
    expect(await screen.findByText(/まだ読み取っていません/u)).toBeTruthy();
  });

  it("見直しが全部止まっている間だけ、理由と動き出す見込みの時刻を出す", async () => {
    const soon = Date.now() + 20 * 60_000;
    const api = adminApi().on(STATUS, answer({ stopped_until: soon }));
    await openAt("/status");
    const shown = await screen.findByText(/見直しが止まっています/u);
    expect(shown.textContent).toContain("GitHub の読みの上限");
    expect(shown.textContent).toContain(`${formatShortTime(soon)} ごろに動き出す`);
    for (const over of [
      { stopped_until: null },
      { stopped_until: Date.now() - 1 },
      { stopped_until: soon, mode: "paused" },
    ]) {
      cleanup();
      api.on(STATUS, answer(over));
      await openAt("/status");
      await screen.findByRole("region", { name: "人の番" });
      expect(screen.queryByText(/見直しが止まっています/u), JSON.stringify(over)).toBeNull();
    }
  });

  it("わざと止めたリポジトリは、読み取りの故障と見せない", async () => {
    const old = Date.now() - 3 * 60 * 60 * 1000;
    const api = adminApi().on(STATUS, answer({ mode: "paused", read_at: old }));
    await openAt("/status");
    expect(await screen.findByText(/止める前のものです/u)).toBeTruthy();
    expect(screen.queryByText(/毎時の読み取りが止まっています/u)).toBeNull();
    cleanup();
    api.on(STATUS, answer({ mode: "paused", read_at: null, issues: [] }));
    await openAt("/status");
    expect(await screen.findByText(/止めているので、読み取りません/u)).toBeTruthy();
  });

  describe("動かし方を切り替えて、すぐ戻る", () => {
    const apiIn = (mode: "paused" | "shadow") =>
      adminApi()
        .on(STATUS, answer({ mode }))
        .on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode })] }))
        .on(`PUT ${MODES}`, { ok: true });
    /** 「動かし方と枠」で「shadow」にして、「Issue の状況」に戻る。戻った後の答えは after が返す */
    const switchAndReturn = async (after: () => void) => {
      await userEvent.click(await screen.findByRole("link", { name: "動かし方と枠" }));
      const shadow = await screen.findByRole("button", { name: "shadow" });
      after();
      await userEvent.click(shadow);
      await waitFor(() => expect(shadow.getAttribute("aria-pressed")).toBe("true"));
      await userEvent.click(screen.getByRole("link", { name: "Issue の状況" }));
    };

    it("読み直しが遅くても、切り替える前の姿を出さない", async () => {
      apiIn("paused");
      await openAt("/status");
      expect(await screen.findByText("stop")).toBeTruthy();
      await switchAndReturn(() => apiIn("shadow").hang(STATUS));
      expect(await screen.findByText("読み込んでいます…")).toBeTruthy();
      expect(screen.queryByText("stop")).toBeNull();
    });

    it("切り替えが届かなかったときは、読めていた中身を残し、いつの内容かを添える", async () => {
      const api = apiIn("paused");
      await openAt("/status");
      expect(await screen.findByText("stop")).toBeTruthy();
      await userEvent.click(screen.getByRole("link", { name: "動かし方と枠" }));
      const shadow = await screen.findByRole("button", { name: "shadow" });
      api.expireAccess();
      await userEvent.click(shadow);
      await screen.findByText(/に読み込んだ内容です/u);
      await userEvent.click(screen.getByRole("link", { name: "Issue の状況" }));
      expect(await screen.findByText("stop")).toBeTruthy();
      expect(await screen.findByText(/に読み込んだ内容です/u)).toBeTruthy();
    });

    it("最初の読み込みが終わる前に切り替えても、読み直して切り替えた後の姿を出す", async () => {
      apiIn("paused").hang(STATUS);
      await openAt("/status");
      await switchAndReturn(() => apiIn("shadow"));
      expect(await screen.findByText("shadow")).toBeTruthy();
    });
  });

  it("読めなければ理由を出す", async () => {
    adminApi().on(STATUS, { error: "読めません" }, 500);
    await openAt("/status");
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});
