/**
 * 管理画面の「今の状況」（console/src/routes/status.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const STATUS = "GET /api/accounts/acme/status";
const issue = (over: Record<string, unknown> = {}) => ({
  issue: 7,
  title: "書き出しを直す",
  since: null,
  place: "person",
  state: "問いへの答え待ち",
  reasons: ["確かめることがあって止まった"],
  todo: "コメントで答える",
  people: ["dev-a"],
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  repositories: [
    {
      repository: "Acme/app",
      mode: "live",
      read_at: Date.now(),
      last_fired_at: null,
      issues: [issue()],
      ...over,
    },
  ],
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("今の状況", () => {
  it("人の番の Issue に、理由と、だれが何をするかを出す", async () => {
    adminApi().on(STATUS, answer());
    await openAt("/status");
    const mine = within(await screen.findByRole("region", { name: "人の番" }));
    const link = mine.getByRole("link", { name: "#7 書き出しを直す" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/issues/7");
    expect(mine.getByText("確かめることがあって止まった")).toBeTruthy();
    expect(mine.getByText("次（dev-a）: コメントで答える")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "自動で進行中" })).toBeNull();
    expect(screen.queryByText(/古い可能性/u)).toBeNull();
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

  it("止めたリポジトリから、切り替える画面へ 1 回で移れる", async () => {
    const api = adminApi().on(STATUS, answer());
    await openAt("/status");
    await screen.findByText(/最後の自動の起動/u);
    expect(screen.queryByRole("link", { name: /切り替える/u })).toBeNull();
    cleanup();
    api.on(STATUS, answer({ mode: "paused" }));
    const router = await openAt("/status");
    await userEvent.click(await screen.findByRole("link", { name: /切り替える/u }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it("読めなければ理由を出す", async () => {
    adminApi().on(STATUS, { error: "読めません" }, 500);
    await openAt("/status");
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});
