/**
 * 「起動用 API」の画面の、休みの Claude のアカウント（console/src/components/account-rests.tsx）
 */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { restsQuery } from "../../console/src/lib/api.ts";
import { formatShortTime } from "../../console/src/lib/words.ts";
import {
  adminApi,
  type FakeApi,
  MODES,
  modesAnswer,
  openAt,
  portOf,
  PORTS,
  portsAnswer,
  repository,
  RESTS,
} from "./support.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const HOUR = 60 * 60_000;
/** now: サーバーの時刻 */
const restsAnswer = (until: number, now = Date.now()) => ({
  now,
  repositories: [
    { repository: "Acme/app", rests: [{ account: "work", until, resting: until > now }] },
  ],
});
const apiAt = (until: number, mode = "live"): FakeApi =>
  adminApi()
    .on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode })] }))
    .on(`GET ${RESTS}`, restsAnswer(until));
const RESTING = /Claude のアカウント work の起動を休んでいます/u;
const TRYING = /Claude のアカウント work の起動を試しています/u;
const button = () => screen.queryByRole("button", { name: "今すぐ再開" });

describe("休みの Claude のアカウント", () => {
  it("自分のまとまりに、考えられる原因と再開の見込みを出し、押すと再開して、試している姿に替わる", async () => {
    const until = Date.now() + HOUR;
    const ports = [portOf(), portOf({ login: "dev-b", label: "other" })];
    const api = apiAt(until).on(`GET ${PORTS}`, portsAnswer({ ports }));
    api.on(`POST ${RESTS}`, { resumed: true });
    await openAt("/ports");
    const group = (await screen.findByText(RESTING)).closest("li");
    expect(group?.textContent).toContain("dev-a");
    expect(group?.textContent).not.toContain("dev-b");
    expect(group?.textContent).toMatch(/使用量の上限か、Routine の指示文・環境の誤り/u);
    expect(group?.textContent).toContain(formatShortTime(until));

    api.on(`GET ${RESTS}`, restsAnswer(Date.now()));
    await userEvent.click(within(group as HTMLElement).getByRole("button", { name: "今すぐ再開" }));
    expect(await screen.findByText(TRYING)).toBeTruthy();
    expect(button()).toBeNull();
    expect(api.sent).toMatchObject([
      { path: RESTS, method: "POST", body: { repository: "Acme/app", account: "work" } },
    ]);
  });

  it.each([
    ["遅れて", -2 * HOUR],
    ["進んで", 2 * HOUR],
  ])("端末の時計が%sいても、休みの間は出し、再開した後はボタンを消す", async (_, gap) => {
    const now = Date.now() - gap;
    const api = apiAt(0)
      .on(`GET ${RESTS}`, restsAnswer(now + HOUR, now))
      .on(`POST ${RESTS}`, { resumed: true });
    await openAt("/ports");
    expect(await screen.findByText(RESTING)).toBeTruthy();

    api.on(`GET ${RESTS}`, restsAnswer(now, now));
    await userEvent.click(await screen.findByRole("button", { name: "今すぐ再開" }));
    expect(await screen.findByText(TRYING)).toBeTruthy();
    expect(button()).toBeNull();
  });

  it("画面を開いたまま休みの終わりを過ぎると、読み直して、試している姿に替わる", async () => {
    // 端末の時計は 2 時間進んでいる。サーバーの時刻では、あと 100 ミリ秒で終わる
    const now = Date.now() - 2 * HOUR;
    const api = apiAt(0).on(`GET ${RESTS}`, restsAnswer(now + 100, now));
    await openAt("/ports");
    expect(await screen.findByText(RESTING)).toBeTruthy();
    api.on(`GET ${RESTS}`, restsAnswer(now + 100, now + 1100));
    expect(await screen.findByText(TRYING, undefined, { timeout: 5000 })).toBeTruthy();
    expect(button()).toBeNull();
  });

  it("読み直すのは、いちばん早い休みの終わり。長くても 1 時間、読めなかった後は 1 分までにし、休みが無ければ読まない", () => {
    const { refetchInterval } = restsQuery("acme");
    const after = (ends: number[], status = "success") => {
      const rests = ends.map((until) => ({ account: "work", until, resting: until > 0 }));
      const data = { now: 0, repositories: [{ repository: "Acme/app", rests }] };
      return (
        typeof refetchInterval === "function" &&
        refetchInterval({ state: { data, status } } as unknown as Parameters<
          typeof refetchInterval
        >[0])
      );
    };
    expect(after([HOUR / 2, HOUR / 4, -1])).toBe(HOUR / 4 + 1000);
    expect(after([24 * HOUR])).toBe(HOUR);
    expect(after([HOUR / 2], "error")).toBe(60_000);
    expect(after([-1])).toBe(false);
    expect(after([])).toBe(false);
  });

  it("再開できなければ、理由を出し、もう一度押せる", async () => {
    apiAt(Date.now() + HOUR).on(`POST ${RESTS}`, { error: "再開できませんでした" }, 502);
    await openAt("/ports");
    await userEvent.click(await screen.findByRole("button", { name: "今すぐ再開" }));
    expect(await screen.findByText("再開できませんでした")).toBeTruthy();
    expect((button() as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(["shadow", "paused"])("%s の間は、休みを出しても、ボタンは出さない", async (mode) => {
    apiAt(Date.now() + HOUR, mode);
    await openAt("/ports");
    expect(await screen.findByText(RESTING)).toBeTruthy();
    expect(button()).toBeNull();
  });

  it("起動用 API を登録せず、環境の値の口で動く人にも出す", async () => {
    const none = portsAnswer({ ports: [], registered: false });
    apiAt(Date.now() + HOUR).on(`GET ${PORTS}`, none);
    await openAt("/ports");
    expect(await screen.findByText(RESTING)).toBeTruthy();
  });

  it("休みを読めなくても、起動用 API は今までどおり出す", async () => {
    apiAt(0).on(`GET ${RESTS}`, { error: "今は読めません" }, 503);
    await openAt("/ports");
    expect(await screen.findByRole("list", { name: "dev-a の起動用 API" })).toBeTruthy();
    expect(screen.queryByText(RESTING)).toBeNull();
    expect(screen.queryByText(TRYING)).toBeNull();
  });
});
