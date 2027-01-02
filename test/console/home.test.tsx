/**
 * 管理画面のホーム（console/src/routes/index.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatShortTime } from "../../console/src/lib/words.ts";
import {
  adminApi,
  type FakeApi,
  MODES,
  modesAnswer,
  openAt,
  repository,
  RESTS,
} from "./support.tsx";

const STATUS = "GET /api/accounts/acme/status";
const LIMITS = "GET /api/accounts/acme/limits";
const OWN = "GET /api/accounts/acme/own-limits";
const activityPath = ({ hours, name = "Acme/app" }: { hours: number; name?: string }) =>
  `GET /api/accounts/acme/activity?${new URLSearchParams({ repository: name, hours: String(hours) })}`;

type Given = { issue: number } & Record<string, unknown>;
const issue = (given: Given) => ({
  title: `題 ${given.issue}`,
  pr: null,
  since: null,
  place: "running",
  state: "実装中",
  reasons: [],
  todo: null,
  people: ["dev-a"],
  retry_at: null,
  slot: null,
  waits_slot: null,
  hold: null,
  overlap_with: [],
  // GitHub のログイン名は、大文字と小文字を区別しない
  owner: "Dev-A",
  ...given,
});
const waiting = (given: Given) =>
  issue({
    place: "waiting",
    waits_slot: "implement",
    reasons: [`理由 ${given.issue}`],
    ...given,
  });

const statusOf = (issues: unknown[], over: Record<string, unknown> = {}) => ({
  repositories: [
    {
      repository: "Acme/app",
      mode: "live",
      read_at: Date.now(),
      last_fired_at: null,
      stopped_until: null,
      list_unread: false,
      issues,
      ...over,
    },
  ],
});

const SHARED = { implement: 3, "refine-scope": 2, "refine-priority": 1 };
const NONE = { implement: null, "refine-scope": null, "refine-priority": null };
const limitsOf = (limits: Record<string, number | null>, total: number | null = null) => ({
  total,
  total_known: true,
  repositories: [
    { repository: "Acme/app", admin: true, limits, changed_by: null, changed_at: null },
  ],
});
const ownOf = (limits: Record<string, number | null>) => ({
  registered: true,
  repositories: [{ repository: "Acme/app", limits }],
});

type Pair = readonly [number, number];
const counted = ([current, previous]: Pair) => ({
  current,
  previous,
  trend: [current, ...Array.from({ length: 11 }, () => 0)],
});
const ratio = ([count, total]: Pair) => ({
  rate: total === 0 ? null : count / total,
  count,
  total,
});
const activityOf = ({ fires, merged = [6, 25] }: { fires: number; merged?: Pair }) => ({
  repository: "Acme/app",
  hours: 24,
  fires: counted([fires, 10]),
  auto_merges: counted([merged[0], 6]),
  auto_merge_rate: { current: ratio(merged), previous: ratio([1, 2]) },
  unattended_rate: { current: ratio(merged), previous: ratio([0, 0]) },
});

const api = (issues: unknown[] = [], over: Record<string, unknown> = {}): FakeApi =>
  adminApi()
    .on(STATUS, statusOf(issues, over))
    .on(LIMITS, limitsOf(SHARED))
    .on(OWN, ownOf(NONE))
    .on(activityPath({ hours: 6 }), activityOf({ fires: 2 }))
    .on(activityPath({ hours: 24 }), activityOf({ fires: 13 }))
    .on(activityPath({ hours: 168 }), activityOf({ fires: 70 }));

const card = async (name: string) => within(await screen.findByRole("region", { name }));
const summary = async () => {
  const region = await screen.findByRole("region", { name: "ひとことの状況" });
  await waitFor(() => expect(region.textContent).not.toContain("読み込んでいます"));
  return region.textContent;
};
/** 定義の並びの、題に付いた値 */
const figure = async (region: string, title: string) =>
  (await (await card(region)).findByText(title)).parentElement?.textContent;
