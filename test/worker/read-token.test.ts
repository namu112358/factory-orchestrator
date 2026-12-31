/**
 * GitHub を読む・書くトークンの決め方（GitHub App があれば App、無ければ個人のトークン）。鍵と値はすべて作り物。
 */
import { env as workerVars } from "cloudflare:test";
import { jwtVerify } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { syncLabels } from "../../src/dispatch/labels.ts";
import {
  appFrom,
  appInstallationPermissions,
  appJwt,
  appOwner,
  forgetReadTokens,
  mintAppToken,
  readToken,
  sourcedReadToken,
  writeToken,
  type WriteTokenEnv,
} from "../../src/github/read-token.ts";
import { testAppKey, testAppPem as pem } from "./support/app-key.ts";

const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

/**
 * 偽の GitHub。呼ばれた URL と、トークンを頼んだ本文を残す。App の JWT でない呼び出し（作ったトークンでの書き込み）は、
 * 付いていた authorization を wrote に残して、空のラベルの一覧を返す
 */
const fake = (
  opts: { installation?: number; token?: number; permissions?: Record<string, string> } = {},
) => {
  const asked: string[] = [];
  const requested: unknown[] = [];
  const wrote: string[] = [];
  let made = 0;
  const installationAnswer = (): Response =>
    Response.json(
      { id: 42, ...(opts.permissions ? { permissions: opts.permissions } : {}) },
      { status: opts.installation ?? 200 },
    );
  /** トークンを作る口。頼まれた本文を残し、作るたびに違うトークンを返す */
  const mintAnswer = (body: unknown): Response => {
    requested.push(typeof body === "string" ? JSON.parse(body) : null);
    made++;
    return Response.json(
      { token: `app-token-${made}`, expires_at: new Date(NOW + HOUR).toISOString() },
      { status: opts.token ?? 201 },
    );
  };
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const authorization = String(headers.get("authorization"));
    // Octokit は JWT（3 つに区切られたトークン）を bearer で送る
    if (!/^bearer ey/iu.test(authorization)) {
      wrote.push(authorization);
      return Promise.resolve(Response.json([]));
    }
    asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return Promise.resolve(
      url.endsWith("/installation") ? installationAnswer() : mintAnswer(init?.body),
    );
  }) as typeof fetch;
  return { asked, requested, wrote, fetcher };
};

const app = async (extra: Partial<WriteTokenEnv> = {}): Promise<WriteTokenEnv> => ({
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: await pem(),
  GITHUB_REPOSITORY: "example-owner/example-app",
  ...extra,
});

beforeEach(() => forgetReadTokens());

