/**
 * 判定用の Routine での、作られた Issue のラベル付け（src/dispatch/issue-label.ts・issue-label-routine.ts）。
 * セッションは、このテストが演じる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleAskClaim, handleAskDone, handleAskFile } from "../../src/dispatch/ask-endpoints.ts";
import { labelRetryDelay } from "../../src/dispatch/core/issue-label.ts";
import { clearRecords } from "./support/factory.ts";
import {
  askCall,
  type Call,
  type Json,
  NOW,
  REPO,
  reply,
  runRisk,
  world,
} from "./support/risk-world.ts";
import { newKey, storeAskRoutine, storeClaudeKeys } from "./support/stored-port.ts";

const DEADLINE = 20 * 60;
const later = NOW + DEADLINE * 1000;
const DONE = { acked: true, retried: null };
const WAIT = { acked: false, retried: DEADLINE };
const BODY = "本文-SECRET-MARK";
const CHOSEN = { risk: "risk:moderate", effort: "effort:medium", priority: "priority:p2" };
const LABELS = Object.values(CHOSEN);
const OTHER = { risk: "risk:minor", effort: "effort:low", priority: "priority:p3" };
const READ = { GITHUB_READ_TOKEN: "test-read-token-not-real" };
const LIVE = { ...READ, DIRECTOR_MODE: "live", ISSUE_LABEL_WRITE: "true" };
const PAUSED = { over: { ...LIVE, DIRECTOR_MODE: "paused" } };

type Given = {
  issue?: Json;
  /** Issue の読みの答え（null なら、いつもの答え） */
  read?: () => Response | null;
  /** 書いた人の権限の答え */
  permission?: () => Response;
  /** ラベルを付ける呼び出しの答え（順に。尽きたら 200） */
  writes?: number[];
  fire?: () => Response;
  claude?: (call: Call) => Response | Promise<Response>;
};

const byClaude = (chosen: Json = OTHER, over: Json = {}): Response =>
  reply({ content: [{ type: "text", text: JSON.stringify(chosen) }], ...over });

/** 付けたラベルを覚える偽の GitHub */
function issueWorld({ issue, read, permission, writes = [], fire, claude }: Given = {}) {
  const on: string[] = [];
  const added: string[][] = [];
  const w = world({
    ...(fire && { fire }),
    claude: claude ?? (() => byClaude()),
    routes: {
      "issues/7": () =>
        read?.() ??
        Response.json({
          number: 7,
          state: "open",
          title: "題",
          body: BODY,
          labels: on.map((name) => ({ name })),
          user: { login: "Boss", type: "User" },
          author_association: "OWNER",
          ...issue,
        }),
      "issues/7/labels": ({ body }) => {
        const status = writes.shift() ?? 200;
        if (status === 200) {
          added.push(body["labels"]);
          on.push(...body["labels"]);
        }
        return Response.json([], { status });
      },
      "collaborators/dev/permission":
        permission ?? (() => Response.json({ permission: "write", role_name: "write" })),
    },
  });
  return { ...w, added, on };
}
type World = ReturnType<typeof issueWorld>;

let key: Awaited<ReturnType<typeof newKey>>;
const run = (w: World, given: Json = {}) =>
  runRisk(w, key.privateJwk, {
    over: LIVE,
    ...given,
    body: { kind: "issue-label", issue: 7 },
  });
const call = (w: World, handle: typeof handleAskClaim, given: Json = {}) =>
  askCall(w, key.privateJwk, handle, { over: LIVE, ...given });
const row = () => env.DB.prepare("SELECT * FROM issue_label_runs WHERE issue = 7").first<Json>();
const storeRow = (result: string) =>
  env.DB.prepare(
    "INSERT INTO issue_label_runs (repository, issue, result, labels, updated_at) VALUES (?, 7, ?, ?, 1)",
  )
    .bind(REPO, result, LABELS.join(","))
    .run();