const lane = async (title: string) =>
  (await (await card("今の枠")).findByRole("listitem", { name: title })).textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ホームの「今の枠」", () => {
  it("仕事ごとに自分の分を数え、ほかの人の分は 1 行で添える", async () => {
    api([
      issue({ issue: 1, slot: "implement" }),
      issue({ issue: 2, slot: "implement", owner: "dev-b" }),
      issue({ issue: 3, slot: "refine-scope" }),
      issue({ issue: 4, slot: "implement", owner: null }),
    ]);
    await openAt("/");
    expect(await lane("実装")).toBe("実装空き 2 / 3");
    expect(await lane("リファインメント（自動で進められる Issue）")).toContain("空き 1 / 2");
    expect(await lane("リファインメント（人の判断が要る Issue）")).toContain("空き 1 / 1");
    expect(await figure("今の枠", "動いている AI")).toBe("動いている AI2 本");
    expect(await figure("今の枠", "空いている枠")).toBe("空いている枠4 / 6");
    const slots = await card("今の枠");
    expect(slots.getByRole("img", { name: "3 枠のうち 1 枠を使用" })).toBeTruthy();
    expect(
      slots.getByText("ほかの人の分が 2 本動いています（dev-b 1・担当者なし 1）。"),
    ).toBeTruthy();
    const mine = within(slots.getByRole("list", { name: "動いている Issue" }));
    expect(mine.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "#1 題 1",
      "#3 題 3",
    ]);
  });

  it.each([
    ["自分の数を選んだ", { own: { ...NONE, implement: 5 } }, "空き 4 / 5", "7 / 8"],
    ["上限を超えて動いている", { used: 5 }, "空き 0 / 3", "3 / 6"],
    ["上限が不明", { limits: { ...SHARED, implement: null } }, "空き 不明 / 不明", "不明 / 不明"],
    ["全体の上限の残りが、行の空きの合計より少ない", { total: 3 }, "空き 2 / 3", "2 / 6"],
    ["全体の上限に達している", { total: 1 }, "空き 0 / 3", "0 / 6"],
    ["shadow", { mode: "shadow" }, "起動しません / 3", "起動しません / 6"],
    ["stop", { mode: "paused" }, "起動しません / 3", "起動しません / 6"],
  ] as const)("%s ときの空き", async (_case, given, row, all) => {
    const { own, limits, total, mode, used } = {
      own: NONE,
      limits: SHARED,
      total: null,
      mode: "live",
      used: 1,
      ...given,
    };
    const slot = mode === "live" ? "implement" : null;
    api(
      Array.from({ length: used }, (_, i) => issue({ issue: i + 1, slot })),
      { mode },
    )
      .on(LIMITS, limitsOf(limits, total))
      .on(OWN, ownOf(own));
    await openAt("/");
    expect(await lane("実装")).toContain(row);
    expect(await figure("今の枠", "空いている枠")).toBe(`空いている枠${all}`);
  });

  it("動いている数と上限が、「動かし方と枠」の画面と同じになる", async () => {
    api([issue({ issue: 1, slot: "implement" }), issue({ issue: 2, slot: "implement" })]).on(
      OWN,
      ownOf({ ...NONE, implement: 5 }),
    );
    await openAt("/");
    expect(await lane("実装")).toContain("空き 3 / 5");
    await userEvent.click((await card("今の枠")).getByRole("link", { name: "枠を変える" }));
    const settings = within(await screen.findByRole("region", { name: "同時に進める Issue の数" }));
    expect(await settings.findByText("今 2 件")).toBeTruthy();
    const own = await settings.findByRole<HTMLSelectElement>("combobox", {
      name: "実装の自分の上限",
    });
    expect(own.value).toBe("5");
  });

  it("既定と全体の上限を読めなければ、自分の数を選んでいても、空きを言い切らない", async () => {
    api([issue({ issue: 1, slot: "implement" }), waiting({ issue: 2, hold: "order" })])
      .on(OWN, ownOf({ implement: 5, "refine-scope": 2, "refine-priority": 1 }))
      .on(LIMITS, { error: "読めません" }, 500);
    await openAt("/");
    expect(await (await card("今の枠")).findByText("読めません")).toBeTruthy();
    expect(await lane("実装")).toContain("空き 不明 / 不明");
    expect(await figure("今の枠", "空いている枠")).toBe("空いている枠不明 / 不明");
    expect(await summary()).not.toContain("枠は空いています");
  });

  it("全体の上限が伝わるまでは、人ごとの上限が分かっていても、空きを「確かめ中」と出す", async () => {
    const untold = { ...limitsOf(SHARED), total_known: false };
    const issues = [
      issue({ issue: 1, slot: "implement" }),
      waiting({ issue: 2, hold: "order" }),
      waiting({ issue: 3, hold: "blocked" }),
    ];
    api(issues).on(LIMITS, untold);
    await openAt("/");
    expect(await figure("今の枠", "空いている枠")).toBe("空いている枠確かめ中 / 6");
    expect(await lane("実装")).toBe("実装空き 確かめ中 / 3");
    expect(await lane("リファインメント（自動で進められる Issue）")).toContain("空き 確かめ中 / 2");
    expect(await lane("リファインメント（人の判断が要る Issue）")).toContain("空き 確かめ中 / 1");
    const words = await summary();
    expect(words).toContain("2 件、始まるのを待っています");
    expect(words).not.toContain("枠は空いています");
    expect(words).not.toContain("枠が空くのを待っている");
    cleanup();
    api(issues).on(LIMITS, { ...limitsOf(NONE), total_known: false });
    await openAt("/");
    expect(await lane("実装"), "人ごとの上限も伝わっていない").toBe("実装空き 確かめ中 / 不明");
  });

  it("全体の上限が伝わる前でも、読めないときの「不明」と「起動しません」は変えない", async () => {
    const untold = { ...limitsOf(SHARED), total_known: false };
    api().on(LIMITS, untold).on(OWN, { error: "読めません" }, 500);
    await openAt("/");
    expect(await lane("実装")).toContain("空き 不明 / 不明");
    cleanup();
    api([], { read_at: null }).on(LIMITS, untold);
    await openAt("/");
    expect(await lane("実装")).toContain("空き 不明 / 3");
    cleanup();
    api([], { mode: "paused" }).on(LIMITS, untold);
    await openAt("/");
    expect(await lane("実装")).toContain("起動しません / 3");
  });

  it("自分の数か、今の一覧を読めなければ、空きを言い切らない", async () => {
    api([issue({ issue: 1, slot: "implement" })]).on(OWN, { error: "読めません" }, 500);
    await openAt("/");
    expect(await lane("実装")).toContain("空き 不明 / 不明");
    expect((await card("今の枠")).getByText("読めません")).toBeTruthy();
    cleanup();
    api([], { read_at: null });
    await openAt("/");
    expect(await lane("実装")).toContain("空き 不明 / 3");
    expect(await figure("今の枠", "動いている AI")).toBe("動いている AI不明 ");
    expect(await summary()).toContain("まだ読み取っていません");
  });
});

