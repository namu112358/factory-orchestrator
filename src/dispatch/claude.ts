import Anthropic, { APIError } from "@anthropic-ai/sdk";

import { claudeErrorCode, type ClaudeError } from "./core/claude-keys.ts";

/**
 * Claude API の口。送り先は固定で、環境の値でも画面からでも変えられない（登録したキーを、よそへ送らせない）。
 * やり直しは呼ぶ側（キュー）が数えるので、SDK にはさせない。SDK のログは、要求の中身を出しうるので切る
 */
export const claudeClient = (apiKey: string, fetcher: typeof fetch, timeoutMs: number): Anthropic =>
  new Anthropic({
    apiKey,
    authToken: null,
    baseURL: "https://api.anthropic.com",
    fetch: (input, init) => fetcher(input, init),
    fetchOptions: { redirect: "manual" },
    maxRetries: 0,
    timeout: timeoutMs,
    logLevel: "off",
  });

/**
 * 失敗の HTTP の番号。届かなかったら null。200 でも JSON でない答えは、SDK が SyntaxError を投げる。その文は答えの断片を
 * 含むので、投げ直してログに出させず、届かなかったものとして扱う。Claude API の外の誤り（こちらのコードの誤り）は投げ直す
 */
export function claudeStatus(error: unknown): number | null {
  if (error instanceof APIError) return error.status ?? null;
  if (error instanceof SyntaxError) return null;
  throw error;
}

/** Claude API が番号を返して断ったか。届かなかった・時間切れなら、費用がかかったかは分からない */
export const wasRefused = (error: unknown): boolean =>
  error instanceof APIError && error.status !== undefined;

/** 答えの Retry-After（秒）。無い・数でなければ null */
function claudeRetryAfter(error: unknown): number | null {
  if (!(error instanceof APIError)) return null;
  const seconds = Number(error.headers?.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** 答えの中の誤りの文。問いの中身を含みうるので、見分けるだけに使い、出さない */
function claudeMessage(error: APIError): string {
  const body = error.error as { error?: { message?: unknown } } | undefined;
  const message = body?.error?.message;
  return typeof message === "string" ? message : "";
}

export const claudeErrorOf = (error: unknown): ClaudeError => ({
  status: claudeStatus(error),
  code: error instanceof APIError ? claudeErrorCode(error.errorCode, claudeMessage(error)) : null,
  retryAfter: claudeRetryAfter(error),
});
