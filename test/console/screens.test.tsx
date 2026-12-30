/**
 * 管理画面の画面（console/src/）。偽の API を相手に、人の操作で何が見え、何が送られるか
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { modesQuery, type Port } from "../../console/src/lib/api.ts";
import { formatTime } from "../../console/src/lib/words.ts";
import {
  adminApi,
  FakeApi,
  MODES,
  modesAnswer,
  openAt,
  portOf,
  PORTS,
  portsAnswer,
  repository,
} from "./support.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 時間を置いてから、画面に戻る */
const focusLater = () => {
  const later = Date.now() + 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  window.dispatchEvent(new Event("visibilitychange"));
};

describe("入り口", () => {
  it("ログインしていなければ、GitHub でのログインだけを出す", async () => {
    new FakeApi().on("GET /api/me", { error: "ログインしてください" }, 401).install();
    await openAt("/");
    const link = await screen.findByRole("link", { name: "GitHub でログイン" });
    expect(link.getAttribute("href")).toBe("/auth/login");
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("開いたままログインの期限が切れたら、前の画面を残さず、ログインだけを出す", async () => {
    const api = adminApi();
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
    api.on("GET /api/me", { error: "ログインしてください" }, 401);
    focusLater();
    expect(await screen.findByRole("link", { name: "GitHub でログイン" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "stop" })).toBeNull();
  });

  it("アカウントごとの App があれば、ログインの前に、どのアカウントでログインするかを選べる", async () => {
    const answer = { error: "ログインしてください", accounts: ["org-a", "org-b"] };
    new FakeApi().on("GET /api/me", answer, 401).install();
    await openAt("/");
    await screen.findByRole("link", { name: "org-a にログイン" });
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/auth/login?account=org-a",
      "/auth/login?account=org-b",
      "/auth/login",
    ]);
    expect(links.at(-1)?.textContent).toBe("ほかのアカウント");
  });

  it("開いたままログインの期限が切れたときも、アカウントを選べる", async () => {
    const api = adminApi();
    await openAt("/?account=other");
    expect(await screen.findByRole("button", { name: "アカウント: other" })).toBeTruthy();
    api.on("GET /api/me", { error: "ログインしてください", accounts: ["other"] }, 401);
    focusLater();
    const link = await screen.findByRole("link", { name: "other にログイン" });
    expect(link.getAttribute("href")).toBe("/auth/login?account=other");
  });

  it("開いたまま通信が切れても、画面を残して知らせる", async () => {
    const api = adminApi();
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
    api.on("GET /api/me", { error: "今は読めません" }, 503);
    focusLater();
    expect(await screen.findByText("今は読めません")).toBeTruthy();
    expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();
    expect(screen.getAllByRole("main")).toHaveLength(1);
  });

  it("操作で期限切れが分かったときも、ログインの案内に替える", async () => {
    const expired = { error: "GitHub でログインしてください" };
    const api = adminApi().on(`PUT ${MODES}`, expired, 401);
    await openAt("/");
    const stop = await screen.findByRole("button", { name: "stop" });
    api.on("GET /api/me", expired, 401);
    await userEvent.click(stop);
    expect(await screen.findByRole("link", { name: "GitHub でログイン" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "stop" })).toBeNull();
  });

  it("初めから通信できないときは、もう一度読み込める", async () => {
    const api = new FakeApi().install();
    await openAt("/");
    expect(await screen.findByText("通信できませんでした")).toBeTruthy();
    api.on("GET /api/me", { error: "ログインしてください" }, 401);
    await userEvent.click(screen.getByRole("button", { name: "もう一度読み込む" }));
    expect(await screen.findByRole("link", { name: "GitHub でログイン" })).toBeTruthy();
  });

  it("開いたまま全部の読み込みが届かなくなったら、いつの内容かを 1 つだけ出し、届いたら消す", async () => {
    const api = adminApi();
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
    const read = formatTime(Date.now());
    const answers = new Map(api.answers);
    api.answers.clear();
    focusLater();
    const note = await screen.findByRole("alert");
    expect(note.textContent).toContain("通信できませんでした");
    expect(note.textContent).toContain(`${read} に読み込んだ内容です`);
    expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();
    for (const [asked, answer] of answers) api.answers.set(asked, answer);
    await userEvent.click(await screen.findByRole("button", { name: "もう一度読み込む" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("一度も読めていない読み込みがあっても、残っている中身の時刻を出す", async () => {
    const api = adminApi().on(`GET ${PORTS}`, { error: "今は読めません" }, 503);
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
    const read = formatTime(Date.now());
    api.expireAccess();
    focusLater();
    expect(await screen.findByText(new RegExp(`${read} に読み込んだ内容です`, "u"))).toBeTruthy();
  });

  it("端末がオフラインの間も、読み直しと切り替えの失敗を伝え、戻ったら自動で読み直す", async () => {
    const api = adminApi();
    await openAt("/");
    const stop = await screen.findByRole("button", { name: "stop" });
    const answers = new Map(api.answers);
    api.answers.clear();
    window.dispatchEvent(new Event("offline"));
    try {
      await userEvent.click(stop);
      expect(await screen.findByText(/に読み込んだ内容です/u)).toBeTruthy();
      // 画面の上の知らせと、押した切り替えの下
      expect(screen.getAllByText("通信できませんでした")).toHaveLength(2);
      for (const [asked, answer] of answers) api.answers.set(asked, answer);
    } finally {
      window.dispatchEvent(new Event("online"));
    }
    await waitFor(() => expect(screen.queryByText(/に読み込んだ内容です/u)).toBeNull());
  });

  it("Access の期限が切れたら、ログインし直すよう伝える", async () => {
    const api = adminApi();
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
    api.expireAccess();
    focusLater();
    expect(await screen.findByRole("button", { name: "ログインし直す" })).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "stop" })).toBeTruthy();
  });

  it("入れるアカウントが無い人には、使える人の条件と、読み直す道を出す", async () => {
    adminApi().on("GET /api/me", { login: "dev-a", accounts: [], others: [] });
    await openAt("/");
    expect(await screen.findByText("入れるアカウントがありません")).toBeTruthy();
    const reread = screen.getByRole("link", { name: "GitHub から読み直す" });
    expect(reread.getAttribute("href"), "ログインの後に初めて App を入れた人").toBe("/auth/login");
  });

  it("アカウントを替えると URL に残り、そのアカウントを読む。入れない名前の URL は、最初のアカウントになる", async () => {
    adminApi()
      .on("GET /api/accounts/other/ports", portsAnswer({ repositories: ["Other/site"], ports: [] }))
      .on(
        "GET /api/accounts/other/repositories",
        modesAnswer({ repositories: [repository({ repository: "Other/site" })] }),
      );
    const router = await openAt("/?account=stranger");
    expect(await screen.findByRole("heading", { name: "Acme/app" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "アカウント: acme" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "other" }));
    expect(await screen.findByRole("heading", { name: "Other/site" })).toBeTruthy();
    expect(router.state.location.search).toEqual({ account: "other" });
  });
});

describe("リポジトリの追加", () => {
  it("「リポジトリを追加」は、選んでいるアカウントの GitHub App の画面を開く。入れるアカウントが無い人には、名前ごとに出す", async () => {
    const installs = ["acme", "other"].map((account) => ({
      account,
      url: `https://github.com/apps/factory-${account}/installations/new`,
    }));
    const api = adminApi().on("GET /api/apps", { admin: false, apps: [], installs });
    await openAt("/?account=acme");
    const add = await screen.findByRole("link", { name: "リポジトリを追加" });
    expect(add.getAttribute("href")).toBe(installs[0]?.url);
    cleanup();

    api.on("GET /api/me", { login: "dev-a", accounts: [], others: [] });
    await openAt("/");
    const install = await screen.findByRole("link", { name: "other に GitHub App を入れる" });
    expect(install.getAttribute("href")).toBe(installs[1]?.url);
  });

  it("名指しでログインしても入れなかったアカウントには、GitHub App を入れる道を出す", async () => {
    const url = "https://github.com/apps/factory-new/installations/new";
    const installs = [{ account: "new-org", url }];
    adminApi().on("GET /api/apps", { admin: false, apps: [], installs });
    await openAt("/?account=new-org");
    const install = await screen.findByRole("link", { name: "new-org に GitHub App を入れる" });
    expect(install.getAttribute("href")).toBe(url);
    cleanup();
    await openAt("/?account=acme");
    await screen.findByRole("link", { name: "GitHub から読み直す" });
    expect(screen.queryByRole("link", { name: /GitHub App を入れる/u })).toBeNull();
  });

  it("登録されていないものがある間は、少しして一覧を読み直し、出そろったら止める", async () => {
    const api = adminApi().on(`GET ${MODES}`, modesAnswer({ unregistered: ["acme/new"] }));
    await openAt("/");
    await screen.findByText(/登録されていないリポジトリが 1 件/u);
    api.on(
      `GET ${MODES}`,
      modesAnswer({ repositories: [repository(), repository({ repository: "acme/new" })] }),
    );
    await waitFor(
      async () => expect((await repositoryList()).getAllByRole("listitem")).toHaveLength(2),
      { timeout: 4500 },
    );
    expect(screen.queryByText(/登録されていないリポジトリ/u)).toBeNull();
  }, 10_000);

  it("登録されないままなら、読み直しを初めの数回で止める", () => {
    const { refetchInterval } = modesQuery("acme");
    const at = (dataUpdateCount: number, unregistered: string[], errorUpdateCount = 0) =>
      typeof refetchInterval === "function" &&
      refetchInterval({
        state: { data: modesAnswer({ unregistered }), dataUpdateCount, errorUpdateCount },
      } as unknown as Parameters<typeof refetchInterval>[0]);
    expect(at(5, ["acme/new"])).toBe(3000);
    expect(at(6, ["acme/new"])).toBe(false);
    expect(at(3, ["acme/new"], 3), "失敗も数える").toBe(false);
    expect(at(1, [])).toBe(false);
  });
});

describe("メニュー", () => {
  it("狭い画面では、ボタンで開き、画面を選ぶと閉じる", async () => {
    adminApi();
    const router = await openAt("/", { narrow: true });
    const open = await screen.findByRole("button", { name: "メニュー" });
    expect(screen.queryByRole("link", { name: "切り替えの記録" })).toBeNull();
    await userEvent.click(open);
    await userEvent.click(await screen.findByRole("link", { name: "切り替えの記録" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/history");
    expect(screen.getByRole("heading", { name: "切り替えの記録" })).toBeTruthy();
  });

  it("広い画面では、置いたままにし、ボタンで隠せる。隠した間は、キーボードでも入れない", async () => {
    adminApi();
    await openAt("/");
    const link = await screen.findByRole("link", { name: "切り替えの記録" });
    expect(link.closest("[inert]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "メニュー" }));
    expect(link.closest("[inert]")).not.toBeNull();
  });
});

describe("ログアウト", () => {
  it.each([false, true])(
    "左下の名前のメニューから出て、ログインの画面に替わる（狭い画面: %s）",
    async (narrow) => {
      const api = adminApi().on("DELETE /api/session", { signed_out: true });
      await openAt("/", { narrow });
      if (narrow) await userEvent.click(await screen.findByRole("button", { name: "メニュー" }));
      await userEvent.click(await screen.findByRole("button", { name: "ユーザ: dev-a" }));
      const item = await screen.findByRole("menuitem", { name: "ログアウト" });
      api.on("GET /api/me", { error: "GitHub でログインしてください", accounts: [] }, 401);
      await userEvent.click(item);
      expect(await screen.findByRole("link", { name: "GitHub でログイン" })).toBeTruthy();
      expect(screen.queryByText("dev-a")).toBeNull();
    },
  );

  it("断られたら、理由を出して、画面を残す", async () => {
    adminApi().on("DELETE /api/session", { error: "ログアウトできませんでした" }, 503);
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "ユーザ: dev-a" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "ログアウト" }));
    expect((await screen.findByText("ログアウトできませんでした")).getAttribute("role")).toBe(
      "alert",
    );
    expect(screen.getByRole("button", { name: "ユーザ: dev-a" })).toBeTruthy();
  });
});

describe("アカウントの切り替え", () => {
  it("狭い画面のアカウント全体の画面では、メニューの一番上で替えると閉じ、今のアカウントを上の帯に残す", async () => {
    adminApi()
      .on("GET /api/accounts/other/ports", portsAnswer({ repositories: [], ports: [] }))
      .on("GET /api/accounts/other/repositories", modesAnswer({ repositories: [] }));
    await openAt("/history", { narrow: true });
    const bar = within(await screen.findByRole("banner"));
    expect(bar.getByText("acme")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "メニュー" }));
    await userEvent.click(await screen.findByRole("button", { name: "アカウント: acme" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "other" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bar.getByText("other")).toBeTruthy();
  });

  it("まだ入っていないアカウントは、そのアカウントの App でのログインへ送る", async () => {
    adminApi().on("GET /api/me", { login: "dev-a", accounts: ["acme"], others: ["third"] });
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "アカウント: acme" }));
    const link = await screen.findByRole("menuitem", { name: "third にログイン" });
    expect(link.getAttribute("href")).toBe("/auth/login?account=third");
  });

  it("入れるアカウントが 1 つも無くても、ログインすれば入れるアカウントを選べる", async () => {
    adminApi().on("GET /api/me", { login: "dev-a", accounts: [], others: ["third"] });
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "アカウントを選ぶ" }));
    expect(await screen.findByRole("menuitem", { name: "third にログイン" })).toBeTruthy();
  });

  it("広い画面では、メニューを畳んだときだけ、上の帯に今のアカウントを出す", async () => {
    adminApi();
    await openAt("/");
    const bar = within(await screen.findByRole("banner"));
    expect(bar.queryByText("acme")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "メニュー" }));
    expect(bar.getByText("acme")).toBeTruthy();
  });
});