describe("ホームの「ひとことの状況」", () => {
  it("枠が空いているのに始まっていない Issue があると、理由と件数を文で出す", async () => {
    api([
      issue({ issue: 1, slot: "implement" }),
      waiting({ issue: 2, hold: "blocked" }),
      waiting({ issue: 3, hold: "blocked" }),
      waiting({ issue: 4, hold: "overlap", overlap_with: [1] }),
      // ほかの人の待ちは、自分の枠の空きとは関わらない
      waiting({ issue: 5, hold: "order", owner: "dev-b" }),
    ]);
    await openAt("/");
    expect(await summary()).toBe(
      "runningAI が 1 本動いています。枠は空いていますが、あなたの Issue が 3 件始まっていません（前提の Issue を待っている 2 件・同じファイルに触る Issue を待っている 1 件）。",
    );
  });

  it("空いている枠を待つものと、埋まった枠を待つものを混ぜない", async () => {
    api([
      issue({ issue: 1, slot: "refine-priority" }),
      waiting({ issue: 2, hold: "order", waits_slot: "refine-priority" }),
      waiting({ issue: 3, hold: "blocked" }),
    ]);
    await openAt("/");
    expect(await summary()).toContain(
      "枠は空いていますが、あなたの Issue が 1 件始まっていません（前提の Issue を待っている 1 件）。ほかに 1 件も待っています。",
    );
    cleanup();
    api([
      issue({ issue: 1, slot: "refine-priority" }),
      waiting({ issue: 2, hold: "order", waits_slot: "refine-priority" }),
    ]);
    await openAt("/");
    const words = await summary();
    expect(words).toContain("1 件、始まるのを待っています（枠が空くのを待っている 1 件）");
    expect(words).not.toContain("枠は空いています");
  });

  it("上限が分からなければ、枠が空いているとは言わずに理由を出す", async () => {
    api([waiting({ issue: 1, hold: "order" })]).on(LIMITS, limitsOf(NONE));
    await openAt("/");
    const words = await summary();
    expect(words).toContain("（起動の順番を待っている 1 件）");
    expect(words).not.toContain("枠は空いています");
  });

  it("止めている・試している間は、それだけを先に出す", async () => {
    api([waiting({ issue: 1, hold: "stopped", waits_slot: null })], { mode: "paused" });
    await openAt("/");
    expect(await summary()).toBe(
      "stop止めています。新しい AI の起動も、GitHub への書き込みもしません。",
    );
    cleanup();
    api([], { mode: "shadow" });
    await openAt("/");
    expect(await summary()).toContain("起動も書き込みもしません");
  });

  it("一覧を読み切れなかったことを、控えの有無に関わらず出す。止めた間と、読み切れた後は出さない", async () => {
    const words = "開いている Issue を最後まで読めませんでした";
    for (const over of [{}, { read_at: null }]) {
      api([], { list_unread: true, ...over });
      await openAt("/");
      expect(await summary(), JSON.stringify(over)).toContain(words);
      cleanup();
    }
    for (const over of [{ list_unread: false }, { list_unread: true, mode: "paused" }]) {
      api([], over);
      await openAt("/");
      expect(await summary(), JSON.stringify(over)).not.toContain(words);
      cleanup();
    }
  });

  it("見直しの停止と、自分のアカウントの休みを、動いている数より先に出す", async () => {
    const until = Date.now() + 20 * 60_000;
    const rests = [
      { account: "work", until, resting: true },
      { account: "spare", until, resting: false },
    ];
    const given = { now: Date.now(), repositories: [{ repository: "Acme/app", rests }] };
    api([], { stopped_until: until }).on(`GET ${RESTS}`, given);
    await openAt("/");
    await screen.findByText(/アカウント work の起動を休んでいます/u);
    const words = (await summary()) ?? "";
    const places = ["見直しが止まっています", "アカウント work", "動いている AI はありません"].map(
      (part) => words.indexOf(part),
    );
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(places).not.toContain(-1);
    expect(words).toContain(`${formatShortTime(until)} ごろに再開する`);
    expect(words).not.toContain("spare");
  });
});

