import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { vi } from "vitest";

import type { Port } from "../../console/src/lib/api.ts";
import { getRouter } from "../../console/src/router.tsx";

// サーバーの側とブラウザの側の書き分けは、Start の Vite プラグインが組み立てるときに片方だけを残す。ここでは、ブラウザの側を残す
vi.mock("@tanstack/react-start", () => {
  const isomorphic = { server: () => isomorphic, client: <T,>(run: T): T => run };
  return { createIsomorphicFn: () => isomorphic, getGlobalStartContext: () => undefined };
});

type Answer = { status?: number; body: unknown };
type Sent = { path: string; method: string; headers: Headers; body: unknown };

/** 偽の API（src/console/ の答えの形）。`<method> <道>` ごとの答えを、テストが足す・替える */
export class FakeApi {
  readonly answers = new Map<string, () => Answer>();
  private expired = false;
  private readonly hanging = new Set<string>();
  /** 書き込みの要求 */
  readonly sent: Sent[] = [];

  on(asked: string, body: unknown, status = 200): this {
    this.answers.set(asked, () => ({ status, body }));
    return this;
  }

  /** Cloudflare Access が、ログインの画面へ転送する */
  expireAccess(): void {
    this.expired = true;
  }

  /** 答えを返さないままにする */
  hang(asked: string): this {
    this.hanging.add(asked);
    return this;
  }

  install(): this {
    vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
      if (this.expired) {
        if (init.redirect !== "manual") return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve({ type: "opaqueredirect", ok: false, status: 0 });
      }
      const method = init.method ?? "GET";
      if (method !== "GET") {
        const body: unknown = JSON.parse(String(init.body));
        this.sent.push({ path, method, headers: new Headers(init.headers), body });
      }
      if (this.hanging.has(`${method} ${path}`)) return new Promise(() => {});
      const answer = this.answers.get(`${method} ${path}`);
      if (answer === undefined) return Promise.reject(new TypeError(`答えの無い要求: ${path}`));
      const { status = 200, body } = answer();
      return Promise.resolve(Response.json(body, { status }));
    });
    return this;
  }
}

export const portOf = (over: Partial<Port> = {}): Port => ({
  login: "dev-a",
  repository: "acme/app",
  kind: "implement",
  slot: 0,
  label: "work",
  token_tail: "QX42",
  updated_at: 1_800_000_000_000,
  current: true,
  last: null,
  ...over,
});

export const repository = (over: Record<string, unknown> = {}) => ({
  repository: "Acme/app",
  admin: true,
  mode: "shadow",
  ports: 1,
  tools: [],
  warnings: [],
  ...over,
});

export const portsAnswer = (over: Record<string, unknown> = {}) => ({
  login: "dev-a",
  ready: true,
  registered: true,
  repositories: ["Acme/app"],
  without: [],
  ports: [portOf()],
  ...over,
});

export const modesAnswer = (over: Record<string, unknown> = {}) => ({
  repositories: [repository()],
  unregistered: [],
  ...over,
});

export const PORTS = "/api/accounts/acme/ports";
export const RECENT = "/api/accounts/acme/timeline?repository=Acme%2Fapp";
export const RESTS = "/api/accounts/acme/rests";
export const PORT_ORDER = "/api/accounts/acme/port-order";
export const OWN_PORT_ORDER = "/api/accounts/acme/own-port-order";
export const MODES = "/api/accounts/acme/repositories";

export const portOrderAnswer = (order: string | null, admin = true) => ({
  order: "first",
  repositories: [{ repository: "Acme/app", admin, order }],
});

/** choices は、ログイン名ごとの、自分で選んだ使い方 */
export const ownPortOrderAnswer = (choices: Record<string, string> = {}) => ({
  repositories: [
    {
      repository: "Acme/app",
      choices: Object.entries(choices).map(([login, order]) => ({ login, order })),
    },
  ],
});

/** 管理する人が、アカウント acme に入ったときの答え */
export const adminApi = (): FakeApi =>
  new FakeApi()
    .on("GET /api/me", { login: "dev-a", accounts: ["acme", "other"], others: [] })
    .on("GET /api/apps", { admin: true, apps: [], installs: [] })
    .on(`GET ${PORTS}`, portsAnswer())
    .on(`GET ${MODES}`, modesAnswer())
    .on(`GET ${RECENT}`, { items: [], next: null })
    .on("GET /api/accounts/acme/limits", { total: null, total_known: true, repositories: [] })
    .on("GET /api/accounts/acme/own-limits", { registered: true, repositories: [] })
    .on(`GET ${PORT_ORDER}`, portOrderAnswer("first"))
    .on(`GET ${OWN_PORT_ORDER}`, ownPortOrderAnswer())
    .on(`GET ${RESTS}`, { now: 0, repositories: [] })
    .on("GET /api/accounts/acme/merge", { repositories: [] })
    .on("GET /api/accounts/acme/local-ci", { repositories: [] })
    .on("GET /api/accounts/acme/trunk", { repositories: [] })
    .on("GET /api/accounts/acme/status", { repositories: [] })
    .on("GET /api/accounts/acme/policies", { repositories: [] })
    .on("GET /api/accounts/acme/splits", { repositories: [] })
    .on("GET /api/accounts/acme/claude", {
      admin: false,
      ready: true,
      keys: [],
      runs: [],
      opinions: [],
    })
    .on("GET /api/accounts/acme/ask-routine", { admin: false, ready: true, routine: null })
    .install();

/** 画面の全体を、document に描く（外枠が html から描くため） */
export async function openAt(path: string, { narrow = false } = {}) {
  vi.stubGlobal("scrollTo", () => {});
  // jsdom は画面の幅を測らない。広い画面として描く
  const media = { matches: narrow, addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal("matchMedia", () => media);
  const router = getRouter();
  router.update({ history: createMemoryHistory({ initialEntries: [path] }) });
  await router.load();
  render(<RouterProvider router={router} />, { container: document });
  return router;
}
