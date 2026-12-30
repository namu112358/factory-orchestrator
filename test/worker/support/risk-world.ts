/**
 * PR の危なさの判定と、判定用の Routine でのラベル付けのテストの台。GitHub・Claude API・Routine の起動は偽物で、キーは作り物
 */
import { env } from "cloudflare:workers";

import type { Deps } from "../../../src/dispatch/deps.ts";
import { handleIssueLabelBatch } from "../../../src/dispatch/issue-label.ts";

export const REPO = "Acme/app";
export const NOW = 1_800_000_000_000;
export const SHA = "a".repeat(40);
export const BASE = "b".repeat(40);
const LIMIT =
  "You have reached your specified workspace API usage limits. You will regain access on 2027-01-01.";

export type Json = Record<string, any>;
export type Call = { url: URL; method: string; accept: string; key: string; body: Json };

export const reply = (over: Json = {}, risk = "minor"): Response =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: JSON.stringify({ risk, reasons: ["理由"] }) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 50 },
    ...over,
  });
export const limited = () =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message: LIMIT } },
    { status: 400 },
  );
export const reading = (path: string) =>
  reply({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path } }],
  });

type World = {
  /** false なら、基準のファイルが無い */
  criteria?: false;
  pull?: Json;
  files?: Record<string, string>;
  changed?: string[];
  diff?: Response;
  /** 判定用の Routine の `/fire` の答え。Response を投げれば、届かない */
  fire?: () => Response;
  claude?: (call: Call, nth: number) => Response | Promise<Response>;
  /** 足す GitHub の口（リポジトリの後のパスごと） */
  routes?: Record<string, (call: Call) => Response>;
};

/** 登録した Routine の送り先（test/worker/support/stored-port.ts の STORED_URL） */
const FIRE_HOST = "fire.invalid";
const CRITERIA = ".github/risk/criteria.md";

const plain = (text: string) =>
  new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });

export function world(w: World = {}) {
  const calls: Call[] = [];
  const files: Record<string, string> = {
    ...(w.criteria === false ? {} : { [CRITERIA]: "基準の文" }),
    ...w.files,
  };
  const claudeCalls = () => calls.filter((c) => c.url.host === "api.anthropic.com");
  const contents = (name: string): Response => {
    const text = files[name];
    if (text === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    return text === "LISTING"
      ? Response.json([{ name: "a.ts", download_url: "https://example.test/a.ts?token=x" }])
      : plain(text);
  };
  const pull = {
    number: 7,
    state: "open",
    draft: false,
    title: "題",
    body: "Closes #3",
    changed_files: 1,
    head: { ref: "dev/x", sha: SHA, repo: { full_name: REPO } },
    base: { ref: "main", sha: BASE, repo: { full_name: REPO } },
    ...w.pull,
  };
  const changed = (w.changed ?? ["src/a.ts"]).map((filename) => ({ filename, status: "modified" }));
  const routes = new Map<string, (call: Call) => Response>([
    ["pulls/7", () => Response.json(pull)],
    ["pulls/7.diff", () => w.diff ?? plain("差分の中身")],
    ["pulls/7/files", () => Response.json(changed)],
    ["issues/3", () => Response.json({ number: 3, title: "頼みの題", body: "頼みの本文" })],
    ["issues/404", () => Response.json({ message: "無い" }, { status: 404 })],
    ["issues/410", () => Response.json({ message: "無い" }, { status: 410 })],
    ...Object.entries(w.routes ?? {}),
  ]);
  const github = (call: Call): Response => {
    const { url, accept } = call;
    const path = decodeURIComponent(url.pathname).replace(`/repos/${REPO}/`, "");
    if (path.startsWith("contents/")) return contents(path.slice("contents/".length));
    const route = routes.get(accept.includes("diff") ? `${path}.diff` : path);
    if (route === undefined) throw new Error(`知らない口: ${path}`);
    return route(call);
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const text = await request.text();
    const call = {
      url: new URL(request.url),
      method: request.method,
      accept: request.headers.get("accept") ?? "",
      key: request.headers.get("authorization") ?? "",
      body: text === "" ? {} : (JSON.parse(text) as Json),
    };
    calls.push(call);
    if (call.url.host === FIRE_HOST) return (w.fire ?? (() => Response.json({})))();
    if (call.url.host !== "api.anthropic.com") return github(call);
    return (w.claude ?? (() => reply()))(call, claudeCalls().length);
  };
  const fired = () => calls.filter((c) => c.url.host === FIRE_HOST);
  return { fetch: fetch as typeof globalThis.fetch, calls, asked: claudeCalls, fired };
}

export const riskEnv = (privateJwk: string, over: Json = {}): Env =>
  ({
    ...env,
    GITHUB_REPOSITORY: REPO,
    DIRECTOR_MODE: "live",
    FIRE_PORTS_PRIVATE_KEY: privateJwk,
    ...over,
  }) as unknown as Env;

export async function runRisk(
  w: ReturnType<typeof world>,
  privateJwk: string,
  { sha = SHA, attempts = 1, now = NOW, over = {}, body = {} } = {},
) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body: { kind: "pull-risk", pr: 7, sha, ...body },
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  const scoped = riskEnv(privateJwk, over);
  await handleIssueLabelBatch({ messages: [message] } as unknown as MessageBatch<unknown>, scoped, {
    fetch: w.fetch,
    now: () => now,
  });
  return state;
}

/** 起動したセッションとして、判定用の Routine の口を呼ぶ */
export async function askCall(
  w: Pick<ReturnType<typeof world>, "fetch" | "fired">,
  privateJwk: string,
  handle: (request: Request, env: Env, deps: Partial<Deps>) => Promise<Response>,
  { now = NOW + 1, token, over = {}, ...body }: Json = {},
): Promise<{ status: number; body: Json }> {
  const start = startOf(w);
  const request = new Request("https://worker.example/ask", {
    method: "POST",
    headers: { "x-factory-claim-token": token ?? start["claim_token"] },
    body: JSON.stringify({ ask: start["ask"], ...body }),
  });
  const deps = { fetch: w.fetch, now: () => now };
  const response = await handle(request, riskEnv(privateJwk, over), deps);
  return { status: response.status, body: await response.json<Json>() };
}

/** 最後の起動の文 */
export const startOf = (w: Pick<ReturnType<typeof world>, "fired">): Json =>
  JSON.parse(w.fired().at(-1)?.body["text"]) as Json;

export const riskRows = async () =>
  (await env.DB.prepare("SELECT * FROM pull_risk_runs").all()).results;
