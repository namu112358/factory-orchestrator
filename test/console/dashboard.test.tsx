/**
 * 管理画面のダッシュボード（console/src/routes/dashboard.tsx）
 */
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const DASHBOARD = "GET /api/accounts/acme/dashboard";
const DAY = 24 * 60 * 60 * 1000;
/** 日本時間の 2031-01-11 0:00 */
const UNTIL = Date.UTC(2031, 0, 10, 15);
const NOW = UNTIL - DAY / 2;

const pull = (over: Record<string, unknown> = {}) => ({
  repository: "acme/app",
  at: UNTIL - DAY,
  auto: true,
  unattended: false,
  lead: 30,
  review_failed: 0,
  sonar_failed: 0,
  returned: 0,
  troubled: false,
  ...over,
});
/** 3 日前の、1 日に 2 回の配布 */
const START = UNTIL - 3 * DAY;
const DEPLOYED = {
  start: START,
  from: START + 60_000,
  to: START + 120_000,
  deploys: [60_000, 120_000].map((after) => ({ at: START + after, sha: null })),
};
const answer = (over: Record<string, unknown> = {}) => ({
  until: UNTIL,
  now: NOW,
  days: [],
  pulls: [pull()],
  works: [],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tile = async (title: string): Promise<string> =>
  (await screen.findByRole("heading", { level: 2, name: title })).closest(
    "[data-slot=card-content]",
  )?.textContent ?? "";

describe("ダッシュボード", () => {
  it("3 つの数字を、前の同じ長さの期間と並べ、作るところから無人の PR を分ける", async () => {
    const pulls = [
      pull({ unattended: true }),
      pull({ lead: 270, review_failed: 2, sonar_failed: 1, returned: 2 }),
      pull({ auto: false, lead: null }),
      pull({ at: UNTIL - 8 * DAY, auto: false, lead: 60 }),
    ];
    adminApi().on(DASHBOARD, answer({ pulls }));
    await openAt("/dashboard");
    expect(await tile("自動マージ率")).toBe(
      "自動マージ率67%3 件のうち 2 件。うち、作るところから無人は 1 件前の 7 日は 0%",
    );
    expect(await tile("着手からマージまで")).toBe(
      "着手からマージまで2.5 時間平均。真ん中の値は 2.5 時間前の 7 日は 1.0 時間",
    );
    expect(await tile("PR の突き返し")).toBe(
      "PR の突き返し0.67 回1 件の平均。Pullfrog 2・SonarQube 1前の 7 日は 0.00 回",
    );
  });

  it("期間を替えると数え直し、前の期間に無ければ、記録なしと出す", async () => {
    adminApi().on(DASHBOARD, answer({ pulls: [pull(), pull({ at: UNTIL - 20 * DAY })] }));
    await openAt("/dashboard");
    expect(await tile("自動マージ率")).toContain("1 件のうち 1 件");
    fireEvent.click(screen.getByRole("button", { name: "30 日" }));
    expect(await tile("自動マージ率")).toContain("2 件のうち 2 件");
    expect(await tile("自動マージ率")).toContain("前の 30 日は記録なし");
  });

  it("配布の印を押すと、前後の数字を並べ、もう一度押すと閉じる", async () => {
    const pulls = [
      pull({ at: START - DAY, auto: false }),
      // 配布の間のものは、前にも後にも入れない
      pull({ at: START + 90_000 }),
      pull(),
      pull(),
    ];
    adminApi().on(DASHBOARD, answer({ days: [DEPLOYED], pulls }));
    await openAt("/dashboard");
    const mark = await screen.findByRole("button", { name: "1/8 の配布" });
    fireEvent.click(mark);
    const row = screen.getByRole("row", { name: /^自動マージ率/u });
    expect(
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["0%", "100%"]);
    expect(screen.getByText("まだ 2 日分")).toBeTruthy();
    fireEvent.click(mark);
    expect(screen.queryByText("1/8 の配布の前後")).toBeNull();
    fireEvent.click(mark);
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(screen.queryByText("1/8 の配布の前後")).toBeNull();
  });

  it("配布が無い月は、印の行を出さず、ほかはそのまま出す", async () => {
    adminApi().on(DASHBOARD, answer());
    await openAt("/dashboard");
    expect(await screen.findByRole("img", { name: "マージした PR" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "配布" })).toBeNull();
  });

  it("リポジトリが 2 つ以上あれば、1 つに絞れる", async () => {
    adminApi().on(DASHBOARD, answer({ pulls: [pull(), pull({ repository: "acme/web" })] }));
    await openAt("/dashboard");
    fireEvent.change(await screen.findByRole("combobox", { name: "リポジトリ" }), {
      target: { value: "acme/web" },
    });
    expect(await tile("自動マージ率")).toContain("1 件のうち 1 件");
  });

  it("人と進めた作業の費用を、種類ごとに高い順で出し、記録が無いものを 0 と出さない", async () => {
    const work = (kind: string | null, title: string, cost: number | null, over = {}) => ({
      repository: "acme/app",
      kind,
      title,
      pr: null,
      at: UNTIL - DAY,
      cost,
      ...over,
    });
    const works = [
      work("survey", "調べる", 1),
      work("build", "作る", 2, { pr: 7 }),
      work("build", "作る", 3, { pr: 7, at: UNTIL - 2 * DAY }),
      work("build", "記録の無い作業", null),
      work("fix", "直す", null),
      work(null, "題だけ", 0.5),
      work("talk", "前の話", 9, { at: UNTIL - 8 * DAY }),
    ];
    adminApi().on(DASHBOARD, answer({ pulls: [], works }));
    await openAt("/dashboard");
    expect(await tile("人と進めた作業の費用")).toContain("$6.50");
    const kinds = screen.getAllByRole("group").map((group) => group.textContent);
    expect(kinds.slice(1, 5)).toEqual([
      "実装 2 件（うち記録なし 1 件）$5.00作る #7$5.00記録の無い作業記録なし",
      "調査 1 件$1.00調べる$1.00",
      "種類なし 1 件$0.50題だけ$0.50",
      "直し 1 件記録なし直す記録なし",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "30 日" }));
    expect(await tile("人と進めた作業の費用")).toContain("$15.50");
  });

  it("人と進めた作業の記録が無い期間は、0 と出さない", async () => {
    adminApi().on(DASHBOARD, answer());
    await openAt("/dashboard");
    expect(await screen.findByText("この期間の記録はありません。")).toBeTruthy();
    expect(await tile("人と進めた作業の費用")).toContain("—");
  });

  it("記録がまだ無い・読めないことを伝える", async () => {
    const api = adminApi().on(DASHBOARD, answer({ pulls: [] }));
    await openAt("/dashboard");
    expect(await screen.findByText(/マージした PR の記録がまだありません/u)).toBeTruthy();
    cleanup();
    api.on(DASHBOARD, { error: "読めません" }, 500);
    await openAt("/dashboard");
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});
