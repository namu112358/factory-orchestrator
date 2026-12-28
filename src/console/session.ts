/**
 * 管理画面のログインの控え（署名付きの Cookie。中身は JWT）。GitHub のログイン名と、その人が入れるアカウント（App のインストール先）を持つ。
 * GitHub のトークンは持たない（ログインのときに名前・アカウント・見られるリポジトリを読んだら捨てる）。
 * 見られるリポジトリは D1 に置き、ここには控えの ID（view）だけを持つ（view.ts）。Access の人（sub）に結び、
 * Access で別の人になったら使えなくする
 */
import { jwtVerify, SignJWT } from "jose";
import * as v from "valibot";

/** GitHub で外された人が、前の範囲のまま使える長さでもあるので、短くする */
const SESSION_TTL_MS = 60 * 60 * 1000;
export const SESSION_COOKIE = "__Host-factory-console";

export type Session = { login: string; accounts: string[]; view: string; sub: string; exp: number };

const ALGORITHM = "HS256";
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `until` を渡すと、期限をそこまでに縮める（前の控えから持ち越したアカウントを、確かめた時から 1 時間より長く生かさない） */
export const expiryOf = (now: number, until = Infinity): number =>
  Math.min(now + SESSION_TTL_MS, until);

export const sealSession = (secret: string, who: Session): Promise<string> => {
  const { sub, exp, ...rest } = who;
  return new SignJWT(rest)
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(sub)
    .setExpirationTime(Math.floor(exp / 1000))
    .sign(utf8(secret));
};

const sessionSchema = v.object({
  login: v.string(),
  accounts: v.array(v.string()),
  view: v.string(),
  sub: v.string(),
  exp: v.pipe(
    v.number(),
    v.transform((seconds) => seconds * 1000),
  ),
});

/** 署名が合わない・期限が切れた・Access の人が違えば null */
export async function openSession(
  secret: string,
  cookie: string,
  sub: string,
  now: number,
): Promise<Session | null> {
  try {
    const { payload } = await jwtVerify(cookie, utf8(secret), {
      algorithms: [ALGORITHM],
      subject: sub,
      requiredClaims: ["exp"],
      currentDate: new Date(now),
    });
    const read = v.safeParse(sessionSchema, payload);
    return read.success ? read.output : null;
  } catch {
    return null;
  }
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