const repositoryList = async () =>
  within(await screen.findByRole("region", { name: /^見ているリポジトリ/u }));
const named = (count: number) =>
  Array.from({ length: count }, (_, i) => repository({ repository: `Acme/app-${i}` }));

describe("リポジトリの一覧", () => {
  it("リポジトリごとに、動かし方と、いちばん重い気がかりと残りの数を出す。読めていない起動用 API は、要確認とも無事とも書かない", async () => {
    const last = {
      result: "fatal",
      http_status: 401,
      called_at: 1_800_000_000_000,
      job: "implement",
      claimed: null,
      outdated: false,
    };
    const tool = { name: "CI", state: "missing", at: null, note: null };
    const running = { ...tool, state: "running", at: 1_800_000_000_000 };
    const repositories = [
      repository({ repository: "Acme/a", mode: "live", tools: [running, tool] }),
      repository({ repository: "Acme/b", tools: [running, tool, tool] }),
      repository({ repository: "Acme/c", mode: "paused", tools: [tool] }),
    ];
    const ports = [
      portOf({ repository: "acme/a", last }),
      portOf({ repository: "acme/a", slot: 1, current: false }),
    ];
    const api = adminApi()
      .on(`GET ${MODES}`, modesAnswer({ repositories }))
      .on(`GET ${PORTS}`, portsAnswer({ ports, without: ["Acme/c"] }));
    const rows = async () =>
      (await repositoryList()).getAllByRole("listitem").map((row) => row.textContent);
    await openAt("/");
    await waitFor(async () =>
      expect(await rows()).toEqual([
        "arunning·起動用 API 2 件が要確認ほか 1 件",
        "bshadow·ツール 2 つが未着",
        "cstop·あなたの起動用 API なしほか 1 件",
      ]),
    );
    const red = (words: string) => screen.getByText(words).classList.contains("text-destructive");
    expect(red("起動用 API 2 件が要確認")).toBe(true);
    expect(red("ツール 2 つが未着")).toBe(false);
    expect(red("あなたの起動用 API なし")).toBe(false);
    cleanup();

    api.on(`GET ${PORTS}`, { error: "起動用 API を読めません" }, 500);
    await openAt("/");
    await screen.findByText("起動用 API を読めません");
    await waitFor(async () => expect((await rows())[0]).toBe("arunning·ツール 1 つが未着"));
  });

  it("App は入っているのに見ていないリポジトリを知らせ、GitHub から読み直す道を出す", async () => {
    const api = adminApi().on(`GET ${MODES}`, modesAnswer({ repositories: [], unregistered: [] }));
    await openAt("/");
    const reread = await screen.findByRole("link", { name: "GitHub から読み直す" });
    expect(reread.getAttribute("href")).toBe("/auth/login?account=acme");
    expect(screen.queryByText(/GitHub App は入っているのに/u)).toBeNull();
    cleanup();

    const unregistered = Array.from({ length: 6 }, (_, i) => `acme/new-${i}`);
    api.on(`GET ${MODES}`, modesAnswer({ unregistered }));
    await openAt("/");
    await screen.findByText(/登録されていないリポジトリが 6 件あります/u);
    screen.getByText("acme/new-0、acme/new-1、acme/new-2、acme/new-3、acme/new-4 ほか 1 件");
  });

  it("動かし方を読めていない行にも、気がかりは出す", async () => {
    adminApi()
      .on(`GET ${MODES}`, { error: "動かし方を読めません" }, 500)
      .on(`GET ${PORTS}`, portsAnswer({ ports: [portOf({ current: false })] }));
    await openAt("/");
    const [row] = (await repositoryList()).getAllByRole("listitem");
    expect(row?.textContent).toBe("app起動用 API 1 件が要確認");
  });

  it("選ぶと、そのリポジトリの詳細に替わり、URL に残る。メニューから入り直しても、選んだまま", async () => {
    adminApi().on(`GET ${MODES}`, modesAnswer({ repositories: named(2) }));
    const router = await openAt("/?account=acme");
    expect(await screen.findByRole("heading", { name: "Acme/app-0" })).toBeTruthy();
    await userEvent.click((await repositoryList()).getByRole("link", { name: /^app-1/u }));
    expect(await screen.findByRole("heading", { name: "Acme/app-1" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Acme/app-0" })).toBeNull();
    expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/app-1" });
    await userEvent.click(screen.getByRole("link", { name: "リポジトリ" }));
    expect(await screen.findByRole("heading", { name: "Acme/app-1" })).toBeTruthy();
    expect(router.state.location.search).toEqual({ account: "acme", repository: "Acme/app-1" });
  });

  it("詳細から一覧に戻っても、選んだ名前は URL に残る。一覧から選ぶと、また詳細を出す", async () => {
    adminApi();
    const router = await openAt("/?account=acme&repository=Acme%2Fapp");
    await userEvent.click(await screen.findByRole("link", { name: "一覧に戻る" }));
    const chosen = { account: "acme", repository: "Acme/app" };
    await waitFor(() => expect(router.state.location.search).toEqual({ ...chosen, list: true }));
    await userEvent.click((await repositoryList()).getByRole("link", { name: /^app/u }));
    await waitFor(() => expect(router.state.location.search).toEqual(chosen));
  });

  it("起動用 API の入力の途中で「戻る」を押しても、開いたときのリポジトリに登録する", async () => {
    const api = adminApi()
      .on(`GET ${MODES}`, modesAnswer({ repositories: named(2) }))
      .on(`PUT ${PORTS}`, { ok: true });
    const router = await openAt("/");
    await userEvent.click((await repositoryList()).getByRole("link", { name: /^app-1/u }));
    await screen.findByRole("heading", { name: "Acme/app-1" });
    await userEvent.click(screen.getByRole("button", { name: "起動用 API を登録" }));
    await userEvent.type(screen.getByLabelText("起動の URL（Fire URL）"), "https://fire.example/x");
    await userEvent.type(screen.getByLabelText("トークン（Token）"), "test-token-1");
    router.history.back();
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    await waitFor(() => expect(api.sent).toHaveLength(1));
    expect(api.sent[0]?.body).toMatchObject({ repository: "Acme/app-1" });
  });

  it("読み直しで並びの先頭が替わっても、見ている詳細を替えない", async () => {
    const [before, added] = named(2);
    const api = adminApi().on(`GET ${MODES}`, modesAnswer({ repositories: [before] }));
    await openAt("/");
    expect(await screen.findByRole("heading", { name: "Acme/app-0" })).toBeTruthy();
    api.on(`GET ${MODES}`, modesAnswer({ repositories: [added, before] }));
    focusLater();
    await waitFor(async () =>
      expect((await repositoryList()).getAllByRole("listitem")).toHaveLength(2),
    );
    expect(screen.getByRole("heading", { name: "Acme/app-0" })).toBeTruthy();
  });

  it("一覧に無い名前の URL は、最初のリポジトリになる", async () => {
    adminApi();
    await openAt("/?repository=Acme%2Fgone");
    expect(await screen.findByRole("heading", { name: "Acme/app" })).toBeTruthy();
  });

  it("多いときだけ、名前で絞り込める", async () => {
    const api = adminApi().on(`GET ${MODES}`, modesAnswer({ repositories: named(8) }));
    await openAt("/");
    expect((await repositoryList()).getAllByRole("listitem")).toHaveLength(8);
    expect(screen.queryByRole("searchbox")).toBeNull();
    cleanup();

    api.on(`GET ${MODES}`, modesAnswer({ repositories: named(12) }));
    await openAt("/");
    await userEvent.type(await screen.findByRole("searchbox"), "APP-1");
    expect((await repositoryList()).getAllByRole("listitem")).toHaveLength(3);
    await userEvent.type(screen.getByRole("searchbox"), "x");
    expect(screen.getByText("この名前のリポジトリはありません。")).toBeTruthy();

    api.on(`GET ${MODES}`, modesAnswer({ repositories: named(8) }));
    focusLater();
    await waitFor(async () =>
      expect((await repositoryList()).getAllByRole("listitem")).toHaveLength(8),
    );
  });
});

describe("一覧の、切り替えが未完了の印", () => {
  it("返事を待つ間に別のリポジトリに移っても、断られたことを一覧に出し、戻ると理由を出す", async () => {
    const refusal = Promise.withResolvers<Response>();
    adminApi()
      .on(`GET ${MODES}`, modesAnswer({ repositories: named(2) }))
      .on(
        `GET ${PORTS}`,
        portsAnswer({ ports: [portOf({ repository: "acme/app-0", current: false })] }),
      );
    const answer = fetch;
    vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) =>
      init.method === "PUT" ? refusal.promise : answer(path, init),
    );
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "stop" }));
    await userEvent.click((await repositoryList()).getByRole("link", { name: /^app-1/u }));
    await screen.findByRole("heading", { name: "Acme/app-1" });
    refusal.resolve(Response.json({ error: "台帳に書けません" }, { status: 500 }));
    const row = await screen.findByRole("link", { name: /^app-0.*切り替えが未完了ほか 1 件/u });
    expect(within(row).getByText("切り替えが未完了").className).toContain("text-destructive");
    expect(screen.queryByText("台帳に書けません")).toBeNull();
    await userEvent.click(row);
    expect(await screen.findByText("台帳に書けません")).toBeTruthy();
  });

  it("切り替えが届いていて、返事だけが失われたときは、読み直したら未完了の印を消す", async () => {
    const api = adminApi();
    await openAt("/");
    const stop = await screen.findByRole("button", { name: "stop" });
    await userEvent.click(stop);
    expect(await screen.findByRole("link", { name: /切り替えが未完了/u })).toBeTruthy();
    api.on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode: "paused" })] }));
    focusLater();
    await waitFor(() => expect(stop.getAttribute("aria-pressed")).toBe("true"));
    expect(screen.queryByText("切り替えが未完了")).toBeNull();
    expect(screen.queryByText("通信できませんでした")).toBeNull();
  });
});