describe("ホームの「自動化の成績」", () => {
  it("期間を替えると、成績の 4 つだけが変わる", async () => {
    api([issue({ issue: 1, slot: "implement" }), waiting({ issue: 2, hold: "blocked" })]).on(
      activityPath({ hours: 168 }),
      activityOf({ fires: 70, merged: [9, 10] }),
    );
    await openAt("/");
    const figures = () =>
      Promise.all(
        ["自動の起動", "自動マージ", "自動マージ率", "自動実装率"].map((title) =>
          figure("自動化の成績", title),
        ),
      );
    expect(await figures()).toEqual([
      "自動の起動13前の 24 時間は 10（+3）",
      "自動マージ6前の 24 時間は 6（±0）",
      "自動マージ率24%25 件中 6 件（人の操作なしでマージ）前の 24 時間は 50%（−26 pt）",
      "自動実装率24%25 件中 6 件（AI だけで実装）前の 24 時間は マージなし",
    ]);
    const others = () =>
      ["ひとことの状況", "今の枠", "始まっていない Issue", "人の番"].map(
        (name) => screen.getByRole("region", { name }).textContent,
      );
    await summary();
    const before = others();
    await userEvent.click(screen.getByRole("button", { name: "7 日" }));
    await waitFor(async () =>
      expect(await figures()).toEqual([
        "自動の起動70前の 7 日は 10（+60）",
        "自動マージ9前の 7 日は 6（+3）",
        "自動マージ率90%10 件中 9 件（人の操作なしでマージ）前の 7 日は 50%（+40 pt）",
        "自動実装率90%10 件中 9 件（AI だけで実装）前の 7 日は マージなし",
      ]),
    );
    expect(others()).toEqual(before);
    expect(
      screen.getByRole("img", { name: /^自動の起動の、直近 7 日の推移（古い順に 70、0、/u }),
    ).toBeTruthy();
  });

  it("マージが無い期間の率を、0% と出さない", async () => {
    api().on(activityPath({ hours: 24 }), activityOf({ fires: 3, merged: [0, 0] }));
    await openAt("/");
    const rate = await figure("自動化の成績", "自動マージ率");
    expect(rate).toBe("自動マージ率—マージなし前の 24 時間は 50%");
    expect((await card("自動化の成績")).queryByText(/^0%/u)).toBeNull();
  });

  it("キーボードだけで期間を替えられ、待ちの種類は閉じた details で出す", async () => {
    const many = Array.from({ length: 6 }, (_, i) => waiting({ issue: i + 1, hold: "blocked" }));
    api(many);
    await openAt("/");
    await figure("自動化の成績", "自動の起動");
    screen.getByRole("button", { name: "24 時間" }).focus();
    await userEvent.keyboard("{ArrowLeft}{Enter}");
    await waitFor(async () =>
      expect(await figure("自動化の成績", "自動の起動")).toContain("前の 6 時間は"),
    );
    // 開け閉めは、ブラウザの details が Enter と空白で受ける
    const heading = (await card("始まっていない Issue")).getByText(/^前提の Issue が閉じる/u);
    expect(heading.closest("summary")?.parentElement?.tagName).toBe("DETAILS");
    expect(heading.closest("details")?.open).toBe(false);
  });

  it("成績を読めないときも、枠と待ちは出す。状況を読めないときも、成績は出す", async () => {
    api([waiting({ issue: 1, hold: "blocked" })]).on(
      activityPath({ hours: 24 }),
      { error: "成績が読めません" },
      500,
    );
    await openAt("/");
    expect(await (await card("自動化の成績")).findByText("成績が読めません")).toBeTruthy();
    expect(await lane("実装")).toContain("空き 3 / 3");
    expect((await card("始まっていない Issue")).getByText("理由 1")).toBeTruthy();
    cleanup();
    api().on(STATUS, { error: "状況が読めません" }, 500);
    await openAt("/");
    expect(await screen.findByText("状況が読めません")).toBeTruthy();
    expect(await figure("自動化の成績", "自動の起動")).toContain("13");
  });

  it("右上で選んだリポジトリの成績と状況を出す", async () => {
    const site = {
      ...statusOf([issue({ issue: 9, slot: "implement" })]).repositories[0],
      repository: "Acme/site",
    };
    api([issue({ issue: 1, slot: "implement" })])
      .on(
        `GET ${MODES}`,
        modesAnswer({ repositories: [repository(), repository({ repository: "Acme/site" })] }),
      )
      .on(STATUS, {
        repositories: [...statusOf([issue({ issue: 1, slot: "implement" })]).repositories, site],
      })
      .on(activityPath({ hours: 24, name: "Acme/site" }), activityOf({ fires: 99 }));
    await openAt("/?repository=Acme%2Fsite");
    expect(await figure("自動化の成績", "自動の起動")).toContain("99");
    expect((await card("今の枠")).getByRole("link", { name: "#9 題 9" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "#1 題 1" })).toBeNull();
  });
});

