/**
 * 管理画面の「PR のトレース」（console/src/routes/trace.tsx）
 */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
const span = (id: string, kind: string, minutes: [number, number], over: object = {}) => ({
  id,
  parent_id: null,
  kind,
  name: id,
  start: START + minutes[0] * MINUTE,
  end: START + minutes[1] * MINUTE,
  result: null,
  ...over,
});
const agent = (id: string, role: string, minutes: [number, number], over: object = {}) =>
  span(id, "agent", minutes, { parent_id: "main", role, cost_estimate: null, ...over });

/** レビュー役に差し戻された PR */
const SPANS = [
  span("run", "run", [0, 20], { name: "implement", result: "success", cost_basis: null }),
  agent("main", "main", [0, 20], { parent_id: "run" }),
  span("call", "ai_call", [0, 1], { parent_id: "main", name: "demo-model" }),
  span("edit", "tool", [1, 2], { parent_id: "main", name: "Edit", result: "failure" }),
  agent("review", "review", [5, 8], { result: "rejected" }),
  agent("other", "unknown", [9, 10]),
  span("lint", "local_check", [12, 13], { result: "success" }),
  span("check", "check", [15, 90], { parent_id: "gone", result: "failure" }),
];
const trace = (over: object = {}) => ({
  repository: "Acme/app",
  pr: 7,
  cost_usd: 2.5,
  dropped_spans: 0,
  spans: SPANS,
  ...over,
});

const open = async (over: object = {}) => {
  adminApi().on("GET /api/accounts/acme/trace?repository=Acme%2Fapp&pr=7", trace(over));
  await openAt("/trace?pr=7");
  return within(await screen.findByRole("treegrid", { name: "スパン" }));
};
const names = () =>
  [...document.querySelectorAll("tbody tr")].map((row) => row.querySelector("p")?.textContent);
const figure = (title: string) => screen.getByText(title).nextElementSibling?.textContent;
const CALLS = "AI の呼び出しと道具 2 件";
const FOLDED = ["実装", "本体", CALLS, "サブエージェント 1", "サブエージェント 2", "lint", "check"];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PR のトレース", () => {
  it("種類と結果を、色と文字の両方で分け、AI の呼び出しと道具は畳んでおく", async () => {
    const tree = await open();
    expect(names()).toEqual(FOLDED);
    const row = (name: RegExp) => tree.getByRole("row", { name });
    const looks = [/^本体/u, /^サブエージェント 1/u, /^lint/u, /^check/u].map(
      (name) => /text-trace-\S+/u.exec(row(name).innerHTML)?.[0],
    );
    expect(new Set(looks).size).toBe(4);
    expect(row(/^サブエージェント 1/u).textContent).toMatch(/レビュー突き返し.*3 分$/u);
    expect(row(/^サブエージェント 2/u).textContent).toContain("役目は記録なし");
    expect(row(/^lint/u).textContent).toContain("ローカルの検査成功");
    expect(row(/^check/u).textContent).toMatch(/GitHub のチェック失敗.*1 時間 15 分$/u);
    expect(row(/^AI の呼び出し/u).textContent).toContain("失敗");
  });

  it("上の帯に、PR へのリンクと、時間・数・費用を出す", async () => {
    await open();
    const link = screen.getByRole("link", { name: "#7 Acme/app" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/pull/7");
    expect(figure("所要の時間")).toBe("1 時間 30 分");
    expect(figure("スパン")).toBe("8");
    expect(figure("別のエージェント")).toBe("2");
    expect(figure("失敗と突き返し")).toBe("3");
    expect(figure("費用")).toBe("$2.50");
  });

  it("押すと開け閉めでき、閉じた行の下は隠れる", async () => {
    const tree = await open();
    await userEvent.click(tree.getByText(CALLS));
    expect(names().slice(2, 5)).toEqual([CALLS, "demo-model", "Edit"]);
    await userEvent.click(tree.getByText("本体"));
    expect(names()).toEqual(["実装", "本体", "lint", "check"]);
  });

  it("キーボードだけで、行を移り、開け閉めできる", async () => {
    await open();
    const now = () => document.activeElement?.querySelector("p")?.textContent;
    const first = document.querySelector<HTMLElement>("tbody tr");
    first?.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(now()).toBe(CALLS);
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(now()).toBe("demo-model");
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(names()).toEqual(FOLDED);
    await userEvent.keyboard("{End}{ArrowDown}");
    expect(now()).toBe("check");
    await userEvent.keyboard("{Home}{ArrowUp}{ArrowLeft}");
    expect(names()).toEqual(["実装", "lint", "check"]);
    expect(first?.ariaExpanded ?? first?.getAttribute("aria-expanded")).toBe("false");
  });

  it("費用の記録が無ければ 0 ドルに見せず、時刻だけで結んだ費用は推定と、省いた分は省いたと出す", async () => {
    await open({ cost_usd: null });
    expect(figure("費用")).toBe("記録なし");
    cleanup();
    const attended = { cost_basis: [{ basis: "named" }, { basis: "time-only" }] };
    await open({ spans: [span("s", "run", [0, 1], attended)], dropped_spans: 12 });
    expect(figure("費用（推定を含む）")).toBe("$2.50");
    expect(names()).toEqual(["人と進めたセッション"]);
    expect(screen.getByText(/12 件省いています/u)).toBeTruthy();
  });

  it("時刻の記録が欠けたスパンも、推測の時間を出さずに並べる", async () => {
    await open({
      spans: [
        span("a", "check", [0, 5], { start: null }),
        span("b", "queue", [1, 2], { end: null }),
      ],
    });
    expect(screen.getByText("始まりの記録なし")).toBeTruthy();
    expect(screen.getByText("終わりの記録なし")).toBeTruthy();
  });

  it("見られないリポジトリの名指しは、ほかのリポジトリに替えずに、API の断りを出す", async () => {
    adminApi().on(
      "GET /api/accounts/acme/trace?repository=Acme%2Fgone&pr=7",
      { error: "見ていません" },
      400,
    );
    await openAt("/trace?repository=Acme/gone&pr=7");
    expect(await screen.findByText("見ていません")).toBeTruthy();
    cleanup();
    await openAt("/trace?pr=0");
    expect(await screen.findByText(/番号を、URL に付けて/u)).toBeTruthy();
  });
});