describe("readToken", () => {
  it("App の値が無ければ、GitHub を呼ばずに GITHUB_READ_TOKEN を返す", async () => {
    const api = fake();
    expect(await readToken({ GITHUB_READ_TOKEN: "pat" }, api.fetcher, NOW)).toBe("pat");
    expect(await readToken({}, api.fetcher, NOW)).toBeUndefined();
    expect(api.asked).toEqual([]);
  });

  it("App があれば、見るリポジトリのインストールのトークンを作り、切れる前まで使い回す", async () => {
    const api = fake();
    const env = await app({ GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(env, api.fetcher, NOW)).toBe("app-token-1");
    expect(api.asked).toEqual([
      "GET /repos/example-owner/example-app/installation",
      "POST /app/installations/42/access_tokens",
    ]);
    expect(await readToken(env, api.fetcher, NOW + 50 * 60_000)).toBe("app-token-1");
    expect(api.asked).toHaveLength(2);
    expect(await readToken(env, api.fetcher, NOW + 56 * 60_000), "切れる 5 分前から作り直す").toBe(
      "app-token-2",
    );
  });

  it("トークンを作れなければ GITHUB_READ_TOKEN に倒し、1 分は GitHub を呼び直さない", async () => {
    const api = fake({ installation: 404 });
    const env = await app({ GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(env, api.fetcher, NOW)).toBe("pat");
    expect(await readToken(env, api.fetcher, NOW + 30_000)).toBe("pat");
    expect(api.asked).toEqual(["GET /repos/example-owner/example-app/installation"]);
    await readToken(env, api.fetcher, NOW + 61_000);
    expect(api.asked).toHaveLength(2);
  });

  it("出所は、使うトークンに合わせる。どのトークンも無ければ、次に読める App にする", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const of = async (env: WriteTokenEnv, installation = 200) => {
      forgetReadTokens();
      return await sourcedReadToken(env, fake({ installation }).fetcher, NOW);
    };
    const personal = { token: "pat", source: "personal" };
    const both = await app({ GITHUB_READ_TOKEN: "pat" });
    expect(await of({ GITHUB_READ_TOKEN: "pat" })).toEqual({ ...personal, fellBack: false });
    expect(await of(both)).toEqual({ token: "app-token-1", source: "app", fellBack: false });
    expect(await of(both, 500)).toEqual({ ...personal, fellBack: true });
    expect(await of(await app(), 500)).toEqual({
      token: undefined,
      source: "app",
      fellBack: false,
    });
  });

  it("App の値が片方だけ・鍵が読めないときも、GITHUB_READ_TOKEN に倒す", async () => {
    const api = fake();
    expect(
      await readToken({ GITHUB_APP_ID: "12345", GITHUB_READ_TOKEN: "pat" }, api.fetcher, NOW),
    ).toBe("pat");
    const broken = await app({ GITHUB_APP_PRIVATE_KEY: "鍵ではない", GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(broken, api.fetcher, NOW)).toBe("pat");
    expect(api.asked).toEqual([]);
  });

  it("App に書き込みの権限が入っていても、読むトークンは読むだけを頼む", async () => {
    const api = fake({ permissions: { issues: "write", metadata: "read", checks: "read" } });
    await readToken(await app(), api.fetcher, NOW);
    expect(api.requested).toEqual([
      {
        repositories: ["example-app"],
        permissions: { checks: "read", issues: "read", metadata: "read" },
      },
    ]);
  });
});

describe("writeToken", () => {
  const ISSUE = { issues: "write" } as const;

  it("App の値が無ければ、GitHub を呼ばずに GITHUB_WRITE_TOKEN を返す", async () => {
    const api = fake();
    expect(
      await writeToken({ GITHUB_WRITE_TOKEN: "pat" }, api.fetcher, NOW, {
        use: "issue",
        permissions: ISSUE,
      }),
    ).toBe("pat");
    expect(
      await writeToken({}, api.fetcher, NOW, { use: "issue", permissions: ISSUE }),
    ).toBeUndefined();
    expect(api.asked).toEqual([]);
  });

  it("App があれば、使い道の権限と見るリポジトリに絞ったトークンを作り、使い道ごとに控える", async () => {
    const api = fake();
    const env = await app({ GITHUB_WRITE_TOKEN: "pat", GITHUB_READ_TOKEN: "read-pat" });
    expect(await writeToken(env, api.fetcher, NOW, { use: "issue", permissions: ISSUE })).toBe(
      "app-token-1",
    );
    expect(await writeToken(env, api.fetcher, NOW, { use: "issue", permissions: ISSUE })).toBe(
      "app-token-1",
    );
    expect(
      await writeToken(env, api.fetcher, NOW, {
        use: "pull",
        permissions: { pull_requests: "write" },
      }),
      "使い道が違えば、別のトークン",
    ).toBe("app-token-2");
    expect(await readToken(env, api.fetcher, NOW), "読むトークンとも分ける").toBe("app-token-3");
    expect(api.requested.slice(0, 2)).toEqual([
      { repositories: ["example-app"], permissions: { issues: "write" } },
      { repositories: ["example-app"], permissions: { pull_requests: "write" } },
    ]);
  });

  it("トークンを作れなければ（App にその権限が無い 422 も）、GITHUB_WRITE_TOKEN に倒す", async () => {
    const api = fake({ token: 422 });
    const env = await app({ GITHUB_WRITE_TOKEN: "pat" });
    expect(await writeToken(env, api.fetcher, NOW, { use: "issue", permissions: ISSUE })).toBe(
      "pat",
    );
    expect(
      await writeToken(env, api.fetcher, NOW + 30_000, { use: "issue", permissions: ISSUE }),
    ).toBe("pat");
    expect(api.asked, "1 分は GitHub を呼び直さない").toHaveLength(2);
  });

  it("App があるのに作れず、GITHUB_WRITE_TOKEN も無ければ投げる（設定の抜けとして捨てさせない）", async () => {
    const api = fake({ token: 500 });
    await expect(
      writeToken(await app(), api.fetcher, NOW, { use: "issue", permissions: ISSUE }),
    ).rejects.toThrow(/issue/u);
  });
});

describe("App として呼ぶ口", () => {
  it("リポジトリの名前が無くても、App の JWT を作る", async () => {
    const key = await testAppKey();
    const jwt = await appJwt({ GITHUB_APP_ID: "7", GITHUB_APP_PRIVATE_KEY: key.pem }, NOW);
    const read = await jwtVerify(jwt ?? "", key.publicKey, { currentDate: new Date(NOW) });
    expect(read.protectedHeader).toEqual({ alg: "RS256", typ: "JWT" });
    const now = NOW / 1000;
    expect(read.payload).toEqual({ iss: "7", iat: now - 60, exp: now + 540 });
    expect(await appJwt({ GITHUB_APP_ID: "7" }, NOW)).toBeNull();
  });

  it("App の持ち主の答えが待ちの間に返らなければ、諦めて null を返す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const hangs = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("切れた")));
      })) as typeof fetch;
    const owner = await appOwner(
      { GITHUB_APP_ID: "7", GITHUB_APP_PRIVATE_KEY: await pem() },
      hangs,
      { now: NOW, timeoutMs: 20 },
    );
    expect(owner).toBeNull();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("アカウントのインストールの権限", () => {
  /** 1 ページめは 100 件の別のアカウント、2 ページめの先頭が acme。続きのページもいつも 100 件ある */
  const pages = (broken?: number) => {
    const asked: number[] = [];
    const fetcher = ((input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      asked.push(page);
      if (page === broken) return Promise.resolve(Response.json({}, { status: 502 }));
      const list = Array.from({ length: 100 }, (_, i) => ({
        account: { login: page === 2 && i === 0 ? "Acme" : `stranger-${page}-${i}` },
        permissions: { issues: page === 2 && i === 0 ? "write" : "read" },
      }));
      return Promise.resolve(Response.json(list));
    }) as typeof fetch;
    return { asked, fetcher };
  };

  it("2 ページめにあるアカウントの権限を読み、見つけたら続きを読まない", async () => {
    const api = pages();
    expect(await appInstallationPermissions(await app(), api.fetcher, "acme")).toEqual({
      issues: "write",
    });
    expect(api.asked).toEqual([1, 2]);
  });

  it("見つかる前に読めなくなったら null を返す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const api = pages(2);
    expect(await appInstallationPermissions(await app(), api.fetcher, "acme")).toBeNull();
    expect(api.asked).toEqual([1, 2]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("写しの受け手", () => {
  const sync = { issue: 7, seq: 1, add: ["state:working"], remove: [] } as never;

  it("App があれば、ラベルを App のトークンで書く", async () => {
    const api = fake();
    const workerEnv = {
      ...workerVars,
      ...(await app()),
      GITHUB_REPOSITORY: "example-owner/example-app",
    };
    const outcome = await syncLabels(workerEnv as unknown as Env, sync, 1, {
      fetch: api.fetcher,
      now: () => NOW,
    });
    expect(outcome.verdict.kind).toBe("ok");
    expect(api.requested).toEqual([
      { repositories: ["example-app"], permissions: { issues: "write", pull_requests: "write" } },
    ]);
    expect(api.wrote).toEqual(["token app-token-1"]);
  });

  it("App が無ければ、GITHUB_WRITE_TOKEN で書く", async () => {
    const api = fake();
    const workerEnv = { ...workerVars, GITHUB_REPOSITORY: "example-owner/example-app" };
    await syncLabels(workerEnv as unknown as Env, sync, 1, { fetch: api.fetcher, now: () => NOW });
    expect(api.asked).toEqual([]);
    const { GITHUB_WRITE_TOKEN } = workerVars as Env & WriteTokenEnv;
    expect(api.wrote).toEqual([`token ${GITHUB_WRITE_TOKEN}`]);
  });
});

describe("mintAppToken が GitHub に届かないとき", () => {
  it.each([
    ["届かない", new TypeError("network down")],
    ["時間切れ", new DOMException("timed out", "AbortError")],
  ])("%s ときは、インストールを HTTP 0 で読めなかったとする", async (_name, error) => {
    const target = appFrom({
      idName: "GITHUB_APP_ID",
      keyName: "GITHUB_APP_PRIVATE_KEY",
      appId: "12345",
      pem: await pem(),
      repository: "example-owner/example-app",
      api: undefined,
    });
    expect(target).not.toBeNull();
    if (target === null) return;
    const fetcher = (() => Promise.reject(error)) as typeof fetch;
    expect(await mintAppToken(target, fetcher, NOW)).toBe(
      "見るリポジトリに App が入っているかを読めません（HTTP 0）",
    );
  });
});
