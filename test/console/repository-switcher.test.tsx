/**
 * 管理画面の右上の、リポジトリの切り替え（console/src/components/repository-switcher.tsx）
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminApi,
  type FakeApi,
  MODES,
  modesAnswer,
  openAt,
  portsAnswer,
  repository,
} from "./support.tsx";

const NAMES = ["Acme/app", "Acme/site"];
const LABELS = "/api/accounts/acme/labels";
const INSTRUCTIONS = "/api/accounts/acme/instructions";

const status = (name: string) => ({
  repository: name,
  mode: "live",
  read_at: Date.now(),
  last_fired_at: null,
  stopped_until: null,
  list_unread: false,
  issues: [],
});
const write = (name: string) => ({
  repository: name,
  admin: true,
  mode: "live",
  write: false,
  model: null,
  pullfrog: { found: false, labeled_at: null },
  changed_by: null,
  changed_at: null,
});
const run = (name: string) => ({
  repository: name,
  issue: 7,
  result: "recorded",
  labels: "effort:low",
  added: "",
  source: "routine",
  model: null,
  input_tokens: 0,
  output_tokens: 0,
  http_status: null,
  key_tail: null,
  updated_at: 1_800_000_000_000,
});
const opinion = (name: string) => ({
  repository: name,
  issue: 9,
  run: 1,
  result: "agreed",
  refined: "effort:low",
  opinion: "effort:low",
  adopted: "effort:low",
  model: null,
  key_tail: null,
  http_status: null,
  updated_at: 1_800_000_000_000,
});

/** 2 つのリポジトリを見られる人 */
const twoRepositories = (): FakeApi =>
  adminApi()
    .on(
      `GET ${MODES}`,
      modesAnswer({
        repositories: [
          repository({ repository: "Acme/app" }),
          repository({ repository: "Acme/site", mode: "paused" }),
        ],
      }),
    )
    .on("GET /api/accounts/acme/status", { repositories: NAMES.map(status) })
    .on(`GET ${LABELS}`, { repositories: NAMES.map(write) })
    .on(`GET ${INSTRUCTIONS}`, {
      repositories: NAMES.map((name) => ({ repository: name, admin: true, versions: [] })),
    })
    .on("GET /api/accounts/acme/ask-routine", { admin: true, ready: true, routine: null })
    .on("GET /api/accounts/acme/claude", {
      admin: true,
      ready: true,
      keys: [],
      // 記録の綴りは、台帳と大文字と小文字が違うことがある
      runs: [run("acme/app"), run("acme/site")],
      opinions: NAMES.map(opinion),
    });