describe("最後の起動の印", () => {
  it.each([
    ["fired", 200, true, "起動した（200）", "circle-check", false],
    ["fired", 200, null, "起動した（200）", "circle-check", false],
    [
      "fired",
      200,
      false,
      "起動した（200） 仕事を取らずに終わりました。Routine の指示文・環境・リポジトリを確かめてください",
      "circle-alert",
      true,
    ],
    ["error", null, null, "一時の失敗", "circle-alert", false],
    ["rate-limited", 429, null, "起動の上限（429）", "circle-alert", false],
    ["fatal", null, null, "起動できなかった", "circle-alert", true],
    [null, null, null, "結果なし", "circle-dashed", false],
  ])(
    "%s（%s・/claim は %s）は「%s」",
    async (result, http_status, claimed, ...[words, mark, care]) => {
      const last = {
        result,
        http_status,
        called_at: 1_800_000_000_000,
        job: "implement",
        claimed,
        outdated: false,
      };
      adminApi().on(`GET ${PORTS}`, portsAnswer({ ports: [portOf({ last })] }));
      await openAt("/");
      const line = await screen.findByText((text) => text.endsWith(` ${words}`));
      expect(line.querySelector("svg")?.classList).toContain(`lucide-${mark}`);
      expect(screen.queryByText("起動用 API 1 件が要確認") !== null).toBe(care);
    },
  );

  it("指示文が古い口は、貼り直しが必要と出す。起動はできるので、要確認には数えない", async () => {
    const last = {
      result: "fired",
      http_status: 200,
      called_at: 1_800_000_000_000,
      job: "implement",
      claimed: true,
      outdated: true,
    };
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports: [portOf({ last })] }));
    await openAt("/");
    const line = await screen.findByText(/起動した（200） 指示文が古い（貼り直しが必要）$/u);
    expect(line.querySelector("svg")?.classList).toContain("lucide-circle-alert");
    expect(line.className).toContain("text-warning-text");
    expect(screen.queryByText("起動用 API 1 件が要確認")).toBeNull();
  });
});

