/**
 * 管理画面のログインの控え（署名付きの Cookie）。GitHub のログイン名と、その人が入れるアカウント（App のインストール先）を持つ。
 * GitHub のトークンは持たない（ログインのときに名前とアカウントを読んだら捨てる）。Access の人（sub）に結び、
 * Access で別の人になったら使えなくする
 */
import * as v from "valibot";

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const SESSION_COOKIE = "__Host-factory-console";

export type Session = { login: string; accounts: string[]; sub: string; exp: number };

const HMAC = { name: "HMAC", hash: "SHA-256" } as const;
const B64 = { alphabet: "base64url", omitPadding: true } as const;
const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const hmacKey = (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", utf8(secret), HMAC, false, [usage]);

/** `until` を渡すと、期限をそこまでに縮める（前の控えから持ち越したアカウントを、確かめた時から 8 時間より長く生かさない） */
export async function sealSession(
  secret: string,
  who: Omit<Session, "exp">,
  now: number,
  until = Infinity,
): Promise<string> {
  const exp = Math.min(now + SESSION_TTL_MS, until);
  const body = utf8(JSON.stringify({ ...who, exp })).toBase64(B64);
  const mac = await crypto.subtle.sign(HMAC, await hmacKey(secret, "sign"), utf8(body));
  return `${body}.${new Uint8Array(mac).toBase64(B64)}`;
}

const sessionSchema = v.object({
  login: v.string(),
  accounts: v.array(v.string()),
  sub: v.string(),
  exp: v.number(),
});

/** 署名の合う控えの中身。合わなければ null */
async function signedBody(secret: string, cookie: string): Promise<unknown> {
  const [body = "", mac = "", ...rest] = cookie.split(".");
  if (rest.length > 0 || mac === "") return null;
  try {
    const given = Uint8Array.fromBase64(mac, { alphabet: "base64url" });
    const key = await hmacKey(secret, "verify");
    if (!(await crypto.subtle.verify(HMAC, key, given, utf8(body)))) return null;
    const bytes = Uint8Array.fromBase64(body, { alphabet: "base64url" });
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** 署名が合わない・期限が切れた・Access の人が違えば null */
export async function openSession(
  secret: string,
  cookie: string,
  sub: string,
  now: number,
): Promise<Session | null> {
  const read = v.safeParse(sessionSchema, await signedBody(secret, cookie));
  if (!read.success) return null;
  const live = read.output.exp > now && read.output.sub === sub;
  return live ? read.output : null;
}

export function cookieOf(request: Request, name: string): string {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

/** `__Host-` の Cookie は、Secure・Path=/・Domain 無しでだけ置ける（ほかのホスト・パスから上書きされない） */
export const setCookie = (name: string, value: string, maxAgeSeconds: number): string =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;

export const SESSION_MAX_AGE_SECONDS = SESSION_TTL_MS / 1000;