const noKeys = () => env.DB.exec("DELETE FROM claude_keys");
const outsider = { user: { login: "dev", type: "User" }, author_association: "NONE" };

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await clearRecords();
  key = await newKey();
  await storeAskRoutine(key.publicJwk, "acme");
  await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec(
    "DELETE FROM claude_keys; DELETE FROM ask_routines; DELETE FROM label_instructions",
  );
});

describe("判定用の Routine でのラベル付け", () => {
  it("キーが無くても、起動して材料を渡し、答えたラベルを付ける。本文は残さない", async () => {
    await noKeys();
    await env.DB.exec(
      "INSERT INTO label_instructions (repository, instructions, changed_by, changed_at) VALUES ('acme/app', '決済は重く見る', 'boss', 1)",
    );
    const w = issueWorld();
    expect(await run(w)).toEqual(WAIT);
    expect(await row()).toMatchObject({ result: "waiting", labels: "", source: null });
    expect(JSON.stringify(w.fired()[0]?.body)).not.toContain(BODY);

    const { body } = await call(w, handleAskClaim);
    expect(body).toMatchObject({
      claimed: true,
      material: { title: "題", body: BODY, truncated: false },
    });
    expect(Object.keys(body["material"])).toEqual(["title", "body", "truncated"]);
    expect(body["guide"]).toMatch(/risk:critical[\s\S]*決済は重く見る/u);
    expect(body["guide"]).not.toContain(BODY);
    expect((await call(w, handleAskFile, { path: "README.md" })).body).toHaveProperty("problem");

    const wrong = { ...CHOSEN, priority: "priority:p0" };
    expect((await call(w, handleAskDone, { answer: wrong })).status).toBe(400);
    expect(w.added).toEqual([]);
    expect((await call(w, handleAskDone, { answer: CHOSEN })).status).toBe(200);
    expect(w.added).toEqual([LABELS]);
    const saved = await row();
    expect(saved).toMatchObject({
      result: "written",
      labels: LABELS.join(","),
      added: LABELS.join(","),
      source: "routine",
      model: null,
      key_tail: null,
      calls: 0,
    });
    const asks = (await env.DB.prepare("SELECT * FROM routine_asks").all()).results;
    expect(JSON.stringify([saved, asks])).not.toContain(BODY);

    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(w.added).toHaveLength(1);
  });

  it("起動できなければ、すぐに Claude API で見立てる", async () => {
    const w = issueWorld({ fire: () => Response.json({}, { status: 429 }) });
    expect(await run(w)).toEqual(DONE);
    expect(w.added).toEqual([Object.values(OTHER)]);
    expect(await row()).toMatchObject({ result: "written", source: "claude", key_tail: "AAAA" });
  });

  it("期限までに答えが無ければ Claude API で見立て、遅れた答えでは、ラベルも記録も変えない", async () => {
    const w = issueWorld();
    await run(w);
    await call(w, handleAskClaim);
    expect(await run(w), "重なった依頼は待たない").toEqual(DONE);
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    const before = await row();
    expect(before).toMatchObject({ result: "written", source: "claude" });
    const late = { answer: CHOSEN, now: later };
    expect((await call(w, handleAskDone, late)).status).toBe(401);
    expect(await row()).toEqual(before);
    expect(w.added).toHaveLength(1);
  });

  it("待った後に Claude API が一時的に失敗しても、受け直して見立てる", async () => {
    let nth = 0;
    const w = issueWorld({
      claude: () => (nth++ === 0 ? Response.json({}, { status: 529 }) : byClaude()),
    });
    await run(w);
    const failed = await run(w, { attempts: 2, now: later });
    expect(failed.acked).toBe(false);
    expect(await row()).toMatchObject({ result: "retry", http_status: 529 });
    expect(await run(w, { attempts: 3, now: later + 120_000 })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(await row()).toMatchObject({ result: "written", source: "claude", calls: 2 });
  });

  it("答えを受けたときに GitHub に書けなくても、キューの依頼が、聞き直さずに付ける", async () => {
    await noKeys();
    const w = issueWorld({ writes: [502] });
    await run(w);
    await call(w, handleAskClaim);
    expect((await call(w, handleAskDone, { answer: CHOSEN })).status).toBe(200);
    expect(w.added).toEqual([]);
    expect(await row()).toMatchObject({ result: "chosen", labels: LABELS.join(",") });
    await env.DB.exec("DELETE FROM ask_routines");
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.added).toEqual([LABELS]);
    expect(await row()).toMatchObject({ result: "written", source: "routine" });
  });
});

