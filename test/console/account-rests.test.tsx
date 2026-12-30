/**
 * 「リポジトリ」の画面の、休みの Claude のアカウント（console/src/components/account-rests.tsx）
 */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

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
const restsAnswer = (until: number) => ({
  repositories: [{ repository: "Acme/app", rests: [{ account: "work", until }] }],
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
    await openAt("/");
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

  it("再開できなければ、理由を出し、もう一度押せる", async () => {
    apiAt(Date.now() + HOUR).on(`POST ${RESTS}`, { error: "再開できませんでした" }, 502);
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "今すぐ再開" }));
    expect(await screen.findByText("再開できませんでした")).toBeTruthy();
    expect((button() as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(["shadow", "paused"])("%s の間は、休みを出しても、ボタンは出さない", async (mode) => {
    apiAt(Date.now() + HOUR, mode);
    await openAt("/");
    expect(await screen.findByText(RESTING)).toBeTruthy();
    expect(button()).toBeNull();
  });

  it("起動用 API を登録せず、環境の値の口で動く人にも出す", async () => {
    const none = portsAnswer({ ports: [], registered: false });
    apiAt(Date.now() + HOUR).on(`GET ${PORTS}`, none);
    await openAt("/");
    expect(await screen.findByText(RESTING)).toBeTruthy();
  });

  it("休みを読めなくても、起動用 API は今までどおり出す", async () => {
    apiAt(0).on(`GET ${RESTS}`, { error: "今は読めません" }, 503);
    await openAt("/");
    expect(await screen.findByRole("list", { name: "dev-a の起動用 API" })).toBeTruthy();
    expect(screen.queryByText(RESTING)).toBeNull();
    expect(screen.queryByText(TRYING)).toBeNull();
  });
});
