/**
 * 管理画面の「配布の前後」（console/src/routes/deploys.tsx）
 */
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const DEPLOYS = "GET /api/accounts/acme/deploys";
const DAY = 24 * 60 * 60 * 1000;
/** 日本時間の 2031-01-10 12:00 */
const AT = Date.UTC(2031, 0, 10, 3);
const SHA = "a".repeat(40);

const comparisons = [
  {
    measure: "stopped",
    before: { hit: 1, total: 20 },
    after: { hit: 12, total: 20 },
    verdict: "up",
  },
  {
    measure: "minutes",
    before: { value: 58.4, total: 15 },
    after: { value: 130, total: 15 },
    verdict: "same",
  },
  {
    measure: "cost",
    before: { value: 4.95, total: 15 },
    after: { value: 2.9, total: 15 },
    verdict: "down",
  },
  {
    measure: "troubled",
    before: { hit: 0, total: 9 },
    after: { hit: 0, total: 0 },
    verdict: "few",
  },
];
const day = (at: number, over: Record<string, unknown> = {}) => ({
  from: at,
  to: at,
  deploys: [{ at, sha: SHA }],
  guides_changed: false,
  returned: false,
  before_sha: "b".repeat(40),
  others: 0,
  comparisons,
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  from: AT - 29 * DAY,
  until: AT + DAY,
  now: AT,
  window_days: 7,
  days: [],
  runs: [],
  pulls: [],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cellsOf = async (name: string) =>
  within(await screen.findByRole("row", { name: new RegExp(`^${name}`, "u") }))
    .getAllByRole("cell")
    .map((cell) => cell.textContent);

describe("配布の前後", () => {
  it("前後の数と、差があるかを言葉で出し、差分へのリンクを付ける", async () => {
    adminApi().on(DEPLOYS, answer({ days: [day(AT - 3 * DAY, { others: 2 })] }));
    await openAt("/deploys");
    expect(await cellsOf("止まった回")).toEqual(["1 回20 回中", "12 回20 回中", "増えた"]);
    expect(await cellsOf("1 回の所要時間")).toEqual([
      "58 分15 回",
      "2.2 時間15 回",
      "差があるとは言えない",
    ]);
    expect(await cellsOf("1 回の費用")).toEqual(["$4.9515 回", "$2.9015 回", "減った"]);
    expect(await cellsOf("問題のあった PR")).toEqual(["0 件9 件中", "—記録なし", "記録が足りない"]);
    expect(screen.getByText("まだ 3 日分")).toBeTruthy();
    expect(screen.getByText(/ほかにも 2 回配っています/u)).toBeTruthy();
    expect(screen.getByRole("link", { name: "入った PR と差分" }).getAttribute("href")).toContain(
      `/compare/${"b".repeat(40)}...${SHA}`,
    );
  });

  it("新しい日を最初に出し、一覧でも丸でも選び替えられる", async () => {
    adminApi().on(
      DEPLOYS,
      answer({
        days: [
          day(AT - DAY, { returned: true }),
          day(AT - 9 * DAY, {
            guides_changed: true,
            deploys: [
              { at: AT - 9 * DAY - 60_000, sha: null },
              { at: AT - 9 * DAY, sha: null },
            ],
          }),
        ],
      }),
    );
    await openAt("/deploys");
    expect(await screen.findByRole("heading", { name: "1/9 の配布の前後" })).toBeTruthy();
    // 戻した配布では、差分の向きが逆になる
    expect(screen.getByRole("link", { name: "commit aaaaaaa" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^1\/1.*2 回.*手順書も変わった/u }));
    expect(screen.getByRole("heading", { name: "1/1 の配布の前後" })).toBeTruthy();
    expect(screen.getByText("11:59・12:00")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /commit|差分/u })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "1/9 の配布" }));
    expect(screen.getByRole("heading", { name: "1/9 の配布の前後" })).toBeTruthy();
  });

  it("前の配布と commit が同じなら、比較ではなく commit へのリンクにする", async () => {
    adminApi().on(DEPLOYS, answer({ days: [day(AT, { before_sha: SHA })] }));
    await openAt("/deploys");
    const link = await screen.findByRole("link", { name: "commit aaaaaaa" });
    expect(link.getAttribute("href")).toContain(`/commit/${SHA}`);
  });

  it("グラフの中身を、文でも伝える", async () => {
    adminApi().on(
      DEPLOYS,
      answer({
        runs: [
          { at: AT, stopped: true, minutes: null, cost: null },
          { at: AT, stopped: false, minutes: 40, cost: 3 },
        ],
      }),
    );
    await openAt("/deploys");
    expect(
      await screen.findByRole("img", { name: "自動の回: 2 回のうち、止まったもの 1 回" }),
    ).toBeTruthy();
    expect(screen.getByText("1/10 12:00 40 分")).toBeTruthy();
    expect(screen.getByText("1/10 12:00 $3.00")).toBeTruthy();
    expect(screen.getAllByText("この 30 日の記録はありません")).toHaveLength(1);
    expect(screen.getByText(/配布の記録はまだありません/u)).toBeTruthy();
  });

  it("読めないことを伝える", async () => {
    adminApi().on(DEPLOYS, { error: "読めません" }, 500);
    await openAt("/deploys");
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});