describe("推奨するツール", () => {
  it("推奨するツールの状態を、届いた時刻と理由を添えて出す", async () => {
    const tools = [
      { name: "CI", state: "running", at: 1_800_000_000_000, note: null },
      { name: "Pullfrog", state: "missing", at: null, note: "合否のチェックが届いていません" },
      { name: "Mergify", state: "unused", at: null, note: null },
    ];
    adminApi().on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ tools })] }));
    await openAt("/");
    const list = await screen.findByRole("region", { name: "推奨するツール" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^CI動作中最後に届いた .+$/u),
      "Pullfrog届いていない合否のチェックが届いていません",
      "Mergify使わない設定",
    ]);
  });
});

describe("リポジトリ", () => {
  it("動かす前の確かめに答えるまで、確かめ済みの要求を送らない", async () => {
    const api = adminApi().on(
      `PUT ${MODES}`,
      { error: "確かめて", warnings: ["鍵がありません"] },
      409,
    );
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "running" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("鍵がありません")).toBeTruthy();
    expect(api.sent.map((s) => s.body)).toEqual([
      { repository: "Acme/app", mode: "live", confirmed: false },
    ]);
    expect(api.sent[0]?.headers.get("x-factory-console")).toBe("1");

    api.on(`PUT ${MODES}`, { ok: true });
    api.on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode: "live" })] }));
    await userEvent.click(within(dialog).getByRole("button", { name: "running にする" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "running" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(api.sent.at(-1)?.body).toEqual({
      repository: "Acme/app",
      mode: "live",
      confirmed: true,
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("切り替えの下に、3 つの動かし方の説明を出す", async () => {
    adminApi();
    await openAt("/");
    expect(await screen.findByText(/^することを記録するだけ/u)).toBeTruthy();
    expect(screen.getByText(/^AI を起動し、GitHub に書き込みます/u)).toBeTruthy();
    expect(screen.getByText(/push と PR の操作も断ります/u)).toBeTruthy();
  });

  it("止めるのは、確かめなしで送る。断られたら理由を出す", async () => {
    const api = adminApi().on(`PUT ${MODES}`, { error: "ほかの人が先に切り替えました" }, 409);
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "stop" }));
    expect(await screen.findByText("ほかの人が先に切り替えました")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.sent.at(-1)?.body).toEqual({
      repository: "Acme/app",
      mode: "paused",
      confirmed: false,
    });
  });

  it("起動用 API を読めない・返らないときも、止められる。読み直しに失敗しても、切り替えた後の姿になる", async () => {
    const api = adminApi().on(`GET ${PORTS}`, { error: "起動用 API を読めません" }, 500);
    api.on(`PUT ${MODES}`, { ok: true });
    await openAt("/");
    expect(await screen.findByText("起動用 API を読めません")).toBeTruthy();
    const stop = await screen.findByRole("button", { name: "stop" });
    api.on(`GET ${MODES}`, { error: "動かし方を読めません" }, 500);
    await userEvent.click(stop);
    expect(await screen.findByText("動かし方を読めません")).toBeTruthy();
    expect(screen.getByRole("button", { name: "stop" }).getAttribute("aria-pressed")).toBe("true");
    cleanup();

    adminApi().hang(`GET ${PORTS}`);
    await openAt("/");
    expect(await screen.findByRole("button", { name: "stop" })).toBeTruthy();
  });

  it("動かし方を読めないときも、起動用 API は見て、登録できる", async () => {
    adminApi().on(`GET ${MODES}`, { error: "動かし方を読めません" }, 500);
    await openAt("/");
    expect(await screen.findByText("動かし方を読めません")).toBeTruthy();
    expect(await screen.findByText("work")).toBeTruthy();
    expect(screen.getByRole("button", { name: "起動用 API を登録" })).toBeTruthy();
  });

  it("管理する人でなければ、今の動かし方を見せるだけで、切り替えも GitHub App も出さない", async () => {
    adminApi()
      .on("GET /api/apps", { admin: false, apps: [], installs: [] })
      .on(
        `GET ${MODES}`,
        modesAnswer({ repositories: [repository({ admin: false, mode: "live" })] }),
      );
    await openAt("/");
    expect(await screen.findByText("全員で 1 件")).toBeTruthy();
    // 一覧と、詳細の見出し
    expect(screen.getAllByText("running")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "running" })).toBeNull();
    expect(screen.queryByRole("link", { name: "GitHub App" })).toBeNull();
  });

  it("起動用 API が足りない・鍵がまだ無いことを出す。鍵が無い間は、登録のボタンを出さない", async () => {
    adminApi().on(
      `GET ${PORTS}`,
      portsAnswer({ ready: false, registered: false, without: ["Acme/app"], ports: [] }),
    );
    await openAt("/");
    expect(await screen.findByText(/まだ鍵を置いていません/u)).toBeTruthy();
    expect(screen.getByText(/起動用 API を登録していません/u)).toBeTruthy();
    expect(screen.getByText(/あなたの起動用 API がありません/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "起動用 API を登録" })).toBeNull();
  });

  it("起動用 API ごとに、最後の起動の結果を出す。見ていないリポジトリの分も、消せるように残す", async () => {
    const last = {
      result: "fatal",
      http_status: 401,
      called_at: 1_800_000_000_000,
      job: "implement",
      claimed: null,
      outdated: false,
    };
    const ports = [
      portOf({ slot: 0 }),
      portOf({ slot: 1, last }),
      portOf({ slot: 2, current: false }),
      portOf({
        repository: "acme/gone",
        label: "",
        login: "dev-b",
        last: { ...last, result: null, http_status: null },
      }),
    ];
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports }));
    await openAt("/");
    expect(await screen.findByText(/まだ起動していません/u)).toBeTruthy();
    expect(screen.getByText(/起動できなかった（401）/u)).toBeTruthy();
    expect(screen.getByText(/登録し直してください/u)).toBeTruthy();
    expect(screen.getByText(/結果なし/u)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "見ていないリポジトリの起動用 API" })).toBeTruthy();
  });
});