describe("ホームの「始まっていない Issue」と「人の番」", () => {
  it("待ちの種類ごとにまとめ、重なりは相手の番号を出す", async () => {
    api([
      waiting({ issue: 1, hold: "blocked" }),
      waiting({ issue: 2, hold: "overlap", overlap_with: [7, 8] }),
      waiting({ issue: 3, hold: "blocked", owner: "dev-b" }),
    ]);
    await openAt("/");
    const region = await card("始まっていない Issue");
    expect(
      region.getAllByRole("group").map((g) => g.querySelector("summary")?.textContent),
    ).toEqual([
      "前提の Issue が閉じるのを待っている 2 件閉じると、自動で始まります",
      "同じファイルに触る Issue を待っている 1 件相手が全部終わると、自動で始まります",
    ]);
    expect(region.getByRole("link", { name: "#7" }).getAttribute("href")).toBe(
      "https://github.com/Acme/app/issues/7",
    );
    expect(region.getByRole("link", { name: "#8" })).toBeTruthy();
    cleanup();
    api();
    await openAt("/");
    expect(await screen.findByText("待っている Issue はありません。")).toBeTruthy();
    expect(screen.getByText("人がすることはありません。")).toBeTruthy();
  });

  it("人の番は、待たせている Issue の多い順に先頭の数件だけを出す", async () => {
    const person = { place: "person", state: "Approve 待ち", todo: "PR を見て Approve する" };
    api([
      ...[1, 2, 3, 4, 5].map((n) => issue({ ...person, issue: n })),
      waiting({ issue: 6, hold: "overlap", overlap_with: [5, 2] }),
      waiting({ issue: 7, hold: "overlap", overlap_with: [5] }),
    ]);
    await openAt("/");
    const region = await card("人の番");
    expect(region.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "Issue の状況へ",
      "#5 題 5",
      "#2 題 2",
      "#1 題 1",
      "#3 題 3",
    ]);
    expect(
      region.getByText("同じファイルに触る Issue 2 件が、これが終わるのを待っています"),
    ).toBeTruthy();
    expect(region.getByText("ほかに 1 件あります。")).toBeTruthy();
    expect(region.getAllByText("dev-a: PR を見て Approve する")).toHaveLength(4);
  });
});