describe("採る答えは 1 つだけ", () => {
  it("Claude API に聞いている間に Routine の答えが決まれば、そちらを使う", async () => {
    const w = issueWorld({
      claude: async () => {
        // 期限の直前に札を通った答え
        expect((await call(w, handleAskDone, { answer: CHOSEN, now: later - 1 })).status).toBe(200);
        return byClaude();
      },
    });
    await run(w);
    await call(w, handleAskClaim);
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.added).toEqual([LABELS]);
    expect(await row()).toMatchObject({
      result: "written",
      labels: LABELS.join(","),
      source: "routine",
      model: null,
      input_tokens: 1000,
    });
  });

  it("重なった 2 通がどちらも Claude API に聞いても、先に決まったほうだけを使う", async () => {
    let nth = 0;
    const w = issueWorld({
      claude: async () => {
        nth++;
        if (nth > 1) return byClaude(CHOSEN);
        expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
        return byClaude(OTHER);
      },
    });
    await run(w);
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.asked()).toHaveLength(2);
    expect(w.added).toEqual([LABELS]);
    expect(await row()).toMatchObject({ result: "written", labels: LABELS.join(","), calls: 2 });
  });

  it("Claude API が断る間に Routine の答えが決まれば、失敗で上書きしない", async () => {
    const w = issueWorld({
      writes: [502],
      claude: async () => {
        await call(w, handleAskDone, { answer: CHOSEN, now: later - 1 });
        return Response.json({}, { status: 401 });
      },
    });
    await run(w);
    await call(w, handleAskClaim);
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.added).toEqual([LABELS]);
    expect(await row()).toMatchObject({ result: "written", source: "routine" });
  });
});

describe("起動しない・待たないとき", () => {
  it.each([
    ["無い", () => Response.json({ permission: "read", role_name: "read" }), outsider],
    ["聞けない", () => Response.json({}, { status: 500 }), outsider],
    [
      "内の人でも読むだけ",
      () => Response.json({ permission: "read", role_name: "read" }),
      { ...outsider, author_association: "COLLABORATOR" },
    ],
  ])("書き込みの権限が%s人の Issue では起動せず、キーで見立てる", async (_, permission, issue) => {
    const w = issueWorld({ permission, issue });
    expect(await run(w)).toEqual(DONE);
    expect(w.calls.filter((c) => c.url.pathname.endsWith("/dev/permission"))).toHaveLength(1);
    expect(w.fired()).toEqual([]);
    expect(await row()).toMatchObject({ result: "written", source: "claude" });
    await noKeys();
    await env.DB.exec("DELETE FROM issue_label_runs");
    const none = issueWorld({ permission, issue });
    expect(await run(none)).toEqual(DONE);
    expect(none.fired()).toEqual([]);
    expect(none.added).toEqual([]);
    expect(await row()).toMatchObject({ result: "no-key", labels: "" });
  });

  it.each([
    ["書き込みの権限のある人", outsider],
    ["bot", { user: { login: "app[bot]", type: "Bot" }, author_association: "NONE" }],
  ])("%sの Issue では起動する", async (_, issue) => {
    const w = issueWorld({ issue });
    expect(await run(w)).toEqual(WAIT);
    expect(w.fired()).toHaveLength(1);
  });

  it("キーが無く、起動も続けて失敗すれば、3 回で理由を残し、ラベルは付けない", async () => {
    await noKeys();
    const w = issueWorld({ fire: () => Response.json({}, { status: 429 }) });
    expect((await run(w)).retried).toBe(10 * 60);
    expect((await run(w, { attempts: 2, now: NOW + 600_000 })).retried).toBe(60 * 60);
    expect(await run(w, { attempts: 3, now: NOW + 4_200_000 })).toEqual(DONE);
    expect(w.fired()).toHaveLength(3);
    expect(w.added).toEqual([]);
    expect(await row()).toMatchObject({ result: "no-key", labels: "" });
  });

  it("待つ間に Routine もキーも消えたら、理由を残して終える", async () => {
    const w = issueWorld();
    await run(w);
    await env.DB.exec("DELETE FROM claude_keys; DELETE FROM ask_routines");
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(await row()).toMatchObject({ result: "no-key" });
  });

  it("受け直しを使い切っていれば、Routine を待たずにキーで見立てる", async () => {
    const w = issueWorld();
    expect(await run(w, { attempts: 10 })).toEqual(DONE);
    expect(w.fired()).toEqual([]);
    expect(await row()).toMatchObject({ source: "claude" });
  });

  it("待つ間に人がそろえたら、材料を渡さず、聞かずに終える", async () => {
    const w = issueWorld();
    await run(w);
    w.on.push(...LABELS);
    expect((await call(w, handleAskClaim)).body).toEqual({ claimed: false });
    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.asked()).toEqual([]);
    expect(await row()).toMatchObject({ result: "unchanged" });
  });
});

