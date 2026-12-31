/**
 * 承認した方針を Issue にコメントする道。管理画面の API（src/console/policy-approvals-api.ts）から、本体の Worker の受け口
 * （src/dispatch/policy-comment.ts）まで通す。GitHub は偽物で、名前はどれも作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handlePolicyComment } from "../../src/dispatch/policy-comment.ts";
import { testAppPem } from "./support/app-key.ts";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_INSTALLATION_TOKEN } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";

const PATH = "/api/accounts/acme/policies";
const TEXT = "### 変えてよいこと\n\n案\n\n### 含まないこと\n\nなし\n\n### 戻し方\n\n消す";
const APP_ID = 42;
const COMMENTS = /^\/repos\/Acme\/app\/issues\/7\/comments$/u;

type Comment = { id: number; body: string; performed_via_github_app: { id: number } | null };
/** コメントの書き込み: ok・lost は書けたのに答えを失う・そのほかは、書けずにその status */
type Writing = "ok" | "lost" | number;

class Desk {
  readonly f: Factory;
  readonly comments: Comment[] = [];
  writing: Writing = "ok";
  listing = 200;
  /** 本体の Worker に届いた要求 */
  readonly knocked: { path: string; body: string }[] = [];
  down = false;

  constructor(f: Factory) {
    this.f = f;
    const rest = f.github.fetch;
    f.github.fetch = (input, init) => {
      const request = new Request(input, init);
      const { pathname, searchParams } = new URL(request.url);
      return COMMENTS.test(pathname) ? this.answer(request, searchParams) : rest(request);
    };
  }

  private async answer(request: Request, query: URLSearchParams): Promise<Response> {
    if (request.method === "GET") {
      const [page, size] = [Number(query.get("page")), Number(query.get("per_page"))];
      return this.listing === 200
        ? Response.json(this.comments.slice((page - 1) * size, page * size))
        : new Response(null, { status: this.listing });
    }
    if (typeof this.writing === "number") return new Response(null, { status: this.writing });
    const byApp = request.headers.get("authorization")?.includes(FAKE_INSTALLATION_TOKEN) === true;
    const { body } = await request.json<{ body: string }>();
    const id = 100 + this.comments.length;
    const made = { id, body, performed_via_github_app: byApp ? { id: APP_ID } : null };
    this.comments.push(made);
    if (this.writing === "lost") throw new TypeError("答えを失った（試験）");
    return Response.json(made, { status: 201 });
  }

  receive(body: unknown, repository = REPOSITORY): Promise<Response> {
    const worker = { ...this.f.workerEnv(), GITHUB_REPOSITORY: repository } as unknown as Env;
    const request = new Request("https://worker.example/policy", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return handlePolicyComment(request, worker, { fetch: this.f.github.fetch, now: Date.now });
  }

  private readonly into = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.text();
    this.knocked.push({ path: new URL(request.url).pathname, body });
    if (this.down) throw new Error("届かない（試験）");
    return this.receive(JSON.parse(body));
  }) as typeof fetch;

  async approve(): Promise<Record<string, unknown>> {
    const who = await signIn("code-lead", undefined, { now: Date.now() });
    const body = { repository: REPOSITORY, issue: 7, text: TEXT };
    const given = { ...who, method: "POST", body, now: Date.now(), fetch: this.into };
    const response = await call(PATH, given);
    expect(response.status).toBe(200);
    return response.json();
  }
}

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const saved = async () => (await rows("SELECT * FROM policy_approvals"))[0];