describe("起動用 API の、登録した人ごとのまとまり", () => {
  /** まとまりごとの、見出しと、行の文（最後の起動の結果まで） */
  const groups = async () => {
    const section = await screen.findByRole("region", { name: "起動用 API" });
    return within(section)
      .getAllByRole("list", { name: /の起動用 API$/u })
      .map((list) => ({
        head: list.previousElementSibling?.textContent,
        rows: within(list)
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      }));
  };
  const openWith = async (...ports: Partial<Port>[]) => {
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports: ports.map((port) => portOf(port)) }));
    await openAt("/");
  };

  it("1 人の登録がいくつあっても、名前とログイン名は 1 回だけ出す", async () => {
    await openWith({ kind: "refine", token_tail: "AA11" }, { token_tail: "BB22" });
    expect(await groups()).toEqual([
      {
        head: "workdev-a",
        rows: [
          "リファインメントトークン …AA11まだ起動していません",
          "実装トークン …BB22まだ起動していません",
        ],
      },
    ]);
  });

  it("2 人の登録が交互に届いても、本人のまとまりにだけ、届いた順で入れる。操作は 1 件ずつ残す", async () => {
    await openWith(
      { login: "dev-b", label: "team", token_tail: "AA11" },
      { token_tail: "BB22" },
      { login: "dev-b", label: "team", kind: "refine", token_tail: "CC33", current: false },
      { kind: "refine", token_tail: "DD44" },
    );
    const care = "鍵が替わったので、登録し直してください";
    expect(await groups()).toEqual([
      {
        head: "teamdev-b",
        rows: ["実装トークン …AA11まだ起動していません", `リファインメントトークン …CC33${care}`],
      },
      {
        head: "workdev-a",
        rows: [
          "実装トークン …BB22まだ起動していません",
          "リファインメントトークン …DD44まだ起動していません",
        ],
      },
    ]);
    expect(screen.getByText(care).className).toContain("text-destructive");
    const names = (what: RegExp) =>
      screen.getAllByRole("button", { name: what }).map((b) => b.getAttribute("aria-label"));
    expect(names(/を消す$/u)).toEqual([
      "dev-b の起動用 API（実装・1 番め）を消す",
      "dev-b の起動用 API（リファインメント・1 番め）を消す",
      "dev-a の起動用 API（実装・1 番め）を消す",
      "dev-a の起動用 API（リファインメント・1 番め）を消す",
    ]);
    expect(names(/の名前を変える$/u)).toEqual([
      "dev-a の起動用 API（実装・1 番め）の名前を変える",
      "dev-a の起動用 API（リファインメント・1 番め）の名前を変える",
    ]);
  });

  it("Claude のアカウントが登録ごとに違うか、空のものが混ざれば、行に出す。どれも空なら、ログイン名だけを出す", async () => {
    await openWith(
      { label: "main", token_tail: "AA11" },
      { label: "me@example.com", slot: 1, token_tail: "BB22" },
      { login: "dev-b", label: "", token_tail: "CC33" },
      { login: "dev-b", label: "team", kind: "refine", token_tail: "DD44" },
      { login: "dev-c", label: "", token_tail: "EE55" },
    );
    expect(await groups()).toEqual([
      {
        head: "dev-a",
        rows: [
          "main実装1 番めトークン …AA11まだ起動していません",
          "me@example.com実装2 番めトークン …BB22まだ起動していません",
        ],
      },
      {
        head: "dev-b",
        rows: [
          "実装トークン …CC33まだ起動していません",
          "teamリファインメントトークン …DD44まだ起動していません",
        ],
      },
      { head: "dev-c", rows: ["実装トークン …EE55まだ起動していません"] },
    ]);
  });
});

