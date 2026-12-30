/**
 * 管理画面の「ラベル付け」（console/src/routes/labels.tsx）。キーは作り物
 */
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatShortTime, LABEL_MODEL_WORDS } from "../../console/src/lib/words.ts";
import { LABEL_MODELS } from "../../src/dispatch/core/issue-label.ts";
import { adminApi, MODES, modesAnswer, openAt, repository } from "./support.tsx";

const CLAUDE = "/api/accounts/acme/claude";
const API_KEY = "sk-ant-test-not-a-real-key-QX77";
const KEY = {
  id: 1,
  key_tail: "QX77",
  updated_at: 1_800_000_000_000,
  updated_by: "boss",
  current: true,
  used_at: null,
  failure: null,
  failed_status: null,
  failed_at: null,
  rest_until: null,
};
const RUN = {
  repository: "Acme/app",
  issue: 7,
  result: "recorded",
  labels: "effort:low",
  added: "",
  source: null,
  model: "claude-opus-5-6",
  input_tokens: 1200,
  output_tokens: 80,
  http_status: null,
  key_tail: "QX77",
  updated_at: 1_800_000_000_000,
};
const LABELS = "/api/accounts/acme/labels";
const writes = (over: Record<string, unknown> = {}, admin = true) => ({
  repositories: [
    {
      repository: "Acme/app",
      admin,
      mode: "live",
      write: null,
      model: null,
      pullfrog: { found: false, labeled_at: null },
      changed_by: null,
      changed_at: null,
      ...over,
    },
  ],
});
const ASK = "/api/accounts/acme/ask-routine";
const askRoutine = (over: Record<string, unknown> = {}) => ({
  admin: true,
  ready: true,
  routine: null,
  ...over,
});
const INSTRUCTIONS = "/api/accounts/acme/instructions";
const version = (id: number, instructions: string) => ({
  id,
  instructions,
  changed_by: "boss",
  changed_at: 1_800_000_000_000 + id * 60_000,
});
const instructions = (versions: readonly unknown[] = [], admin = true) => ({
  repositories: [{ repository: "Acme/app", admin, versions }],
});
const labelsApi = () =>
  adminApi()
    .on(`GET ${LABELS}`, writes())
    .on(`GET ${INSTRUCTIONS}`, instructions())
    .on(`GET ${ASK}`, askRoutine());
