/**
 * 管理画面の「ラベル付け」（console/src/routes/labels.tsx）。キーは作り物
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const CLAUDE = "/api/accounts/acme/claude";
const API_KEY = "sk-ant-test-not-a-real-key-QX77";
const KEY = { key_tail: "QX77", updated_at: 1_800_000_000_000, updated_by: "boss", current: true };
const claude = (over: Record<string, unknown> = {}) => ({
  admin: true,
  ready: true,
  key: null,
  runs: [],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ラベル付け", () => {
  it("キーを登録すると、入力欄を空にし、末尾だけを出す", async () => {
    const api = adminApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/labels");
    const field = await screen.findByLabelText<HTMLInputElement>("新しいキー");
    expect(field.type).toBe("password");
    api.on(`PUT ${CLAUDE}`, { saved: true }).on(`GET ${CLAUDE}`, claude({ key: KEY }));
    await userEvent.type(field, ` ${API_KEY}`);
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(await screen.findByText("…QX77")).toBeTruthy();
    expect(field.value).toBe("");
    expect(api.sent).toMatchObject([{ path: CLAUDE, method: "PUT", body: { key: API_KEY } }]);
    expect(api.sent[0]?.headers.get("x-factory-console")).toBe("1");
  });

  it("断られたら理由を出し、キーは残さない", async () => {
    adminApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`PUT ${CLAUDE}`, { error: "Claude API に断られました" }, 400);
    await openAt("/labels");
    const field = await screen.findByLabelText<HTMLInputElement>("新しいキー");
    await userEvent.type(field, API_KEY);
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(await screen.findByText("Claude API に断られました")).toBeTruthy();
    expect(field.value).toBe("");
  });

  it("消す前に確かめる", async () => {
    const api = adminApi()
      .on(`GET ${CLAUDE}`, claude({ key: KEY }))
      .on(`DELETE ${CLAUDE}`, { removed: 1 });
    await openAt("/labels");
    await userEvent.click(await screen.findByRole("button", { name: "消す" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(api.sent).toEqual([]);
    api.on(`GET ${CLAUDE}`, claude());
    await userEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(api.sent).toMatchObject([{ path: CLAUDE, method: "DELETE" }]));
    expect(await screen.findByText("まだ登録していません。")).toBeTruthy();
  });

  it("管理しない人には、登録も削除も出さず、記録は出す", async () => {
    const run = {
      repository: "Acme/app",
      issue: 7,
      result: "recorded",
      labels: "risk:low,effort:s",
      added: "",
      model: "claude-opus-5-6",
      input_tokens: 1200,
      output_tokens: 80,
      http_status: null,
      updated_at: 1_800_000_000_000,
    };
    const failed = {
      ...run,
      issue: 8,
      result: "bad-key",
      labels: "",
      model: null,
      http_status: 401,
    };
    const written = {
      ...run,
      issue: 9,
      result: "written",
      labels: "effort:m,priority:p2",
      added: "effort:m",
    };
    adminApi().on(
      `GET ${CLAUDE}`,
      claude({ admin: false, key: KEY, runs: [run, failed, written] }),
    );
    await openAt("/labels");
    expect(await screen.findByText("Acme/app#7")).toBeTruthy();
    expect(screen.getByText("記録だけ")).toBeTruthy();
    expect(screen.getByText("risk:low")).toBeTruthy();
    expect(screen.getByText("キーを断られた（401）")).toBeTruthy();
    expect(screen.getByText("effort:m"), "付けたもの").toBeTruthy();
    expect(screen.queryByText("priority:p2"), "選んだが、付けなかったもの").toBeNull();
    expect(screen.queryByLabelText("新しいキー")).toBeNull();
    expect(screen.queryByRole("button", { name: "消す" })).toBeNull();
  });
});
