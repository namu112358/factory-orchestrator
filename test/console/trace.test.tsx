/**
 * 管理画面の「PR のトレース」（console/src/routes/trace.tsx）
 */
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const START = 1_800_000_000_000;
const span = (kind: string, minutes: [number, number], over: object = {}) => ({
  id: `${kind}:${minutes[0]}`,
  parent_id: null,
  kind,
  name: "demo",
  start: START + minutes[0] * 60_000,
  end: START + minutes[1] * 60_000,
  result: null,
  ...over,
});
const agent = (role: string, minutes: [number, number], over: object = {}) =>
  span("agent", minutes, { role, cost_estimate: null, ...over });
const run = (basis: object[] | null) => span("run", [0, 20], { cost_basis: basis });
/** レビュー役に差し戻された PR */
const SPANS = [
  run(null),
  agent("main", [0, 20]),
  agent("review", [5, 8], { result: "rejected" }),
  agent("unknown", [9, 10]),
  span("local_check", [12, 13], { result: "success" }),
  span("check", [15, 90], { start: null, result: "failure" }),
];
const UNKNOWN = agent("unknown", [1, 2], { name: "unknown-subagent" });

const open = async (over: object = {}) => {
  const trace = { repository: "Acme/app", pr: 7, cost_usd: 2.5, dropped_spans: 0, spans: SPANS };
  const path = "GET /api/accounts/acme/trace?repository=Acme%2Fapp&pr=7";
  adminApi().on(path, { ...trace, ...over });
  await openAt("/trace?pr=7");
  await screen.findByText("スパン");
};
const figure = (title: string) => screen.getByText(title).nextElementSibling?.textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PR のトレース", () => {
  it("PR へのリンクと、時間・数・費用を出す", async () => {
    await open();
    const link = screen.getByRole("link", { name: "#7 Acme/app" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/pull/7");
    expect(figure("所要の時間")).toBe("1 時間 30 分");
    expect(figure("スパン")).toBe("6");
    expect(figure("別のエージェント")).toBe("2");
    expect(figure("失敗と突き返し")).toBe("2");
    expect(figure("費用")).toBe("$2.50");
  });

  it.each([
    ["どれのものか分からない呼び出しは、1 つのエージェントと数えない", [...SPANS, UNKNOWN], "2"],
    ["それしか無ければ、数は分からない", [agent("main", [0, 1]), UNKNOWN], "記録なし"],
    ["エージェントの記録が無ければ、いなかったと見せない", [span("push", [0, 0])], "記録なし"],
    ["本体だけなら 0", [agent("main", [0, 1])], "0"],
  ])("別のエージェントの数: %s", async (_when, spans, shown) => {
    await open({ spans });
    expect(figure("別のエージェント")).toBe(shown);
  });

  it("費用と時刻の記録が無ければ、0 に見せない", async () => {
    await open({ cost_usd: null, spans: [span("check", [0, 0], { start: null, end: null })] });
    expect(figure("費用")).toBe("記録なし");
    expect(figure("所要の時間")).toBe("記録なし");
  });

  it.each([
    ["時刻だけで結んだ費用が入っていれば", [run([{ basis: "time-only", cost_usd: 1 }])], true],
    ["サブエージェントに時刻で結べば", [agent("unknown", [0, 1], { cost_estimate: "time" })], true],
    ["名指しだけなら", [run([{ basis: "named", cost_usd: 1 }])], false],
    ["推定の分に額が無ければ", [run([{ basis: "later-work", cost_usd: null }])], false],
  ])("費用が推定を含むか: %s %s", async (_when, spans, estimated) => {
    await open({ spans });
    expect(screen.queryByText("費用（推定を含む）") !== null).toBe(estimated);
  });

  it("上限で省いた分があれば、数に入っていないと出す", async () => {
    await open({ dropped_spans: 12 });
    expect(screen.getByText(/12 件省いています/u)).toBeTruthy();
  });

  it("見られないリポジトリの名指しは、ほかのリポジトリに替えずに、API の断りを出す", async () => {
    const path = "GET /api/accounts/acme/trace?repository=Acme%2Fgone&pr=7";
    adminApi().on(path, { error: "見ていません" }, 400);
    await openAt("/trace?repository=Acme/gone&pr=7");
    expect(await screen.findByText("見ていません")).toBeTruthy();
    cleanup();
    await openAt("/trace?pr=0");
    expect(await screen.findByText(/番号を、URL に付けて/u)).toBeTruthy();
  });
});