let desk: Desk;
beforeAll(prepareConsole);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  await seed();
  const f = await Factory.create("live");
  vi.setSystemTime(NOW);
  f.extraVars = { GITHUB_APP_ID: String(APP_ID), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
  desk = new Desk(f);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO worker_status (account, facts, checked_at)
       VALUES ('acme', '{"url":"https://worker.example"}', 0)`,
    ),
    env.DB.prepare(
      `INSERT INTO policy_proposals (repository, comment_id, issue, text, author, updated_at)
       VALUES (?, 1, 7, ?, 'someone', 0)`,
    ).bind(REPOSITORY, TEXT),
  ]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await cleanConsole();
});

describe("承認した方針のコメント", () => {
  it("承認すると、ID だけを知らせ、ID と承認した文のコメントが App の名前で 1 つ付く", async () => {
    const answer = await desk.approve();
    expect(answer).toMatchObject({ approved: true, commented: true });
    const id = String(answer["id"]);
    expect(desk.knocked).toEqual([
      { path: `/r/${REPOSITORY}/policy`, body: JSON.stringify({ id }) },
    ]);
    expect(desk.comments).toMatchObject([{ performed_via_github_app: { id: APP_ID } }]);
    for (const part of [id, TEXT, "`lead`"]) expect(desk.comments[0]?.body).toContain(part);
    expect(await saved()).toMatchObject({ comment_id: 100, comment_until: null });
  });

  it("二重に押しても、書いた後にもう一度押しても流しても、コメントは 1 つ", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [first] = await Promise.all([desk.approve(), desk.approve()]);
    expect((await desk.approve())["commented"]).toBe(true);
    expect((await desk.receive({ id: first["id"] })).status).toBe(404);
    expect(desk.comments).toHaveLength(1);
  });

  it("書いた後に答えを失っても、印が切れてからやり直すと、書いたコメントを見つけて 2 つめを書かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 100; i++) {
      desk.comments.push({ id: i + 1, body: "ほかのコメント", performed_via_github_app: null });
    }
    desk.writing = "lost";
    expect((await desk.approve())["commented"]).toBe(false);
    desk.writing = "ok";
    expect((await desk.approve())["commented"], "一覧に出るのを待つ間").toBe(false);
    later(5 * MIN);
    expect((await desk.approve())["commented"]).toBe(true);
    expect(desk.comments).toHaveLength(101);
    expect(await saved()).toMatchObject({ comment_id: 200 });
  });

  it("知らせが届かない・GitHub を読めないときも承認は残り、もう一度押すとすぐに書く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    desk.down = true;
    const first = await desk.approve();
    expect(first).toMatchObject({ approved: true, commented: false });
    desk.down = false;
    desk.listing = 503;
    expect((await desk.approve())["commented"]).toBe(false);
    expect(await saved()).toMatchObject({ revoked_at: null, comment_id: null });
    desk.listing = 200;
    expect(await desk.approve()).toMatchObject({
      approved: false,
      id: first["id"],
      commented: true,
    });
    expect(desk.comments).toHaveLength(1);
  });

  it("コメントを断られても承認は残り、ID を流し直すと書く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    desk.writing = 403;
    const { id, commented } = await desk.approve();
    expect(commented).toBe(false);
    desk.writing = "ok";
    later(5 * MIN);
    expect((await desk.receive({ id })).status).toBe(200);
    expect(desk.comments).toHaveLength(1);
  });

  it.each(["shadow", "paused"] as const)(
    "%s の間は書かず、live に戻して押すと書く",
    async (mode) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      desk.f.mode = mode;
      expect(await desk.approve()).toMatchObject({ approved: true, commented: false });
      expect(desk.comments).toEqual([]);
      desk.f.mode = "live";
      expect((await desk.approve())["commented"]).toBe(true);
    },
  );

  it("知らない・取り消した・期限の切れた・別のリポジトリの ID と、形の合わない本文では書かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    desk.down = true;
    const { id } = await desk.approve();
    const status = async (body: unknown, repository?: string) =>
      (await desk.receive(body, repository)).status;
    expect(await status({ id: crypto.randomUUID() })).toBe(404);
    expect(await status({ id }, "acme/other")).toBe(404);
    expect(await status({ id: "1", issue: 7, text: TEXT })).toBe(400);
    later(30 * 24 * 60 * MIN);
    expect(await status({ id }), "期限切れ").toBe(404);
    vi.setSystemTime(NOW);
    await env.DB.prepare("UPDATE policy_approvals SET revoked_at = ?").bind(NOW).run();
    expect(await status({ id }), "取り消し").toBe(404);
    expect(desk.comments).toEqual([]);
  });
});
