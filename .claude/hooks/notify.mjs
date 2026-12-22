#!/usr/bin/env node
// 入力の項目（session_id・hook_event_name・tool_name）は https://code.claude.com/docs/en/hooks による。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isMain, readClaim, runCredential, scopedBase } from "./owner-guard.mjs";

const KIND_BY_HOOK = {
  PostToolUse: "alive",
  Notification: "waiting",
  PermissionDenied: "denied",
  Stop: "stop",
  SessionEnd: "end",
};
const TOOL_HOOKS = new Set(["PostToolUse", "PermissionDenied"]);
const THROTTLE_MS = 60_000;
const TIMEOUT_MS = 3_000;
const SESSION_END_TIMEOUT_MS = 1_200;
const MAX_FIELD = 200;

const clip = (v) => (typeof v === "string" && v ? v.slice(0, MAX_FIELD) : undefined);

function positiveInt(text, min) {
  const n = Number.parseInt(text ?? "", 10);
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
}

function factoryFields(env) {
  const fields = {};
  const issue = positiveInt(env.FACTORY_ISSUE, 1);
  const round = positiveInt(env.FACTORY_ROUND, 0);
  if (issue !== undefined) fields.issue = issue;
  if (round !== undefined) fields.round = round;
  return fields;
}

/**
 * 知らせの中身（種類・セッションの ID・フックの名前・道具の名前・時刻・Issue の番号と回）だけを作る。知らせない入力は null
 * @param {any} input フックの標準入力の JSON
 * @param {Record<string, string | undefined>} env
 * @param {Date} now
 */
export function buildSignal(input, env, now = new Date()) {
  const hook = input?.hook_event_name;
  const sessionId = clip(input?.session_id);
  if (typeof hook !== "string" || !Object.hasOwn(KIND_BY_HOOK, hook) || !sessionId) return null;
  const tool = TOOL_HOOKS.has(hook) ? clip(input?.tool_name) : undefined;
  return {
    kind: KIND_BY_HOOK[hook],
    session_id: sessionId,
    hook,
    ...(tool ? { tool } : {}),
    at: now.toISOString(),
    ...factoryFields(env),
  };
}

/**
 * 前に送ってから 60 秒たっていなければ true
 * @param {number} lastSentMs
 * @param {number} nowMs
 */
export function isThrottled(lastSentMs, nowMs) {
  const elapsed = nowMs - lastSentMs;
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < THROTTLE_MS;
}

function stateFile(dir, sessionId) {
  const id = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return join(dir, `factory-signal-${id}.json`);
}

function readLastSent(file) {
  try {
    return Number(JSON.parse(readFileSync(file, "utf8")).sentAt);
  } catch {
    return Number.NaN;
  }
}

function recordSent(dir, file, nowMs) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ sentAt: nowMs }));
  } catch {
    return;
  }
}

function claimSlot(dir, sessionId, nowMs) {
  const file = stateFile(dir, sessionId);
  if (isThrottled(readLastSent(file), nowMs)) return false;
  recordSent(dir, file, nowMs);
  return true;
}

async function post(send, url, key, signal) {
  const timeout = signal.hook === "SessionEnd" ? SESSION_END_TIMEOUT_MS : TIMEOUT_MS;
  try {
    const res = await send(`${url}/signal`, {
      method: "POST",
      // 鍵は口ごとのヘッダで送る（クラウドの環境では、プロキシが同じホストへの Authorization に OTLP の鍵を差し込むため）
      headers: { "content-type": "application/json", "x-factory-signal-key": key },
      body: JSON.stringify(signal),
      signal: AbortSignal.timeout(timeout),
      redirect: "error",
    });
    return res?.ok === false ? "failed" : "sent";
  } catch {
    return "failed";
  }
}

function withDefaults(deps) {
  return {
    env: deps.env ?? process.env,
    now: deps.now ?? Date.now,
    stateDir: deps.stateDir ?? tmpdir(),
    send: deps.send ?? fetch,
    claim: deps.claim ?? readClaim,
    origin: deps.origin,
  };
}

/**
 * 送り先と鍵が無ければ通信しない。失敗しても投げない
 * @param {unknown} input
 * @param {{ env?: Record<string, string | undefined>, now?: () => number, stateDir?: string, send?: (url: string, init: any) => Promise<any>, claim?: (env: Record<string, string | undefined>) => any, origin?: () => string | null }} deps
 * @returns {Promise<"skipped" | "throttled" | "sent" | "failed">}
 */
export async function run(input, deps = {}) {
  const { env, now, stateDir, send, claim, origin } = withDefaults(deps);
  const { FACTORY_SIGNAL_URL: url, FACTORY_SIGNAL_KEY: key } = env;
  const nowMs = now();
  const signal = url && key ? buildSignal(input, env, new Date(nowMs)) : null;
  if (!signal) return "skipped";
  if (signal.kind === "alive" && !claimSlot(stateDir, signal.session_id, nowMs)) return "throttled";
  // 回を取ったセッションは、回を取ったリポジトリの受け口に送る（owner-guard.mjs の scopedBase）
  const answer = claim(env);
  return post(send, scopedBase(url, runCredential(answer) ? answer : null, origin), key, signal);
}

async function readInput() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  if (!process.env.FACTORY_SIGNAL_URL || !process.env.FACTORY_SIGNAL_KEY) return;
  await run(await readInput());
}

if (isMain(import.meta.url)) {
  await main().catch(() => undefined);
  process.exit(0);
}
