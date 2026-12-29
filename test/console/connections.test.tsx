/**
 * 管理画面の「連携」（console/src/routes/connections.tsx）。トークンは作り物
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, openAt } from "./support.tsx";

const SLACK = "/api/accounts/acme/slack";
const TOKEN = "xoxb-test-not-a-real-token-QX77";
const SECRET = "ab12".repeat(8);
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

const USERS = "/api/accounts/acme/slack-users";
const CHANNELS = "/api/accounts/acme/slack-channels";
const TESTS = "/api/accounts/acme/slack-tests";
const usersOf = (admin: boolean, ...users: [string, string][]) => ({
  login: "dev-a",
  admin,
  broken: false,
  placed: [{ login: "octocat", slack_id: "U0OCTOCAT" }],
  users: users.map(([login, id]) => ({ login, slack_id: id, updated_by: "boss", updated_at: 1 })),
});

const AXIOM = "/api/accounts/acme/axiom";
const axiom = (over: Record<string, unknown> = {}) => ({
  admin: true,
  ready: true,
  source: "none",
  stored: null,
  ...over,
});
const SETS = { logs: "factory-logs", traces: "factory-traces", metrics: "factory-metrics" };
const EU = "eu-central-1.aws.edge.axiom.co";
const axiomStored = (metricsOk: boolean, updatedAt = STORED.updated_at) =>
  axiom({
    source: "stored",
    stored: {
      ...STORED,
      shown: { domain: EU, ...SETS, metrics_ok: metricsOk },
      updated_at: updatedAt,
    },
  });

const slackApi = () =>
  adminApi()
    .on(`GET ${AXIOM}`, { ...axiomStored(true), ready: false })
    .on(`GET ${SLACK}`, slack())
    .on(`GET ${USERS}`, usersOf(true))
    .on(`GET ${CHANNELS}`, { repositories: [] });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Slack の連携", () => {
  it("App の作成の画面へのリンクを出し、2 つの値を登録すると、入力欄を空にしてつないだ先を出す", async () => {
    const user = userEvent.setup();
    const api = slackApi().on(`GET ${SLACK}`, slack()).on(`PUT ${SLACK}`, { saved: true });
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
    slackApi().on(`GET ${SLACK}`, slack()).on(`PUT ${SLACK}`, { error }, 400);
    await openAt("/connections");
    await user.type(await screen.findByLabelText("Bot User OAuth Token"), TOKEN);
    await user.type(screen.getByLabelText("Signing Secret"), SECRET);
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    expect(await screen.findByText(error)).toBeDefined();
  });

  it("登録を消す前に確かめる", async () => {
    const user = userEvent.setup();
    const api = slackApi()
      .on(`GET ${SLACK}`, slack({ source: "stored", stored: STORED }))
      .on(`DELETE ${SLACK}`, { removed: 1 });
    await openAt("/connections");
    await user.click(await screen.findByRole("button", { name: "Slack の登録を消す" }));
    expect(api.sent).toEqual([]);
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(api.sent.map(({ method }) => method)).toEqual(["DELETE"]));
  });

  it("前の版の本体の Worker では、今の様子が後で出ると言う", async () => {
    slackApi().on(`GET ${SLACK}`, slack({ source: "unknown" }));
    await openAt("/connections");
    expect(await screen.findByText(/1 時間以内に出ます/u)).toBeDefined();
    expect(screen.queryByText("まだつないでいません。")).toBeNull();
  });

  it("変えられない人には、今の様子だけを出す", async () => {
    slackApi().on(`GET ${SLACK}`, slack({ admin: false, source: "env" }));
    await openAt("/connections");
    expect(await screen.findByText(/配るときに置いた値で動いています/u)).toBeDefined();
    expect(
      screen.getByText(/登録できるのは、この画面に出ているリポジトリの Admin と/u),
    ).toBeDefined();
    expect(screen.queryByText(/登録した値に切り替わります/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "確かめて登録する" })).toBeNull();
  });
});

describe("Slack の宛先", () => {
  it("自分の ID を保存し、空にすると消す。テスト送信で、送れた・送れない理由を出す", async () => {
    const user = userEvent.setup();
    const api = slackApi()
      .on(`GET ${USERS}`, usersOf(false))
      .on(`PUT ${USERS}`, { saved: true })
      .on(`POST ${TESTS}`, { error: "宛先がまだありません" }, 502);
    await openAt("/connections");
    const field = await screen.findByLabelText("自分（dev-a）");
    expect(screen.queryByText("ほかの人")).toBeNull();
    const form = within(field.closest("form") as HTMLElement);
    await user.click(screen.getByRole("button", { name: "自分にテスト送信" }));
    expect(await screen.findByText("宛先がまだありません")).toBeDefined();
    api.on(`GET ${USERS}`, usersOf(false, ["dev-a", "U0AAAAAAA"]));
    await user.type(field, " U0AAAAAAA ");
    await user.click(form.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/保存しました/u)).toBeDefined();
    api.on(`POST ${TESTS}`, { sent: true });
    await user.click(screen.getByRole("button", { name: "自分にテスト送信" }));
    expect(await screen.findByText(/送りました/u)).toBeDefined();
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("自分（dev-a）").value).toBe("U0AAAAAAA"),
    );
    await user.clear(screen.getByLabelText("自分（dev-a）"));
    await user.click(form.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.sent).toHaveLength(4));
    expect(api.sent.map(({ body }) => body)).toEqual([
      { repository: null },
      { login: "dev-a", slack_id: "U0AAAAAAA" },
      { repository: null },
      { login: "dev-a", slack_id: null },
    ]);
  });

  it("管理する人は、ほかの人を足せる", async () => {
    const user = userEvent.setup();
    const api = slackApi()
      .on(`GET ${USERS}`, usersOf(true, ["dev-b", "U0BBBBBBB"]))
      .on(`PUT ${USERS}`, { saved: true });
    await openAt("/connections");
    expect((await screen.findByLabelText<HTMLInputElement>("dev-b")).value).toBe("U0BBBBBBB");
    expect(screen.getByLabelText<HTMLInputElement>("octocat").value).toBe("");
    expect(screen.getByText(/配るときに置いた U0OCTOCAT を使っています/u)).toBeDefined();
    await user.type(screen.getByLabelText("GitHub のログイン名"), "dev-c");
    await user.type(screen.getByLabelText("Slack のメンバー ID"), "U0CCCCCCC");
    await user.click(screen.getByRole("button", { name: "足す" }));
    await waitFor(() =>
      expect(api.sent.map(({ body }) => body)).toEqual([{ login: "dev-c", slack_id: "U0CCCCCCC" }]),
    );
  });

  it("まとめのチャンネルは、管理する人だけが、リポジトリごとに変える", async () => {
    const user = userEvent.setup();
    const api = slackApi()
      .on(`GET ${CHANNELS}`, {
        repositories: [
          { repository: "Acme/app", admin: true, channel: "C0AAAAAAA" },
          { repository: "Acme/web", admin: false, channel: "C0BBBBBBB" },
        ],
      })
      .on(`PUT ${CHANNELS}`, { saved: true });
    await openAt("/connections");
    const field = await screen.findByLabelText("Acme/app");
    expect(screen.queryByLabelText("Acme/web")).toBeNull();
    expect(screen.getByText("C0BBBBBBB")).toBeDefined();
    await user.clear(field);
    await user.type(field, "C0CCCCCCC");
    await user.click(
      within(field.closest("form") as HTMLElement).getByRole("button", { name: "保存" }),
    );
    await waitFor(() =>
      expect(api.sent.map(({ body }) => body)).toEqual([
        { repository: "Acme/app", channel: "C0CCCCCCC", shown: "C0AAAAAAA" },
      ]),
    );
  });
});

it("配るときに置いた対応の形が合わないときは、DM が止まっていると言う", async () => {
  slackApi().on(`GET ${USERS}`, { ...usersOf(true), broken: true, placed: [] });
  await openAt("/connections");
  expect(await screen.findByText(/DM が止まっています/u)).toBeDefined();
});

describe("Axiom の連携", () => {
  const axiomApi = () => slackApi().on(`GET ${SLACK}`, slack({ admin: false }));

  it("5 つの値を登録する。断られたら、トークンのほかは残す", async () => {
    const user = userEvent.setup();
    const token = "xaat-00000000-test-not-a-real-token";
    const api = axiomApi()
      .on(`GET ${AXIOM}`, axiom())
      .on(`PUT ${AXIOM}`, { error: "Axiom に書けませんでした（ログ 401）" }, 400);
    await openAt("/connections");
    await user.selectOptions(await screen.findByLabelText("地域"), EU);
    await user.type(screen.getByLabelText("ログのデータセット"), SETS.logs);
    await user.type(screen.getByLabelText("トレースのデータセット"), SETS.traces);
    await user.type(screen.getByLabelText("メトリクスのデータセット"), SETS.metrics);
    const field = screen.getByLabelText<HTMLInputElement>("API トークン");
    await user.type(field, token);
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    expect(await screen.findByText("Axiom に書けませんでした（ログ 401）")).toBeDefined();
    expect(field.value).toBe("");
    expect(screen.getByLabelText<HTMLInputElement>("ログのデータセット").value).toBe(SETS.logs);
    api.on(`PUT ${AXIOM}`, { saved: true }).on(`GET ${AXIOM}`, axiomStored(true));
    await user.type(field, token);
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    expect(await screen.findByText("factory-logs・factory-traces・factory-metrics")).toBeDefined();
    expect(screen.queryByLabelText("API トークン")).toBeNull();
    expect(api.sent.at(-1)?.body).toEqual({ domain: EU, ...SETS, token });
  });

  it("テスト送信の結果と、メトリクスが届かないことを出す", async () => {
    const user = userEvent.setup();
    const api = axiomApi()
      .on(`GET ${AXIOM}`, axiomStored(false))
      .on(`POST ${AXIOM}`, { metrics_ok: true });
    await openAt("/connections");
    expect(await screen.findByText(/メトリクスは届きませんでした/u)).toBeDefined();
    const button = screen.getByRole("button", { name: "Axiom へのテスト送信" });
    await user.click(button);
    expect(await screen.findByText(/とも、届きました/u)).toBeDefined();
    api.on(`POST ${AXIOM}`, { error: "Axiom に届きませんでした" }, 502);
    await user.click(button);
    expect(await screen.findByText("Axiom に届きませんでした")).toBeDefined();
  });

  it("設定を替えたら、前の設定で試した結果を消す", async () => {
    const user = userEvent.setup();
    const api = axiomApi()
      .on(`GET ${AXIOM}`, axiomStored(true))
      .on(`POST ${AXIOM}`, { metrics_ok: true })
      .on(`PUT ${AXIOM}`, { saved: true });
    await openAt("/connections");
    await user.click(await screen.findByRole("button", { name: "Axiom へのテスト送信" }));
    expect(await screen.findByText(/とも、届きました/u)).toBeDefined();
    api.on(`GET ${AXIOM}`, axiomStored(true, STORED.updated_at + 1));
    await user.click(screen.getAllByRole("button", { name: "設定を替える" }).at(-1)!);
    await user.type(await screen.findByLabelText("API トークン"), "xaat-test");
    await user.click(screen.getByRole("button", { name: "確かめて登録する" }));
    await waitFor(() => expect(screen.queryByText(/とも、届きました/u)).toBeNull());
  });
});