describe("起動用 API の登録と削除", () => {
  it("起動用 API を登録する。送った後は閉じ、断られたら理由を出して開いたままにする", async () => {
    const api = adminApi().on(`PUT ${PORTS}`, { error: "許していない URL です" }, 400);
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "起動用 API を登録" }));
    await userEvent.selectOptions(screen.getByLabelText("仕事"), "refine");
    await userEvent.clear(screen.getByLabelText("順（1 が先）"));
    await userEvent.type(screen.getByLabelText("順（1 が先）"), "2");
    await userEvent.type(screen.getByLabelText("起動の URL（Fire URL）"), "https://fire.example/x");
    await userEvent.type(screen.getByLabelText("トークン（Token）"), "test-token-1");
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(await screen.findByText("許していない URL です")).toBeTruthy();

    api.on(`PUT ${PORTS}`, { ok: true });
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.sent.at(-1)?.body).toEqual({
      repository: "Acme/app",
      kind: "refine",
      slot: 1,
      label: "",
      url: "https://fire.example/x",
      token: "test-token-1",
    });
  });

  it("Claude のアカウントに、メールアドレスを入れられる。形の合わない値は、その場で伝えて送らない", async () => {
    const api = adminApi().on(`PUT ${PORTS}`, { ok: true });
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: "起動用 API を登録" }));
    await userEvent.type(screen.getByLabelText("起動の URL（Fire URL）"), "https://fire.example/x");
    await userEvent.type(screen.getByLabelText("トークン（Token）"), "test-token-1");
    const label = screen.getByLabelText("Claude のアカウント（任意）");
    await userEvent.type(label, "me@example");
    // 打っている途中の、まだ正しくないメールアドレスには出さない
    expect(screen.getByRole("alert").textContent).toBe("");
    await userEvent.tab();
    expect(screen.getByRole("alert").textContent).toMatch(/メールアドレスか/u);
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(api.sent).toEqual([]);

    await userEvent.type(label, ".com");
    expect(screen.getByRole("alert").textContent).toBe("");
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.sent.at(-1)?.body).toMatchObject({ label: "me@example.com" });
  });

  it("仕事ごとに、どの起動用 API から使うかを出す。フォールバックは最後", async () => {
    const ports = [
      portOf({
        kind: "",
        label: "spare",
        last: {
          result: "fired",
          http_status: 200,
          called_at: 1_800_000_100_000,
          job: "fix",
          claimed: true,
          outdated: false,
        },
      }),
      portOf({ kind: "refine", label: "main" }),
      portOf({ kind: "implement", label: "sub", slot: 1 }),
      portOf({ kind: "implement", label: "main" }),
    ];
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports }));
    await openAt("/");
    const order = await screen.findByRole("region", { name: "dev-a の起動用 API を使う順" });
    expect([...order.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual([
      "main（リファインメント） → spare（フォールバック）",
      "main（実装・1 番め） → sub（実装・2 番め） → spare（フォールバック）",
    ]);
    expect(screen.getByText(/最後の起動: .* 直し 起動した（200）/u)).toBeTruthy();
  });

  it("どの仕事も使う起動用 API が 1 つに決まっていれば、使う順も何番めかも出さない", async () => {
    const ports = [portOf({ kind: "refine", label: "main" }), portOf({ kind: "implement" })];
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports }));
    await openAt("/");
    const list = await screen.findByRole("region", { name: "起動用 API" });
    const own = within(list).getByRole("list", { name: "dev-a の起動用 API" });
    expect(within(own).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).queryByText(/使う順|番め/u)).toBeNull();
  });

  it("使えない起動用 API の代わりにフォールバックを使うときは、1 つに決まっていても順を出す", async () => {
    const ports = [
      portOf({ kind: "implement", label: "old", current: false }),
      portOf({ kind: "", label: "spare" }),
    ];
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports }));
    await openAt("/");
    const order = await screen.findByRole("region", { name: "dev-a の起動用 API を使う順" });
    expect([...order.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual([
      "spare（フォールバック）",
      "spare（フォールバック）",
    ]);
  });

  it("起動用 API の名前だけを、URL とトークンを入れずに変えられる", async () => {
    const api = adminApi().on(`PATCH ${PORTS}`, { renamed: true });
    await openAt("/");
    await userEvent.click(await screen.findByRole("button", { name: /dev-a .*の名前を変える/u }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText(/トークン/u)).toBeNull();
    const name = within(dialog).getByLabelText(/Claude のアカウント/u);
    await userEvent.clear(name);
    await userEvent.type(name, "me@example.com");
    await userEvent.click(within(dialog).getByRole("button", { name: "名前を変える" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.sent.map((s) => s.body)).toEqual([
      { repository: "acme/app", kind: "implement", slot: 0, label: "me@example.com" },
    ]);
  });

  it("ほかの人の起動用 API は、管理する人にも、名前を変えるボタンを出さない", async () => {
    adminApi().on(`GET ${PORTS}`, portsAnswer({ ports: [portOf({ login: "dev-b" })] }));
    await openAt("/");
    expect(await screen.findByRole("button", { name: /dev-b .*を消す/u })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /の名前を変える/u })).toBeNull();
  });

  it("起動用 API は、確かめてから消す", async () => {
    const api = adminApi().on(`DELETE ${PORTS}`, { ok: true });
    await openAt("/");
    await userEvent.click(
      await screen.findByRole("button", { name: /dev-a の起動用 API.*を消す/u }),
    );
    expect(api.sent).toEqual([]);
    await userEvent.click(await screen.findByRole("button", { name: "消す" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.sent.map((s) => s.body)).toEqual([
      { login: "dev-a", repository: "acme/app", kind: "implement", slot: 0 },
    ]);
  });
});

describe("切り替えの記録と GitHub App", () => {
  it("だれが、何から何へ切り替えたかを出す。無ければ、無いと出す", async () => {
    const api = adminApi();
    await openAt("/history");
    expect(await screen.findByText("まだ切り替えていません。")).toBeTruthy();
    cleanup();
    const change = {
      repository: "Acme/app",
      from_mode: "shadow",
      to_mode: "live",
      changed_by: "boss",
      changed_at: 1_800_000_000_000,
    };
    api.on(`GET ${MODES}`, modesAnswer({ changes: [change] }));
    await openAt("/history");
    expect(await screen.findByText(/boss/u)).toBeTruthy();
    expect(screen.getByText("shadow")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
  });

  it("管理する人でなければ、URL を直に開いても App を作れない", async () => {
    adminApi().on("GET /api/apps", { admin: false, apps: [], installs: [] });
    await openAt("/apps");
    expect(await screen.findByText(/扱えるのは、アカウントを管理する人だけです/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "GitHub App を作る" })).toBeNull();
  });

  it("確かめに答えると、GitHub へ manifest をフォームで送る", async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    const app = { account: "acme", slug: "factory-acme", updated_at: 0, updated_by: "boss" };
    const api = adminApi()
      .on("GET /api/apps", { admin: true, apps: [app], installs: [] })
      .on("PUT /api/apps", { error: "確かめて", warnings: ["もう App があります"] }, 409);
    await openAt("/apps");
    expect(
      (await screen.findByRole("link", { name: "このアカウントでログイン" })).getAttribute("href"),
    ).toBe("/auth/login?account=acme");
    await userEvent.type(screen.getByLabelText("GitHub のアカウントの名前"), "newacct");
    await userEvent.click(screen.getByRole("checkbox", { name: "個人のアカウント" }));
    await userEvent.click(screen.getByRole("button", { name: "GitHub App を作る" }));
    expect(await screen.findByText("もう App があります")).toBeTruthy();

    const action = "https://github.com/settings/apps/new?state=s";
    api.on("PUT /api/apps", { action, manifest: "{}" });
    await userEvent.click(screen.getByRole("button", { name: "このまま作る" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(api.sent.at(-1)?.body).toEqual({ account: "newacct", personal: true, confirmed: true });
    const form = submit.mock.contexts[0] as HTMLFormElement;
    expect([form.action, form.method, new FormData(form).get("manifest")]).toEqual([
      action,
      "post",
      "{}",
    ]);
  });
});
