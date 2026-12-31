/**
 * 管理画面の「PR のトレース」（console/src/routes/trace.tsx）
 */
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
const NO_COST = { cost_usd: null, cost_estimate: null, ai_calls: 0, tool_calls: 0 };
const agent = (role: string, minutes: [number, number], over: object = {}) =>
  span("agent", minutes, { role, model: null, ...NO_COST, ...over });
const run = (basis: object[] | null) => span("run", [0, 20], { cost_basis: basis });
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
  const trace = {
    repository: "Acme/app",
    pr: 7,
    title: null,
    cost_usd: 2.5,
    dropped_spans: 0,
    spans: SPANS,
  };
  const path = "GET /api/accounts/acme/trace?repository=Acme%2Fapp&pr=7";
  const api = adminApi().on(path, { ...trace, ...over });
  await openAt("/trace?pr=7");
  await screen.findByText("スパン");
  return { api, path };
};
const figure = (title: string) => screen.getByText(title).nextElementSibling?.textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

  it("題があれば、題を PR へのリンクにし、番号とリポジトリの名前も出す", async () => {
    await open({ title: "demo の題" });
    const link = screen.getByRole("link", { name: "#7 demo の題" });
    expect(link.getAttribute("href")).toBe("https://github.com/Acme/app/pull/7");
    expect(screen.getByText(/^Acme\/app ・ .+ から$/u)).toBeTruthy();
    expect(screen.queryByText(/題の記録がありません/u)).toBeNull();
  });

  it("題の記録が無ければ、番号とリポジトリの名前を出し、無いと分かる", async () => {
    await open();
    expect(screen.getByRole("link", { name: "#7 Acme/app" })).toBeTruthy();
    expect(screen.getByText(/題の記録がありません/u)).toBeTruthy();
  });

  it("読み直しに失敗したら、前の数字を残したまま、失敗を出す", async () => {
    const { api, path } = await open();
    api.on(path, { error: "読めませんでした" }, 500);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    window.dispatchEvent(new Event("visibilitychange"));
    expect(await screen.findByText("読めませんでした")).toBeTruthy();
    expect(figure("費用")).toBe("$2.50");
    expect(figure("スパン")).toBe("6");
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

  it("費用と時刻の記録が無ければ 0 に見せず、上限で省いた分は、数に入っていないと出す", async () => {
    const spans = [span("check", [0, 0], { start: null, end: null })];
    await open({ cost_usd: null, spans, dropped_spans: 12 });
    expect(screen.getByText(/12 件省いています。.*まとめた行の件数と時間には/u)).toBeTruthy();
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

const child = (parent: string, made: object) => ({ ...made, parent_id: parent });
/** 本体が 2 つのサブエージェントを同時に動かし、片方が差し戻した回 */
const TREE = [
  { ...run(null), id: "run", name: "implement" },
  child("run", agent("main", [0, 20], { id: "main", model: "demo-model" })),
  child("main", span("ai_call", [1, 2], { name: "demo-model" })),
  child("main", span("tool", [2, 3], { name: "Bash", result: "failure" })),
  child("main", agent("review", [5, 15], { id: "review", result: "rejected" })),
  child("main", agent("unknown", [10, 18], { id: "other" })),
  child("other", span("tool", [11, 12], { name: "Read", result: "success" })),
  span("local_check", [21, 22], { name: "lint", result: "success" }),
  span("push", [23, 23], { id: "push", name: "0123456789abcdef" }),
  child("push", span("check", [24, 40], { name: "check", result: "failure" })),
  span("queue", [40, 40], { end: null }),
];
const body = () => within(screen.getAllByRole("rowgroup")[1] as HTMLElement).getAllByRole("row");
const names = () => body().map((row) => within(row).getAllByRole("cell")[0]?.textContent);
const rowOf = (words: string): HTMLElement => {
  const found = body().find((row) => row.textContent?.includes(words));
  if (found === undefined) throw new Error(`行が無い: ${words}`);
  return found;
};

const detail = () => screen.queryByRole("region", { name: "行の詳細" });

describe("スパンの木", () => {
  it("入れ子の順に、種類と結果を文字で出し、AI の呼び出しと道具は畳んでおく", async () => {
    await open({ spans: TREE });
    expect(names()).toEqual([
      "回 実装",
      "本体 demo-model",
      "AI の呼び出しと道具 2 件失敗 1 件",
      "サブエージェント 1（レビュー） 差し戻し",
      "サブエージェント 2（役目は記録なし） ",
      "AI の呼び出しと道具 1 件",
      "ローカルの検査 lint合格",
      "push 0123456",
      "GitHub のチェック check失敗",
      "マージの列 ",
    ]);
    expect(rowOf("サブエージェント 1").getAttribute("aria-level")).toBe("3");
  });

  it("終わりか時刻の記録が無ければ、そう出す。親の記録が無いスパンも出す", async () => {
    const lost = child("gone", span("check", [0, 0], { name: "lost", start: null, end: null }));
    await open({ spans: [...TREE, lost] });
    expect(rowOf("マージの列").textContent).toContain("終了の記録なし");
    expect(rowOf("lost").textContent).toContain("時刻の記録なし");
  });

  it("まとめた中に終わりの記録が無いものがあれば、まとめた行も長さを作らない", async () => {
    const running = child("main", span("tool", [9, 9], { end: null }));
    await open({ spans: [...TREE, running] });
    expect(rowOf("AI の呼び出しと道具 3 件").textContent).toContain("終了の記録なし");
  });

  it("人と進めた回はセッションの ID を出さず、どれか分からない分には番号を振らない", async () => {
    const attended = { ...run([]), id: "run", name: "session-id" };
    await open({ spans: [attended, child("run", UNKNOWN)] });
    expect(names()).toEqual(["回 人と進めたセッション", "どのサブエージェントか記録なし "]);
  });

  it("キーボードだけで、行を移り、開け閉めできる", async () => {
    await open({ spans: TREE });
    const user = userEvent.setup();
    const at = () => document.activeElement?.textContent;
    expect(body().filter((row) => row.tabIndex === 0)).toHaveLength(1);
    rowOf("回 実装").focus();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowRight}");
    expect(rowOf("AI の呼び出しと道具 2 件").getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{ArrowRight}{ArrowDown}");
    expect(at()).toContain("道具 Bash失敗");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(at()).toContain("AI の呼び出しと道具 2 件");
    expect(names()).toHaveLength(10);
    await user.keyboard("{End}");
    expect(at()).toContain("マージの列");
    await user.keyboard("{Home}{ArrowLeft}");
    expect(names()[1]).toBe("ローカルの検査 lint合格");
    expect(body().filter((row) => row.tabIndex === 0)).toEqual([document.activeElement]);
  });

  it("矢印の印を押しても開け閉めでき、行は選ばない", async () => {
    await open({ spans: TREE });
    const mark = () => rowOf("push").querySelector("[data-toggle]") as HTMLElement;
    await userEvent.click(mark());
    expect(names()).not.toContain("GitHub のチェック check失敗");
    expect(detail()).toBeNull();
    await userEvent.click(mark());
    expect(names()).toContain("GitHub のチェック check失敗");
  });
});

/** 棒の左端と右端。軸の全体が 100 */
const barOf = (words: string): [number, number] | null => {
  const rect = rowOf(words).querySelector("rect");
  if (rect === null) return null;
  const [x, width] = ["x", "width"].map((name) => Number.parseFloat(rect.getAttribute(name) ?? ""));
  return [x ?? Number.NaN, (x ?? Number.NaN) + (width ?? Number.NaN)];
};
const colorOf = (row: HTMLElement) => row.querySelector("svg[role=img]")?.classList.value;

describe("時刻の棒", () => {
  it("軸の全体に対する位置と幅で出し、同時に動いた 2 つは重なる", async () => {
    await open({ spans: TREE });
    // 全体は 40 分。5〜15 分と 10〜18 分
    expect(barOf("サブエージェント 1")).toEqual([12.5, 37.5]);
    expect(barOf("サブエージェント 2")).toEqual([25, 45]);
  });

  it("始まりか終わりの記録が無ければ、棒でなく点を出し、どちらも無ければ何も出さない", async () => {
    const noStart = span("check", [30, 30], { name: "late", start: null });
    const lost = span("check", [0, 0], { name: "lost", start: null, end: null });
    await open({ spans: [...TREE, noStart, lost] });
    expect(barOf("マージの列")).toBeNull();
    expect(rowOf("マージの列").querySelector("circle")?.getAttribute("cx")).toBe("100%");
    expect(barOf("late")).toBeNull();
    expect(rowOf("late").querySelector("circle")?.getAttribute("cx")).toBe("75%");
    expect(rowOf("lost").querySelector("rect, circle")).toBeNull();
  });

  it("短いスパンにも幅を付け、軸の右端でも外に出さない", async () => {
    await open({ spans: [agent("main", [0, 1000]), span("push", [1000, 1000])] });
    const [left, right] = barOf("push") ?? [0, 0];
    expect(right - left).toBeGreaterThan(0.5);
    expect(right).toBe(100);
  });

  it("時刻の記録が 1 つだけでも出せる", async () => {
    await open({ spans: [span("push", [0, 0])] });
    expect(barOf("push")?.[0]).toBe(0);
  });

  it("本体・サブエージェントごと・検査・チェック・列を別の色にし、差し戻しは枠も付ける", async () => {
    await open({ spans: TREE });
    const kinds = ["本体", "サブエージェント 1", "サブエージェント 2", "ローカルの検査"];
    const colors = [...kinds, "GitHub のチェック", "マージの列"].map(rowOf).map(colorOf);
    expect(new Set(colors).size).toBe(6);
    expect(colorOf(rowOf("AI の呼び出しと道具 1 件"))).toBe(colorOf(rowOf("サブエージェント 2")));
    const framed = (row: HTMLElement) => row.querySelector(".stroke-destructive") !== null;
    expect(framed(rowOf("サブエージェント 1"))).toBe(true);
    expect(framed(rowOf("サブエージェント 2"))).toBe(false);
  });

  it.each([
    ["40 分", new Date(2027, 0, 15, 17, 3), 40, ["17:10", "17:20", "17:30", "17:40"]],
    ["日をまたぐ", new Date(2027, 0, 15, 21, 30), 300, ["22:00", "1/16", "2:00"]],
    ["何日も", new Date(2027, 0, 15, 12, 0), 5760, ["1/16", "1/17", "1/18", "1/19"]],
  ] as const)("目盛りは、時計で切りのよい所に置く: %s", async (_when, from, minutes, words) => {
    const start = from.getTime();
    await open({ spans: [agent("main", [0, 0], { start, end: start + minutes * 60_000 })] });
    const axis = screen.getByRole("columnheader", { name: "時刻の軸" });
    expect([...axis.querySelectorAll("text")].map((tick) => tick.textContent)).toEqual(words);
  });
});

const button = (name: string) => screen.getByRole("button", { name });
const isOff = (found: HTMLElement) => found.getAttribute("aria-disabled") === "true";
const shownFrame = () => screen.getByRole("img", { name: "全体図" }).querySelector("[data-shown]");
/** 幅 400px の全体図を、from から to（px）までなぞる */
const dragOver = ([from, to]: [number, number], finish = fireEvent.pointerUp) => {
  const strip = screen.getByRole("img", { name: "全体図" });
  // jsdom は、大きさとポインターの捕まえを持たない
  strip.getBoundingClientRect = () => new DOMRect(0, 0, 400, 64);
  strip.setPointerCapture = () => {};
  const pointer = { pointerId: 1, isPrimary: true, button: 0 };
  fireEvent.pointerDown(strip, { ...pointer, clientX: from });
  fireEvent.pointerMove(strip, { ...pointer, clientX: to });
  finish(strip, { ...pointer, clientX: to });
};

describe("全体図と拡大", () => {
  it("全部のスパンを、畳んだ中のものも含めて出す", async () => {
    await open({ spans: TREE });
    const strip = screen.getByRole("img", { name: "全体図" });
    expect(strip.querySelectorAll("rect")).toHaveLength(TREE.length);
  });

  it("なぞると軸と棒がその区間に合い、ボタンで全体に戻る", async () => {
    await open({ spans: TREE });
    const axis = () => screen.getByRole("columnheader", { name: "時刻の軸" }).textContent;
    const before = axis();
    // 全体は 40 分。右から左へなぞっても同じで、10〜20 分になる
    dragOver([200, 100]);
    expect(axis()).not.toBe(before);
    // 5〜15 分は左の端で切れ、10〜18 分は左の端から始まる
    expect(barOf("サブエージェント 1")).toEqual([0, 50]);
    expect(barOf("サブエージェント 2")).toEqual([0, 80]);
    expect(barOf("ローカルの検査")).toBeNull();
    expect(rowOf("マージの列").querySelector("circle")).toBeNull();
    expect(shownFrame()?.getAttribute("x")).toBe("25%");
    expect(figure("所要の時間")).toBe("40 分");
    const label = rowOf("サブエージェント 2").querySelector("svg[role=img]");
    expect(label?.getAttribute("aria-label")).toBe("始まりから 10 分の所の棒");
    await userEvent.click(button("全体に戻す"));
    expect(axis()).toBe(before);
    expect(barOf("サブエージェント 1")).toEqual([12.5, 37.5]);
    expect(shownFrame()).toBeNull();
  });

  it("押しただけ・途中で取り消されたときは、拡大しない", async () => {
    await open({ spans: TREE });
    dragOver([100, 102]);
    dragOver([100, 200], fireEvent.pointerCancel);
    expect(shownFrame()).toBeNull();
    expect(barOf("サブエージェント 1")).toEqual([12.5, 37.5]);
  });

  it("なぞらなくても、キーボードで拡大し、左右に動かし、縮められる", async () => {
    await open({ spans: TREE });
    const user = userEvent.setup();
    expect(["縮小", "左へ", "右へ", "全体に戻す"].map(button).every(isOff)).toBe(true);
    button("拡大").focus();
    await user.keyboard("{Enter}");
    // 10〜30 分
    expect(barOf("サブエージェント 1")).toEqual([0, 25]);
    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    // 端まで来て押せなくなっても、同じボタンに残る。0〜20 分
    expect(barOf("サブエージェント 1")).toEqual([25, 75]);
    expect(isOff(button("左へ"))).toBe(true);
    expect(document.activeElement).toBe(button("左へ"));
    await userEvent.click(button("右へ"));
    expect(barOf("サブエージェント 1")).toEqual([0, 25]);
    await userEvent.click(button("縮小"));
    expect(shownFrame()).toBeNull();
  });

  it("時刻が 1 つだけの記録では、区間の枠を出さない", async () => {
    await open({ spans: [span("push", [0, 0])] });
    expect(screen.getByRole("img", { name: "全体図" }).querySelectorAll("rect")).toHaveLength(1);
  });

  it("1 分より狭くは拡大せず、時刻の記録が無ければ全体図を出さない", async () => {
    await open({ spans: [agent("main", [0, 3])] });
    await userEvent.click(button("拡大"));
    await userEvent.click(button("拡大"));
    expect(isOff(button("拡大"))).toBe(true);
    expect(shownFrame()?.getAttribute("width")).toBe(`${100 / 3}%`);
    cleanup();
    await open({ spans: [span("check", [0, 0], { start: null, end: null })] });
    expect(screen.queryByRole("img", { name: "全体図" })).toBeNull();
  });
});

/** 詳細の項目を「題: 値」で */
const items = () =>
  [...(detail()?.querySelectorAll("dl > div") ?? [])].map((item) =>
    [...item.children].map((part) => part.textContent).join(": "),
  );
const choose = async (words: string) => {
  await userEvent.click(rowOf(words));
  return items();
};

const SHARED = { cost_usd: 0.5, cost_estimate: "time-shared", tool_calls: 4 };
// jsdom は、画面を送れない
const scrolled = vi.fn<Element["scrollIntoView"]>();
Element.prototype.scrollIntoView = scrolled;

describe("行の詳細", () => {
  it("エージェントの行で、モデル・費用・時間・回数・親・役目の根拠を出す", async () => {
    const known = { model: "demo-model", cost_usd: 0.004, ai_calls: 3, tool_calls: 2 };
    await open({ spans: [...TREE.slice(0, 2), child("main", agent("review", [5, 15], known))] });
    const shown = await choose("サブエージェント 1");
    expect(rowOf("サブエージェント 1").getAttribute("aria-selected")).toBe("true");
    expect(shown[0]).toMatch(/^始まり: 2027\//u);
    expect(shown.slice(1)).toEqual([
      "時間: 10 分",
      "モデル: demo-model",
      "費用: $0.01 未満",
      "呼び出しの回数: AI 3 回・道具 2 回",
      "役目の根拠: 手元のレビューの記録と、終わりの時刻が合う",
      "親: 本体 demo-model",
    ]);
  });

  it("記録の無い項目は「記録なし」にし、種類が持たない項目は出さない", async () => {
    const lost = child("gone", span("check", [0, 0], { name: "lost", start: null, end: null }));
    await open({ spans: [...TREE, lost] });
    expect((await choose("サブエージェント 2")).slice(2)).toEqual([
      "モデル: 記録なし",
      "費用: 記録なし",
      "呼び出しの回数: AI 記録なし・道具 記録なし",
      "役目の根拠: 役目は記録なし（レビューしていないとは限らない）",
      "親: 本体 demo-model",
    ]);
    expect(await choose("lost")).toEqual(["始まり: 記録なし", "時間: 記録なし", "親: 記録なし"]);
    expect(button("この区間に拡大").matches(":disabled")).toBe(true);
    expect(await choose("push")).toHaveLength(1);
    expect((await choose("AI の呼び出しと道具 1 件")).at(-1)).toMatch(/^親: サブエージェント 2/u);
  });

  it("人と進めた回は結び付けの根拠を出し、時刻で結んだものは推定だと分かる", async () => {
    const costs = ["named", "time-only"].map((basis, i) => ({ basis, cost_usd: i + 1 }));
    const main = agent("main", [0, 9], { cost_usd: 0, tool_calls: 1 });
    const shared = agent("unknown", [1, 2], SHARED);
    await open({ spans: [{ ...run(costs), id: "run" }, child("run", main), child("run", shared)] });
    expect((await choose("人と進めた")).slice(2)).toEqual([
      "費用の根拠: 名指しした PR: $1.00",
      "費用の根拠: 時刻だけで結んだ PR（推定）: $2.00",
    ]);
    const linked = "費用の根拠: この回は、PR への結び付けに推定が入る";
    const calls = "呼び出しの回数: AI 0 回・道具 1 回";
    expect((await choose("本体")).slice(3, 6)).toEqual([
      "費用（推定を含む）: $0.00",
      linked,
      calls,
    ]);
    const split = "費用の根拠: 同時に動いたものと等分した推定が入る";
    const other = await choose("サブエージェント 1");
    expect(other.slice(4, 7)).toEqual([split, linked, "呼び出しの回数: AI 記録なし・道具 4 回"]);
  });

  it("どのサブエージェントか分からない分は、費用をほかの行へ移したことを出し、推定とは書かない", async () => {
    const over = { name: "unknown-subagent", cost_usd: 0, ai_calls: 5 };
    await open({ spans: [agent("main", [0, 9]), agent("unknown", [1, 2], over)] });
    expect((await choose("どのサブエージェントか記録なし")).slice(3, 6)).toEqual([
      "費用: $0.00",
      "費用の根拠: 時刻で結べた分は含まない（それぞれのサブエージェントの費用に入る）",
      "呼び出しの回数: AI 5 回・道具 0 回",
    ]);
  });

  it("キーボードだけで選び、詳細からその区間に拡大し、閉じると元の行に戻る", async () => {
    await open({ spans: TREE });
    const user = userEvent.setup();
    rowOf("サブエージェント 1").focus();
    await user.keyboard("{Enter}");
    expect(scrolled.mock.contexts.at(-1)).toBe(rowOf("サブエージェント 1"));
    expect(detail()?.textContent).toContain("サブエージェント 1（レビュー）");
    await user.keyboard("{ArrowDown} ");
    expect(detail()?.textContent).toContain("サブエージェント 2");
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(button("この区間に拡大"));
    await user.keyboard("{Enter}");
    // 10〜18 分
    expect(barOf("サブエージェント 2")).toEqual([0, 100]);
    expect(shownFrame()?.getAttribute("x")).toBe("25%");
    await user.tab({ shift: true });
    await user.keyboard("{Enter}");
    expect(detail()).toBeNull();
    expect(document.activeElement).toBe(rowOf("サブエージェント 2"));
  });
});

const search = () => screen.getByRole("searchbox", { name: "行を名前で絞り込む" });
const badOnly = () => screen.getByRole("switch", { name: "失敗と差し戻しだけ" });

describe("行の絞り込み", () => {
  it("名前で絞ると、当たった行と根までの親だけを残し、閉じていたまとめも開く", async () => {
    await open({ spans: TREE });
    await userEvent.type(search(), " bash ");
    expect(names()).toEqual([
      "回 実装",
      "本体 demo-model",
      "AI の呼び出しと道具 2 件失敗 1 件",
      "道具 Bash失敗",
    ]);
    expect(rowOf("道具 Bash").getAttribute("aria-level")).toBe("4");
    expect(screen.getByText("当てはまる行: 1 件")).toBeTruthy();
    const strip = screen.getByRole("img", { name: "全体図" });
    expect(strip.querySelectorAll("rect")).toHaveLength(TREE.length);
  });

  it("失敗と差し戻しだけにし、名前と重ねると両方に当たる行だけにする", async () => {
    await open({ spans: TREE });
    await userEvent.click(badOnly());
    expect(names()).toEqual([
      "回 実装",
      "本体 demo-model",
      "AI の呼び出しと道具 2 件失敗 1 件",
      "道具 Bash失敗",
      "サブエージェント 1（レビュー） 差し戻し",
      "push 0123456",
      "GitHub のチェック check失敗",
    ]);
    await userEvent.type(search(), "check");
    expect(names()).toEqual(["push 0123456", "GitHub のチェック check失敗"]);
  });

  it("まとめた行の文字だけに当たっても残さず、当たりが無いことを文で出す", async () => {
    await open({ spans: TREE });
    await userEvent.type(search(), "2 件");
    expect(screen.getByText("当てはまる行はありません。")).toBeTruthy();
    expect(screen.queryByRole("treegrid")).toBeNull();
  });

  it("絞り込みを消すと、閉じた行と開いた行も含めて、元の木に戻る", async () => {
    await open({ spans: TREE });
    const press = (words: string) =>
      userEvent.click(rowOf(words).querySelector("[data-toggle]") as HTMLElement);
    await press("push");
    await press("AI の呼び出しと道具 2 件");
    const before = names();
    await userEvent.type(search(), "check");
    // 先に閉じていた親の中でも、当たりは見える
    expect(names()).toEqual(["push 0123456", "GitHub のチェック check失敗"]);
    await press("push");
    expect(names()).toEqual(["push 0123456"]);
    await userEvent.clear(search());
    await userEvent.type(search(), "無い名前");
    await userEvent.clear(search());
    expect(names()).toEqual(before);
    expect(screen.queryByText(/当てはまる行/u)).toBeNull();
  });

  it("キーボードだけで絞り込み、当たった行を選べる", async () => {
    await open({ spans: TREE });
    const user = userEvent.setup();
    search().focus();
    await user.keyboard("bash");
    await user.tab();
    expect(document.activeElement).toBe(badOnly());
    await user.keyboard(" ");
    expect(badOnly().getAttribute("aria-checked")).toBe("true");
    await user.tab();
    await user.keyboard("{End}{Enter}");
    expect(detail()?.textContent).toContain("道具 Bash");
  });

  it("選んだ行が絞り込みで消えたら詳細も消し、絞り込みを消すと戻す", async () => {
    await open({ spans: TREE });
    await choose("ローカルの検査");
    await userEvent.type(search(), "bash");
    expect(detail()).toBeNull();
    await userEvent.clear(search());
    expect(detail()?.textContent).toContain("ローカルの検査 lint");
  });

  it("上限で省いた行があるときだけ、絞り込みで見つからないと出す", async () => {
    await open({ spans: TREE, dropped_spans: 12 });
    expect(screen.getByText("省いた 12 件は、絞り込みでは見つかりません。")).toBeTruthy();
    cleanup();
    await open({ spans: TREE });
    expect(screen.queryByText(/絞り込みでは見つかりません/u)).toBeNull();
  });
});
