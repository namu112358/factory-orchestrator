/**
 * ダッシュボードの「PR ごとの費用と結果」（console/src/components/pull-results.tsx）
 */
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const RESULTS = "GET /api/accounts/acme/results";
const summary = (over: Record<string, unknown> = {}) => ({
  merged: 0,
  costed: 0,
  partial: 0,
  average_usd: null,
  fix_runs: 0,
  reverted: 0,
  caused_fix: 0,
  unsettled: 0,
  ...over,
});
const pull = (over: Record<string, unknown> = {}) => ({
  pr: 7,
  issue: null,
  merged_at: 1_800_000_000_000,
  driver: "auto",
  job: "implement",
  risk: null,
  effort: null,
  cost_usd: null,
  tokens: null,
  cached_tokens: null,
  missing_runs: 0,
  fix_runs: 0,
  reverted: false,
  caused_fix: false,
  settled: true,
  ...over,
});
const answer = (over: Record<string, unknown> = {}) => ({
  days: 30,
  repositories: [
    {
      repository: "Acme/app",
      summary: { auto: summary(), other: summary({ fix_runs: null }) },
      pulls: [],
      ...over,
    },
  ],
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cellsOf = async (name: string) => {
  const row = await screen.findByRole("row", { name: new RegExp(`^${name}`, "u") });
  return within(row)
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
};

/** 開くまで、費用の記録は読まない */
async function openResults(api: ReturnType<typeof adminApi>): Promise<void> {
  api.on("GET /api/accounts/acme/dashboard", { until: 1, now: 0, days: [], pulls: [], works: [] });
  await openAt("/dashboard");
  fireEvent.click(await screen.findByText("PR ごとの費用と結果"));
}

describe("PR ごとの費用と結果", () => {
  it("自動と人の数を並べ、記録の無い費用を 0 と見せない", async () => {
    const auto = summary({ merged: 3, costed: 2, partial: 1, average_usd: 3.456, fix_runs: 2 });
    const other = summary({ merged: 4, unsettled: 2, fix_runs: null });
    await openResults(
      adminApi().on(RESULTS, answer({ summary: { auto, other }, pulls: [pull()] })),
    );
    expect(await cellsOf("マージした PR")).toEqual([
      "3 件",
      "4 件うち 2 件は 14 日たっておらず、結果はまだ変わりうる",
    ]);
    expect(await cellsOf("1 件あたりの費用")).toEqual([
      "$3.46 以上記録のある 2 / 3 件の平均",
      "記録なし",
    ]);
    expect(await cellsOf("直しの回")).toEqual(["2 回", "—"]);
  });

  it("戻された・直しを生んだ PR だけを、開かなくても見える所に出す", async () => {
    const api = adminApi().on(
      RESULTS,
      answer({
        pulls: [
          pull({ pr: 1 }),
          pull({
            pr: 2,
            reverted: true,
            cost_usd: 1.5,
            tokens: 12_300,
            cached_tokens: 45_600_000,
            missing_runs: 1,
            issue: 9,
          }),
          pull({ pr: 3, caused_fix: true }),
        ],
      }),
    );
    await openResults(api);
    const region = await screen.findByRole("region", { name: "戻された・直しを生んだ PR" });
    const [first, second, ...rest] = within(region).getAllByRole("listitem");
    expect(rest).toEqual([]);
    expect(first?.textContent).toContain("#2自動戻された");
    expect(first?.textContent).toContain("$1.50 以上");
    expect(first?.textContent).toContain("1.23万 トークン");
    expect(first?.textContent).toContain("うちキャッシュ 4560万");
    expect(second?.textContent).toContain("#3自動直しを生んだ");
    expect(second?.textContent).toContain("費用の記録なし");
    expect(within(region).getByRole("link", { name: "#9" }).getAttribute("href")).toBe(
      "https://github.com/Acme/app/issues/9",
    );
    expect(screen.getByText("すべての PR（3 件）")).toBeTruthy();
  });

  it("マージした PR が無い・読めないことを伝える", async () => {
    const api = adminApi().on(RESULTS, answer());
    await openResults(api);
    expect(await screen.findByText("この期間にマージした PR はありません。")).toBeTruthy();
    cleanup();
    api.on(RESULTS, { error: "読めません" }, 500);
    await openResults(api);
    expect(await screen.findByText("読めません")).toBeTruthy();
  });
});