const claude = (over: Record<string, unknown> = {}) => ({
  admin: true,
  ready: true,
  keys: [],
  runs: [],
  opinions: [],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("判定用の Routine", () => {
  it("登録すると URL とトークンを送り、最後に起動できなかったことを出す", async () => {
    const api = labelsApi().on(`GET ${CLAUDE}`, claude()).on(`PUT ${ASK}`, { saved: true });
    await openAt("/connections");
    await userEvent.type(
      await screen.findByLabelText("起動の URL（Fire URL）"),
      "https://api.anthropic.com/fire",
    );
    await userEvent.type(screen.getByLabelText("トークン（Token）"), "test-token-not-real-QX42");
    const routine = {
      token_tail: "QX42",
      updated_at: 1_800_000_000_000,
      updated_by: "boss",
      current: true,
      last: { state: "failed", http_status: 429, fired_at: 1_800_000_060_000 },
    };
    api.on(`GET ${ASK}`, askRoutine({ routine }));
    await userEvent.click(screen.getByRole("button", { name: "Routine を登録する" }));
    expect(await screen.findByText("トークン …QX42")).toBeTruthy();
    expect(screen.getByText(/起動できませんでした（429）/u)).toBeTruthy();
    expect(api.sent.map(({ body }) => body)).toEqual([
      { url: "https://api.anthropic.com/fire", token: "test-token-not-real-QX42" },
    ]);
  });

  it("管理する人でなければ、登録と削除を出さない", async () => {
    const routine = {
      token_tail: "QX42",
      updated_at: 1_800_000_000_000,
      updated_by: "boss",
      current: true,
      last: null,
    };
    labelsApi()
      .on(`GET ${CLAUDE}`, claude({ admin: false }))
      .on(`GET ${ASK}`, askRoutine({ admin: false, routine }));
    await openAt("/connections");
    expect(await screen.findByText("トークン …QX42")).toBeTruthy();
    expect(screen.queryByLabelText("トークン（Token）")).toBeNull();
    expect(screen.queryByRole("button", { name: "判定用の Routine を消す" })).toBeNull();
  });
});

describe("ラベル付け", () => {
  it("キーを登録すると、入力欄を空にし、末尾だけを出す", async () => {
    const api = labelsApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/connections");
    const field = await screen.findByLabelText<HTMLInputElement>("新しいキー");
    expect(field.type).toBe("password");
    api.on(`PUT ${CLAUDE}`, { saved: true }).on(`GET ${CLAUDE}`, claude({ keys: [KEY] }));
    await userEvent.type(field, ` ${API_KEY}`);
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(await screen.findByText(/1 番め.*…QX77/u)).toBeTruthy();
    expect(field.value).toBe("");
    expect(api.sent).toMatchObject([{ path: CLAUDE, method: "PUT", body: { key: API_KEY } }]);
    expect(api.sent[0]?.headers.get("x-factory-console")).toBe("1");
  });

  it("説明は 1 文だけを出し、残りの決まりは「詳しく」に畳む", async () => {
    labelsApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/connections");
    const rest = (await screen.findByText(/次のキーに回ります/u)).closest("details");
    expect(rest?.open).toBe(false);
    expect(rest?.querySelector("summary")?.textContent).toBe("詳しく");
    expect(
      screen.getByText(/^Issue の題と本文を Claude API に送り/u).closest("details"),
    ).toBeNull();
  });

  it("断られたら理由を出し、キーは残さない", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`PUT ${CLAUDE}`, { error: "Claude API に断られました" }, 400);
    await openAt("/connections");
    const field = await screen.findByLabelText<HTMLInputElement>("新しいキー");
    await userEvent.type(field, API_KEY);
    await userEvent.click(screen.getByRole("button", { name: "登録する" }));
    expect(await screen.findByText("Claude API に断られました")).toBeTruthy();
    expect(field.value).toBe("");
  });

  it("動かし方を切り替えてすぐ戻っても、切り替えた後の姿を出す", async () => {
    const apiIn = (mode: "paused" | "shadow") =>
      adminApi()
        .on(`GET ${LABELS}`, writes({ mode }))
        .on(`GET ${CLAUDE}`, claude())
        .on(`GET ${MODES}`, modesAnswer({ repositories: [repository({ mode })] }))
        .on(`PUT ${MODES}`, { ok: true });
    apiIn("paused");
    await openAt("/labels");
    expect(await screen.findByText("stop")).toBeTruthy();
    await userEvent.click(screen.getByRole("link", { name: "動かし方と枠" }));
    const shadow = await screen.findByRole("button", { name: "shadow" });
    apiIn("shadow");
    await userEvent.click(shadow);
    await waitFor(() => expect(shadow.getAttribute("aria-pressed")).toBe("true"));
    await userEvent.click(screen.getByRole("link", { name: "ラベル付け" }));
    expect(await screen.findByText("shadow")).toBeTruthy();
    expect(screen.queryByText("stop")).toBeNull();
  });

  it("消す前に確かめる", async () => {
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude({ keys: [KEY] }))
      .on(`DELETE ${CLAUDE}`, { removed: 1 });
    await openAt("/connections");
    await userEvent.click(await screen.findByRole("button", { name: "…QX77 を消す" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(api.sent).toEqual([]);
    api.on(`GET ${CLAUDE}`, claude());
    await userEvent.click(within(dialog).getByRole("button", { name: "消す" }));
    await waitFor(() => expect(api.sent).toMatchObject([{ path: CLAUDE, method: "DELETE" }]));
    expect(await screen.findByText("まだ登録していません。")).toBeTruthy();
  });

  it("使う順に並べ、使えなかったキーには理由と、いつまで後に回すかを出す。順を替えられる", async () => {
    const failed = {
      ...KEY,
      failure: "billing",
      failed_status: 402,
      failed_at: 1_800_000_000_000,
      rest_until: Date.now() + 3_600_000,
    };
    const next = { ...KEY, id: 2, key_tail: "ZW88", used_at: 1_800_000_000_000 };
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude({ keys: [failed, next] }))
      .on(`PUT ${CLAUDE}`, { changed: 1 });
    await openAt("/connections");
    const list = await screen.findByRole("list", { name: "Claude API のキーを使う順" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toMatch(/1 番め.*…QX77.*使えませんでした.*402.*先に使います/u);
    expect(second?.textContent).toMatch(/フォールバック 1.*…ZW88.*最後に使えた/u);
    expect(second?.textContent).not.toContain("使えませんでした");
    api.on(`GET ${CLAUDE}`, claude({ keys: [next, failed] }));
    await userEvent.click(screen.getByRole("button", { name: "…ZW88 を 1 番めにする" }));
    expect(await screen.findByText(/1 番め.*…ZW88/u)).toBeTruthy();
    expect(api.sent).toMatchObject([{ path: CLAUDE, method: "PUT", body: { first: 2 } }]);
  });

  it("ほかのキーが無い・後に回す時刻を過ぎたキーには、ほかのキーを先に使うと出さない", async () => {
    const failed = { ...KEY, failure: "billing", failed_status: 402, failed_at: 1_700_000_000_000 };
    const resting = { ...failed, rest_until: Date.now() + 3_600_000 };
    const api = labelsApi().on(`GET ${CLAUDE}`, claude({ keys: [resting] }));
    await openAt("/connections");
    const alone = await screen.findByText(/使えませんでした/u);
    expect(alone.textContent).not.toContain("先に使います");
    cleanup();
    const rested = { ...failed, rest_until: Date.now() - 1 };
    api.on(`GET ${CLAUDE}`, claude({ keys: [rested, { ...KEY, id: 2, key_tail: "ZW88" }] }));
    await openAt("/connections");
    const past = await screen.findByText(/使えませんでした/u);
    expect(past.textContent).not.toContain("先に使います");
  });

  it("管理しない人には、登録も削除も出さず、記録は出す", async () => {
    const run = { ...RUN, labels: "risk:low,effort:s" };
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
    labelsApi()
      .on(`GET ${LABELS}`, writes({}, false))
      .on(`GET ${CLAUDE}`, claude({ admin: false, key: KEY, runs: [run, failed, written] }));
    await openAt("/labels");
    expect(await screen.findByText("Acme/app#7")).toBeTruthy();
    expect(
      screen.getByText("記録だけ"),
      "管理しない人には切り替えを出さないので、記録の 1 つだけ",
    ).toBeTruthy();
    expect(screen.getByText("risk:low")).toBeTruthy();
    expect(screen.getByText("キーを断られた（401）")).toBeTruthy();
    expect(screen.getByText("effort:m"), "付けたもの").toBeTruthy();
    expect(screen.queryByText("priority:p2"), "選んだが、付けなかったもの").toBeNull();
    expect(screen.queryByLabelText("新しいキー")).toBeNull();
    expect(screen.queryByRole("button", { name: "消す" })).toBeNull();
  });
});

describe("ラベル付けの画面から移した登録", () => {
  it("「ラベル付け」には出さず、「連携」で登録すると案内する", async () => {
    labelsApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/labels");
    expect(await screen.findByText(/「連携」の画面で登録します/u)).toBeTruthy();
    expect(screen.queryByLabelText("新しいキー")).toBeNull();
    expect(screen.queryByRole("heading", { name: "判定用の Routine" })).toBeNull();
  });
});

describe("最近のラベル付け", () => {
  it.each([
    ["QX77", "　claude-opus-5-6（キー …QX77）　入力 1200 / 出力 80 トークン"],
    [null, "　claude-opus-5-6　入力 1200 / 出力 80 トークン"],
  ])("記録に、モデル・キーの末尾（%s）・トークンの数を出す", async (tail, text) => {
    const run = { ...RUN, key_tail: tail };
    labelsApi().on(`GET ${CLAUDE}`, claude({ runs: [run] }));
    await openAt("/labels");
    const list = await screen.findByRole("list", { name: "最近のラベル付け" });
    const line = within(list).getByText(/トークン$/u);
    expect(line.textContent).toBe(`${formatShortTime(run.updated_at)}${text}`);
  });

  it("Routine と Claude API のどちらで見立てたかを出す。どちらでも選べなければ、理由を出す", async () => {
    const run = { ...RUN, source: "routine", model: null, key_tail: null };
    const claudeRun = { ...run, issue: 8, source: "claude", model: "claude-opus-5-6" };
    const none = { ...run, issue: 9, source: null, result: "no-key", labels: "" };
    labelsApi().on(`GET ${CLAUDE}`, claude({ runs: [run, claudeRun, none] }));
    await openAt("/labels");
    const list = await screen.findByRole("list", { name: "最近のラベル付け" });
    const [first, second, third] = within(list).getAllByRole("listitem");
    const time = formatShortTime(run.updated_at);
    expect(first?.textContent).toBe(`Acme/app#7記録だけeffort:low${time}　Routine`);
    expect(second?.textContent).toContain(`${time}　Claude API　claude-opus-5-6`);
    expect(third?.textContent).toBe(`Acme/app#9見立てなし（Routine を使えず、キーも無い）${time}`);
  });

  it("待つ間に止め札にした回は、見送りと出す", async () => {
    const run = { ...RUN, result: "paused", labels: "", model: null, key_tail: null };
    labelsApi().on(`GET ${CLAUDE}`, claude({ runs: [run] }));
    await openAt("/labels");
    const list = await screen.findByRole("list", { name: "最近のラベル付け" });
    expect(within(list).getByText("見送り（止めている間）")).toBeTruthy();
  });

  it("モデルの選択に、Claude API で見立てるときだけ効くと出す", async () => {
    labelsApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/labels");
    expect(await screen.findByText(/効くのは、Claude API で見立てるときだけです/u)).toBeTruthy();
  });

  it("モデルに聞けなかった回には、トークンの数を出さない", async () => {
    const run = {
      ...RUN,
      result: "bad-key",
      labels: "",
      model: null,
      http_status: 401,
      key_tail: null,
    };
    labelsApi().on(`GET ${CLAUDE}`, claude({ runs: [run] }));
    await openAt("/labels");
    const list = await screen.findByRole("list", { name: "最近のラベル付け" });
    expect(list.textContent).toBe(
      `Acme/app#7キーを断られた（401）${formatShortTime(run.updated_at)}`,
    );
  });
});

describe("ラベル付けの指示", () => {
  const edit = async () =>
    userEvent.click(await screen.findByRole("button", { name: "Acme/app の指示を直す" }));

  it("前の指示を入れて直し、読んだ版を添えて送る", async () => {
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${INSTRUCTIONS}`, instructions([version(9, "今の指示"), version(4, "前の指示")]))
      .on(`PUT ${INSTRUCTIONS}`, { saved: true });
    await openAt("/labels");
    expect(await screen.findByText("今の指示")).toBeTruthy();
    expect(screen.getByText(/# 見立ての基準/u), "共通の基準").toBeTruthy();
    await edit();
    const field = await screen.findByLabelText<HTMLTextAreaElement>("足す指示");
    expect(field.value).toBe("今の指示");
    await userEvent.click(screen.getByRole("button", { name: /の指示を入れる$/u }));
    expect(field.value).toBe("前の指示");
    await userEvent.type(field, "に足す");
    api.on(`GET ${INSTRUCTIONS}`, instructions([version(10, "前の指示に足す")]));
    await userEvent.click(screen.getByRole("button", { name: "保存する" }));
    expect(await screen.findByText("前の指示に足す")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.sent.map(({ path, body }) => [path, body])).toEqual([
      [INSTRUCTIONS, { repository: "Acme/app", base: 9, instructions: "前の指示に足す" }],
    ]);
  });

  it("断られたら理由を出し、書いた文を残す", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`PUT ${INSTRUCTIONS}`, { error: "ほかの人が指示を直しました" }, 409);
    await openAt("/labels");
    expect(await screen.findByText(/足した指示はありません/u)).toBeTruthy();
    await edit();
    const field = await screen.findByLabelText<HTMLTextAreaElement>("足す指示");
    await userEvent.type(field, "書いた文");
    await userEvent.click(screen.getByRole("button", { name: "保存する" }));
    expect(await screen.findByText("ほかの人が指示を直しました")).toBeTruthy();
    expect(field.value).toBe("書いた文");
  });

  it("管理しない人には、直すボタンを出さない", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude({ admin: false }))
      .on(`GET ${INSTRUCTIONS}`, instructions([version(1, "今の指示")], false));
    await openAt("/labels");
    expect(await screen.findByText("今の指示")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /の指示を直す/u })).toBeNull();
  });
});

describe("ラベルを付けるかの切り替え", () => {
  const button = (name: string) => screen.findByRole("button", { name });

  it("付けるほうは確かめてから、記録だけに戻すのはすぐ切り替える", async () => {
    const api = labelsApi().on(`GET ${CLAUDE}`, claude()).on(`PUT ${LABELS}`, { changed: true });
    await openAt("/labels");
    expect(await screen.findByText(/まだ選んでいません。本体の Worker/u)).toBeTruthy();
    await userEvent.click(await button("GitHub に付ける"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Pullfrog");
    expect(api.sent).toEqual([]);

    const at = { changed_by: "boss", changed_at: 1_800_000_000_000 };
    api.on(`GET ${LABELS}`, writes({ write: true, ...at }));
    await userEvent.click(within(dialog).getByRole("button", { name: "付ける" }));
    await waitFor(async () =>
      expect((await button("GitHub に付ける")).getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.getByText(/boss/u)).toBeTruthy();

    await userEvent.click(await button("記録だけ"));
    await waitFor(() =>
      expect(api.sent.map(({ path, body }) => [path, body])).toEqual([
        [LABELS, { repository: "Acme/app", write: true }],
        [LABELS, { repository: "Acme/app", write: false }],
      ]),
    );
  });

  it("Pullfrog が入っていれば、付けるときに、先に Pullfrog を切る案内を読ませる。やめれば何も送らない", async () => {
    const pullfrog = { found: true, labeled_at: 1_800_000_000_000 };
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ pullfrog }))
      .on(`PUT ${LABELS}`, { changed: true });
    await openAt("/labels");
    expect(await screen.findByText("導入されています")).toBeTruthy();
    expect(screen.getByText(/最後に Issue にラベルを付けた/u)).toBeTruthy();
    await userEvent.click(await button("GitHub に付ける"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/Label issues.*Pullfrog が入っています.*2 つ付く/u);
    expect(dialog.textContent).toContain("label.enabled false --repo Acme/app");
    await userEvent.click(within(dialog).getByRole("button", { name: "やめる" }));
    expect(api.sent).toEqual([]);

    await userEvent.click(await button("GitHub に付ける"));
    api.on(`GET ${LABELS}`, writes({ pullfrog, write: true, changed_at: pullfrog.labeled_at }));
    await userEvent.click(await button("切ったので、GitHub に付ける"));
    await waitFor(() => expect(api.sent.at(-1)?.body).toMatchObject({ write: true }));
    await waitFor(async () =>
      expect((await button("GitHub に付ける")).getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.queryByText(/にした後も/u)).toBeNull();
  });

  it("切り替えた後に Pullfrog が付けていれば、切るように出す", async () => {
    const pullfrog = { found: true, labeled_at: 1_800_000_000_001 };
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ pullfrog, write: true, changed_at: 1_800_000_000_000 }));
    await openAt("/labels");
    expect(await screen.findByText(/にした後も、Pullfrog がラベルを付けています/u)).toBeTruthy();
  });

  it("前の切り替えの後に Pullfrog が付けていても、切り替えた直後は「した後も」と出さない", async () => {
    const pullfrog = { found: true, labeled_at: 1_800_000_000_001 };
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ pullfrog, write: false, changed_at: 1_800_000_000_000 }))
      .on(`PUT ${LABELS}`, { changed: true });
    await openAt("/labels");
    await userEvent.click(await button("GitHub に付ける"));
    api.hang(`GET ${LABELS}`);
    await userEvent.click(await button("切ったので、GitHub に付ける"));
    await waitFor(async () =>
      expect((await button("GitHub に付ける")).getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.queryByText(/にした後も/u)).toBeNull();
  });

  it("Pullfrog の跡が無ければ、入っていないとは言わず、分からないと出す", async () => {
    labelsApi().on(`GET ${CLAUDE}`, claude());
    await openAt("/labels");
    expect(await screen.findByText(/^分かりません（直近の PR と Issue に、Pullfrog/u)).toBeTruthy();
    await userEvent.click(await button("GitHub に付ける"));
    expect((await screen.findByRole("alertdialog")).textContent).toContain("分かりません");
  });

  it.each(["遅い", "失敗した"])("切り替えの後の読み直しが%sときも、すぐ戻せる", async (how) => {
    const api = labelsApi().on(`GET ${CLAUDE}`, claude()).on(`PUT ${LABELS}`, { changed: true });
    await openAt("/labels");
    await userEvent.click(await button("GitHub に付ける"));
    if (how === "遅い") api.hang(`GET ${LABELS}`);
    else api.on(`GET ${LABELS}`, { error: "読めません" }, 400);
    await userEvent.click(await button("付ける"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect((await button("GitHub に付ける")).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(await button("記録だけ"));
    await waitFor(() => expect(api.sent.at(-1)?.body).toMatchObject({ write: false }));
  });

  it("動かしていないリポジトリでは、今は付かないことを出す。断られたら理由を出す", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ mode: "shadow", write: true }))
      .on(`PUT ${LABELS}`, { error: "ほかの人が設定を変えました" }, 409);
    await openAt("/labels");
    expect(await screen.findByText(/今は GitHub に付きません/u)).toBeTruthy();
    await userEvent.click(await button("記録だけ"));
    expect(await screen.findByText("ほかの人が設定を変えました")).toBeTruthy();
  });

  it("キーを読めないときも、切り替えられる", async () => {
    labelsApi().on(`GET ${CLAUDE}`, { error: "キーを読めません" }, 400);
    await openAt("/labels");
    expect(await screen.findByText("キーを読めません")).toBeTruthy();
    expect(await button("記録だけ")).toBeTruthy();
  });

  it("管理しない人には、今の付け方だけを出す", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude({ admin: false }))
      .on(`GET ${LABELS}`, writes({ write: true }, false));
    await openAt("/labels");
    expect(await screen.findByText("GitHub に付ける")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "GitHub に付ける" })).toBeNull();
  });
});

describe("過去の Issue で試す", () => {
  const TRIALS = "/api/accounts/acme/trials";
  const open = async () => {
    await openAt("/labels");
    await userEvent.click(await screen.findByRole("button", { name: "Acme/app の指示を直す" }));
    await userEvent.type(await screen.findByLabelText("足す指示"), "決済は重く");
  };

  it("書いている指示を、選んだモデルで試し、今のラベルと違うところを出す。保存はしない", async () => {
    const answers = [
      {
        issue: 7,
        title: "決済の題",
        current: "risk:minor,effort:low,priority:p2",
        chosen: ["risk:severe,effort:low,priority:p2", null],
      },
    ];
    const models = ["claude-sonnet-5-6", "claude-haiku-5-5"];
    const api = labelsApi().on(`GET ${CLAUDE}`, claude()).on(`POST ${TRIALS}`, { models, answers });
    await open();
    await userEvent.click(screen.getByRole("checkbox", { name: /Opus/u }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Haiku/u }));
    await userEvent.click(screen.getByRole("button", { name: "試す" }));
    const list = await screen.findByRole("list", { name: "試した結果" });
    expect(list.textContent).toMatch(/決済の題.*今と違う: risk:severe.*見立てを取れませんでした/u);
    expect(screen.queryByText(/書き換える前に試した/u)).toBeNull();
    await userEvent.type(screen.getByLabelText("足す指示"), "見る");
    expect(screen.getByText(/書き換える前に試した/u)).toBeTruthy();
    expect(api.sent).toMatchObject([
      { path: TRIALS, method: "POST", body: { instructions: "決済は重く", models } },
    ]);
  });

  it("試せなければ理由を出し、書いた文は残す", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`POST ${TRIALS}`, { error: "使える Claude API のキーがありません" }, 502);
    await open();
    await userEvent.click(screen.getByRole("button", { name: "試す" }));
    expect(await screen.findByText("使える Claude API のキーがありません")).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("足す指示").value).toBe("決済は重く");
  });
});

describe("リファインメントの後の見立て", () => {
  it("両方の見立てと採ったものを並べ、2 つめが無ければその理由を出す", async () => {
    const raised = {
      repository: "Acme/app",
      issue: 7,
      run: 1,
      result: "raised",
      refined: "risk:minor,effort:low,priority:p2",
      opinion: "risk:severe,effort:low,priority:p1",
      adopted: "risk:severe,effort:low,priority:p2",
      model: "claude-sonnet-5-6",
      http_status: null,
      key_tail: "QX77",
      updated_at: 1_800_000_000_000,
    };
    const missing = {
      ...raised,
      key_tail: null,
      issue: 8,
      result: "billing",
      opinion: "",
      http_status: 402,
    };
    labelsApi().on(`GET ${CLAUDE}`, claude({ opinions: [raised, missing] }));
    await openAt("/labels");
    const list = await screen.findByRole("list", { name: "最近のリファインメントの後の見立て" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toMatch(
      /重いほうを採った.*リファインメントrisk:minor.*ラベル付けの AIrisk:severe.*採ったものrisk:severe/u,
    );
    expect(second?.textContent).toContain("2 つめなし（支払いの問題）（402）");
    expect(second?.textContent).not.toContain("ラベル付けの AI");
  });
});

describe("ラベル付けのモデル", () => {
  const select = () => screen.findByLabelText<HTMLSelectElement>("Acme/app のラベル付けのモデル");

  it("画面で選べるモデルは、API が受けるモデルと同じ", () => {
    expect(Object.keys(LABEL_MODEL_WORDS)).toEqual([...LABEL_MODELS]);
  });

  it("選ぶとすぐ送り、選んだモデルを出す", async () => {
    const api = labelsApi().on(`GET ${CLAUDE}`, claude()).on(`PUT ${LABELS}`, { changed: true });
    await openAt("/labels");
    expect((await select()).selectedOptions[0]?.textContent).toContain("未選択");
    api.on(`GET ${LABELS}`, writes({ model: "claude-opus-5-6" }));
    await userEvent.selectOptions(await select(), "claude-opus-5-6");
    await waitFor(async () => expect((await select()).disabled).toBe(false));
    expect((await select()).value).toBe("claude-opus-5-6");
    expect(api.sent).toMatchObject([
      { path: LABELS, method: "PUT", body: { repository: "Acme/app", model: "claude-opus-5-6" } },
    ]);
  });

  it("断られたら理由を出し、前のモデルに戻す", async () => {
    labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ model: "claude-sonnet-5-6" }))
      .on(`PUT ${LABELS}`, { error: "ほかの人が設定を変えました" }, 409);
    await openAt("/labels");
    await userEvent.selectOptions(await select(), "claude-opus-5-6");
    expect(await screen.findByText("ほかの人が設定を変えました")).toBeTruthy();
    expect((await select()).value).toBe("claude-sonnet-5-6");
  });

  it("画面で選べないモデルが台帳にあれば、そのまま今の値として出す。管理しない人には選ばせない", async () => {
    const api = labelsApi()
      .on(`GET ${CLAUDE}`, claude())
      .on(`GET ${LABELS}`, writes({ model: "claude-opus-5-5" }));
    await openAt("/labels");
    expect((await select()).value).toBe("claude-opus-5-5");
    cleanup();
    api.on(`GET ${LABELS}`, writes({ model: "claude-opus-5-5" }, false));
    await openAt("/labels");
    expect(await screen.findByText("claude-opus-5-5")).toBeTruthy();
    expect(screen.queryByLabelText(/のラベル付けのモデル$/u)).toBeNull();
  });
});