const switcher = (name: string) => screen.findByRole("combobox", { name: `リポジトリ: ${name}` });
const choose = async (from: string, to: RegExp) => {
  await userEvent.click(await switcher(from));
  await userEvent.click(await screen.findByRole("option", { name: to }));
};
const goTo = (screenName: string) =>
  userEvent.click(screen.getByRole("link", { name: screenName }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("リポジトリの切り替え", () => {
  it("動かし方と一緒に並べ、選ぶと URL に残し、どの画面も同じ 1 つになる。アカウント全体の画面を通っても変わらない", async () => {
    twoRepositories();
    const router = await openAt("/status?account=acme");
    expect(await screen.findByRole("heading", { name: "Acme/app" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Acme/site" })).toBeNull();
    await userEvent.click(await switcher("Acme/app"));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["appshadow", "sitestop"]);
    await userEvent.click(await screen.findByRole("option", { name: /^site/u }));
    expect(await screen.findByRole("heading", { name: "Acme/site" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Acme/app" })).toBeNull();
    const search = { account: "acme", repository: "Acme/site" };
    expect(router.state.location.search).toEqual(search);

    await goTo("ラベル付け");
    expect(await screen.findByText("acme/site#7")).toBeTruthy();
    expect(screen.getByText("Acme/site#9")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acme/site の指示を直す" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Acme/site のラベルの付け方" })).toBeTruthy();
    expect(screen.queryByText(/acme\/app/iu), "ほかのリポジトリの分").toBeNull();
    expect(screen.queryByRole("heading", { name: "Claude API のキー" })).toBeNull();

    for (const name of ["連携", "リポジトリの一覧", "GitHub App"]) {
      await goTo(name);
      expect(await screen.findByRole("heading", { level: 1, name })).toBeTruthy();
      expect(screen.queryByRole("combobox", { name: /^リポジトリ: /u }), name).toBeNull();
    }
    for (const name of ["動かし方と枠", "起動用 API"]) {
      await goTo(name);
      expect(await screen.findByRole("heading", { level: 1, name })).toBeTruthy();
      expect(await screen.findByRole("heading", { name: "Acme/site" }), name).toBeTruthy();
      expect(router.state.location.search).toEqual(search);
    }
  });

  it("読み込み直しても、URL の名前のものを出す", async () => {
    twoRepositories();
    for (const path of ["/status", "/settings", "/ports", "/labels"]) {
      await openAt(`${path}?account=acme&repository=Acme%2Fsite`);
      expect(await switcher("Acme/site"), path).toBeTruthy();
      expect(await screen.findByRole("heading", { name: "Acme/site" }), path).toBeTruthy();
      cleanup();
    }
  });

  it.each(["/status", "/settings", "/ports", "/labels"])(
    "見られないリポジトリの名前の URL（%s）では、名前も出さず、一覧の先頭を出す",
    async (path) => {
      twoRepositories();
      await openAt(`${path}?account=acme&repository=Acme%2Fsecret`);
      expect(await switcher("Acme/app")).toBeTruthy();
      expect(await screen.findByRole("heading", { name: "Acme/app" })).toBeTruthy();
      expect(document.body.textContent).not.toContain("secret");
      expect(document.body.innerHTML.replaceAll(/href="[^"]*"/gu, "")).not.toContain("secret");
    },
  );

  it("アカウントを替えたら、選び直す", async () => {
    twoRepositories()
      .on("GET /api/accounts/other/ports", portsAnswer({ repositories: ["Other/x"], ports: [] }))
      .on(
        "GET /api/accounts/other/repositories",
        modesAnswer({ repositories: [repository({ repository: "Other/x" })] }),
      )
      .on("GET /api/accounts/other/status", { repositories: [status("Other/x")] });
    const router = await openAt("/status?account=acme&repository=Acme%2Fsite");
    await switcher("Acme/site");
    await userEvent.click(screen.getByRole("button", { name: "アカウント: acme" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "other" }));
    expect(await switcher("Other/x")).toBeTruthy();
    expect(router.state.location.search).toEqual({ account: "other" });
  });

  it("キーボードだけで、開く・探す・選ぶ・閉じるができる", async () => {
    twoRepositories();
    const router = await openAt("/status?account=acme");
    (await switcher("Acme/app")).focus();
    await userEvent.keyboard("{Enter}");
    const search = await screen.findByRole("combobox", { name: "リポジトリを探す" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    await userEvent.keyboard("zzz");
    expect(await screen.findByText("この名前のリポジトリはありません。")).toBeTruthy();
    await userEvent.keyboard("{Backspace}{Backspace}{Backspace}SIT");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await userEvent.keyboard("{Enter}");
    const chosen = await switcher("Acme/site");
    expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/site" });

    await waitFor(() => expect(document.activeElement).toBe(chosen));
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("combobox", { name: "リポジトリを探す" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("combobox", { name: "リポジトリを探す" })).toBeNull(),
    );
    expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/site" });
  });

  it("狭い画面でも名前が見え、開いた中にアカウントの名前を出す。「リポジトリを追加・整理」は、選んだものを替えずに一覧へ進む", async () => {
    twoRepositories();
    const router = await openAt("/status?account=acme&repository=Acme%2Fsite", { narrow: true });
    const trigger = await switcher("Acme/site");
    expect(within(screen.getByRole("banner")).getByText("site")).toBeTruthy();
    await userEvent.click(trigger);
    const popup = within(await screen.findByRole("dialog", { name: "リポジトリを選ぶ" }));
    expect(popup.getByText("acme")).toBeTruthy();
    await userEvent.click(popup.getByRole("link", { name: "リポジトリを追加・整理" }));
    await screen.findByRole("region", { name: /^見ているリポジトリ/u });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/repositories");
    expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/site" });
    await userEvent.click(screen.getByRole("link", { name: /^app/u }));
    await switcher("Acme/app");
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/app" }),
    );
  });

  it("動かし方を読めないときも、起動用 API の一覧から選べる", async () => {
    twoRepositories()
      .on(`GET ${MODES}`, { error: "動かし方を読めません" }, 500)
      .on("GET /api/accounts/acme/ports", portsAnswer({ repositories: NAMES }));
    await openAt("/status");
    await choose("Acme/app", /^site$/u);
    expect(await screen.findByRole("heading", { name: "Acme/site" })).toBeTruthy();
  });

  it("どちらの一覧も読めないときは、理由を出す", async () => {
    twoRepositories()
      .on(`GET ${MODES}`, { error: "動かし方を読めません" }, 500)
      .on("GET /api/accounts/acme/ports", { error: "起動用 API を読めません" }, 500);
    await openAt("/status");
    expect(await screen.findByText("動かし方を読めません")).toBeTruthy();
  });
});

/** ダイアログを開いている間は切り替えを押せないが、ブラウザの「戻る」では替わる */
describe("入力や確かめの途中で替わったとき", () => {
  const openOnSite = async (path: string) => {
    const router = await openAt(`${path}?account=acme`);
    await choose("Acme/app", /^site/u);
    await switcher("Acme/site");
    return router;
  };

  it("ラベルを付ける確かめを閉じ、別のリポジトリに書き込まない", async () => {
    const api = twoRepositories().on(`PUT ${LABELS}`, { changed: true });
    const router = await openOnSite("/labels");
    await userEvent.click(await screen.findByRole("button", { name: "GitHub に付ける" }));
    await screen.findByRole("alertdialog");
    router.history.back();
    await screen.findByRole("group", { name: "Acme/app のラベルの付け方" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.sent).toEqual([]);
  });

  it("書きかけの指示を、別のリポジトリに持ち越さない", async () => {
    const api = twoRepositories().on(`PUT ${INSTRUCTIONS}`, { saved: true });
    const router = await openOnSite("/labels");
    await userEvent.click(await screen.findByRole("button", { name: "Acme/site の指示を直す" }));
    await userEvent.type(await screen.findByLabelText("足す指示"), "site だけの指示");
    router.history.back();
    await userEvent.click(await screen.findByRole("button", { name: "Acme/app の指示を直す" }));
    const field = await screen.findByLabelText<HTMLTextAreaElement>("足す指示");
    expect(field.value).toBe("");
    expect(api.sent).toEqual([]);
  });

  it("running にする確かめは、頼んだリポジトリだけに残る", async () => {
    const refused = { error: "確かめてください", warnings: ["鍵がありません"] };
    const api = twoRepositories().on(`PUT ${MODES}`, refused, 409);
    const router = await openOnSite("/settings");
    await userEvent.click(await screen.findByRole("button", { name: "running" }));
    await screen.findByRole("alertdialog", { name: "Acme/site を running にしますか？" });
    router.history.back();
    await screen.findByRole("heading", { name: "Acme/app" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.sent.map(({ body }) => body)).toEqual([
      { repository: "Acme/site", mode: "live", confirmed: false },
    ]);
  });
});