describe("待った後に、書いた人の権限を聞けないとき", () => {
  const refused = () => Response.json({}, { status: 500 });
  const reader = () => Response.json({ permission: "read", role_name: "read" });
  const minutes = (n: number) => later + n * 60_000;

  /** キー無しで待った後、Issue の読みが失敗して、記録が waiting でなくなったところ */
  async function afterFailedRead() {
    await noKeys();
    const now: { read: () => Response | null; permission?: () => Response } = { read: () => null };
    const w = issueWorld({
      issue: outsider,
      permission: () =>
        now.permission?.() ?? Response.json({ permission: "write", role_name: "write" }),
      read: () => now.read(),
    });
    expect(await run(w)).toEqual(WAIT);
    now.read = () => Response.json({}, { status: 502 });
    expect((await run(w, { attempts: 2, now: later })).acked).toBe(false);
    expect(await row()).toMatchObject({ result: "retry", http_status: 502 });
    now.read = () => null;
    return { w, now };
  }

  it("キーが無くても終えずに受け直し、聞けたら起動し直す", async () => {
    const { w, now } = await afterFailedRead();
    now.permission = refused;
    for (const attempts of [3, 4]) {
      const stopped = await run(w, { attempts, now: minutes(attempts) });
      expect(stopped).toEqual({ acked: false, retried: labelRetryDelay(attempts) });
      expect(await row()).toMatchObject({ result: "retry", http_status: null });
      expect(w.fired()).toHaveLength(1);
    }
    delete now.permission;
    expect(await run(w, { attempts: 5, now: minutes(20) })).toEqual(WAIT);
    expect(w.fired()).toHaveLength(2);
    expect(await row()).toMatchObject({ result: "waiting" });
  });

  it("権限が無いと答えられたら、起動せずに終える", async () => {
    const { w, now } = await afterFailedRead();
    now.permission = reader;
    expect(await run(w, { attempts: 3, now: minutes(3) })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(await row()).toMatchObject({ result: "no-key", labels: "" });
  });

  it("キーがあれば、受け直さずにキーで見立てる", async () => {
    const { w, now } = await afterFailedRead();
    await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
    now.permission = refused;
    expect(await run(w, { attempts: 3, now: minutes(3) })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(await row()).toMatchObject({ result: "written", source: "claude" });
  });

  it("使えそうにないキーだけなら受け直し、使い切ったらそのキーで見立てる", async () => {
    const { w, now } = await afterFailedRead();
    await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
    await env.DB.exec("UPDATE claude_keys SET failure = 'billing'");
    now.permission = refused;
    expect(await run(w, { attempts: 3, now: minutes(3) })).toEqual({
      acked: false,
      retried: labelRetryDelay(3),
    });
    expect(w.asked()).toEqual([]);
    expect(await run(w, { attempts: 10, now: minutes(60) })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(await row()).toMatchObject({ result: "written", source: "claude" });
  });

  it("受け直しを使い切れば、聞かずに終える", async () => {
    const { w, now } = await afterFailedRead();
    now.permission = refused;
    expect(await run(w, { attempts: 10, now: minutes(60) })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    expect(await row()).toMatchObject({ result: "no-key" });
  });
});

describe("止め札と影", () => {
  it("止め札では、起動も Claude API への問いもせず、答えも受けない", async () => {
    const w = issueWorld();
    expect(await run(w, PAUSED)).toEqual(DONE);
    expect(w.calls).toEqual([]);
    await run(w);
    await call(w, handleAskClaim);
    expect((await call(w, handleAskDone, { answer: CHOSEN, ...PAUSED })).status).toBe(409);
    expect(w.added).toEqual([]);
  });

  it("待つ間に止め札にして期限が来たら、止めたことを残して終え、動かし直しても続けない", async () => {
    const w = issueWorld();
    await run(w);
    const calls = w.calls.length;
    expect(await run(w, { ...PAUSED, attempts: 2, now: later })).toEqual(DONE);
    const stopped = await row();
    expect(stopped).toMatchObject({ result: "paused", labels: "", updated_at: later });
    expect(await run(w, { attempts: 2, now: later + 1 })).toEqual(DONE);
    expect(w.calls).toHaveLength(calls);
    expect(await row()).toEqual(stopped);
  });

  it.each(["calling", "retry", "chosen"])(
    "途中の記録（%s）も、選んだものを残して終える",
    async (result) => {
      await storeRow(result);
      const w = issueWorld();
      expect(await run(w, PAUSED)).toEqual(DONE);
      expect(w.calls).toEqual([]);
      expect(await row()).toMatchObject({ result: "paused", labels: LABELS.join(",") });
    },
  );

  it("止め札では、記録の無い Issue に何も残さず、終わった記録も変えない", async () => {
    const w = issueWorld();
    expect(await run(w, PAUSED)).toEqual(DONE);
    expect(await row()).toBeNull();
    await storeRow("written");
    const before = await row();
    expect(await run(w, PAUSED)).toEqual(DONE);
    expect(await row()).toEqual(before);
    expect(w.calls).toEqual([]);
  });

  it("止めたことを D1 に書けなければ、捨てずに受け直す", async () => {
    await storeRow("waiting");
    const w = issueWorld();
    const DB = {
      prepare: (sql: string) => {
        if (sql.startsWith("INSERT")) throw new Error("D1 に書けない");
        return env.DB.prepare(sql);
      },
    };
    const over = { ...PAUSED.over, DB };
    expect(await run(w, { over, attempts: 2 })).toEqual({
      acked: false,
      retried: labelRetryDelay(2),
    });
    expect(await row()).toMatchObject({ result: "waiting" });
    expect(await run(w, { ...PAUSED, attempts: 3 })).toEqual(DONE);
    expect(await row()).toMatchObject({ result: "paused" });
  });

  it.each([
    ["影", { ...LIVE, DIRECTOR_MODE: "shadow" }],
    ["付ける設定が無いとき", { ...READ, DIRECTOR_MODE: "live" }],
  ])("%sでは、Routine の答えを記録するだけ", async (_, over) => {
    const w = issueWorld();
    await run(w, { over });
    await call(w, handleAskClaim, { over });
    expect((await call(w, handleAskDone, { answer: CHOSEN, over })).status).toBe(200);
    expect(w.added).toEqual([]);
    expect(await row()).toMatchObject({
      result: "recorded",
      labels: LABELS.join(","),
      source: "routine",
    });
  });
});
