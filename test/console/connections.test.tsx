/**
 * 管理画面の「連携」（console/src/routes/connections.tsx）。トークンは作り物
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const SLACK = "/api/accounts/acme/slack";
const TOKEN = "xoxb-test-not-a-real-token-QX77";
const SECRET = "0123456789abcdef0123456789abcdef";
const STORED = {
  current: true,
  shown: { team: "Acme HQ", bot: "factory-acme" },
  updated_at: 1_800_000_000_000,
  updated_by: "boss",
};
const slack = (over: Record<string, unknown> = {}) => ({
  admin: true,
  ready: true,
  source: "none",
  stored: null,
  create_url: "https://api.slack.com/apps?new_app=1",
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Slack の連携", () => {
  it("App の作成の画面へのリンクを出し、2 つの値を登録すると、入力欄を空にしてつないだ先を出す", async () => {
    const user = userEvent.setup();
    const api = adminApi().on(`GET ${SLACK}`, slack()).on(`PUT ${SLACK}`, { saved: true });
    await openAt("/connections");
    expect(await screen.findByText("まだつないでいません。")).toBeDefined();
    const link = screen.getByRole("link", { name: "Slack の App を作る" });
    expect(link.getAttribute("href")).toBe("https://api.slack.com/apps?new_app=1");
    const token = screen.getByLabelText<HTMLInputElement>("Bot User OAuth Token");
    await user.type(token, TOKEN);
    await user.type(screen.getByLabelText("Signing Secret"), SECRET);
    api.on(`GET ${SLACK}`, slack({ source: "stored", stored: STORED }));
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    expect(await screen.findByText("Acme HQ（factory-acme）")).toBeDefined();
    expect(token.value).toBe("");
    expect(screen.queryByLabelText("Bot User OAuth Token")).toBeNull();
    await user.click(screen.getByRole("button", { name: "トークンを替える" }));
    expect(screen.getByLabelText<HTMLInputElement>("Bot User OAuth Token").value).toBe("");
    expect(api.sent.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "PUT", body: { bot_token: TOKEN, signing_secret: SECRET } },
    ]);
  });

  it("断られた理由を出す", async () => {
    const user = userEvent.setup();
    const error = "Slack が、このトークンを断りました（invalid_auth）";
    adminApi().on(`GET ${SLACK}`, slack()).on(`PUT ${SLACK}`, { error }, 400);
    await openAt("/connections");
    await user.type(await screen.findByLabelText("Bot User OAuth Token"), TOKEN);
    await user.type(screen.getByLabelText("Signing Secret"), SECRET);
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    expect(await screen.findByText(error)).toBeDefined();
  });

  it("登録を消す前に確かめる", async () => {
    const user = userEvent.setup();
    const api = adminApi()
      .on(`GET ${SLACK}`, slack({ source: "stored", stored: STORED }))
      .on(`DELETE ${SLACK}`, { removed: 1 });
    await openAt("/connections");
    await user.click(await screen.findByRole("button", { name: "登録を消す" }));
    expect(api.sent).toEqual([]);
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(api.sent.map(({ method }) => method)).toEqual(["DELETE"]));
  });

  it("変えられない人には、今の様子だけを出す", async () => {
    adminApi().on(`GET ${SLACK}`, slack({ admin: false, source: "env" }));
    await openAt("/connections");
    expect(await screen.findByText(/配るときに置いた値で動いています/u)).toBeDefined();
    expect(screen.getByText(/登録できるのは、リポジトリの Admin と/u)).toBeDefined();
    expect(screen.queryByText(/ここで登録すると/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "確かめて登録する" })).toBeNull();
  });
});
