/**
 * 登録した起動の口（D1 の fire_ports）の暗号（docs/design/routines.md の「登録した口」）。
 * 口ごとに使い捨ての共通鍵（AES-GCM）で URL とトークンを暗号にし、その共通鍵を、アカウントの公開鍵（RSA-OAEP）で包む。
 * 公開鍵で直に包まないのは、RSA-OAEP で包める長さ（2048 bit で 190 バイト）に URL とトークンが収まらないことがあるため。
 * 暗号にするのは公開鍵だけでできる（管理画面の Worker）。開けるのは、秘密鍵を持つ本体の Worker だけ
 */

const RSA = { name: "RSA-OAEP", hash: "SHA-256" } as const;

/** 行の置き場。暗号文に結び付け、D1 を書ける人が、ある人の口の行をほかの人・ほかのリポジトリの行に写しても開かないようにする */
export type PortPlace = {
  account: string;
  login: string;
  repository: string;
  kind: string;
  slot: number;
};

type PortSecret = { url: string; token: string };

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const placeBytes = (p: PortPlace): Uint8Array<ArrayBuffer> =>
  utf8([p.account, p.login, p.repository.toLowerCase(), p.kind, String(p.slot)].join("\n"));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type RsaJwk = { kty: "RSA"; n: string; e: string; rest: Record<string, unknown> };

function parseJwk(text: string): RsaJwk | null {
  try {
    const jwk: unknown = JSON.parse(text);
    if (!isRecord(jwk) || jwk["kty"] !== "RSA") return null;
    const { n, e } = jwk;
    return typeof n === "string" && typeof e === "string" ? { kty: "RSA", n, e, rest: jwk } : null;
  } catch {
    return null;
  }
}

/** 公開鍵の部分（n・e）から決まる ID。秘密鍵からも公開鍵からも同じ値になる */
async function keyIdOf(jwk: RsaJwk): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(`${jwk.n}.${jwk.e}`));
  return new Uint8Array(digest).toHex().slice(0, 16);
}

export type PortKey = { keyId: string; key: CryptoKey; publicJwk: string };

/** 秘密鍵（FIRE_PORTS_PRIVATE_KEY。RSA の JWK）を読む。読めなければ null（中身は記録に出さない） */
export async function privatePortKey(text: string): Promise<PortKey | null> {
  const jwk = parseJwk(text);
  if (jwk === null || typeof jwk.rest["d"] !== "string") return null;
  try {
    const { kty, n, e } = jwk;
    const key = await crypto.subtle.importKey(
      "jwk",
      { ...jwk.rest, alg: "RSA-OAEP-256", key_ops: ["decrypt"] } as JsonWebKey,
      RSA,
      false,
      ["decrypt"],
    );
    return { keyId: await keyIdOf(jwk), key, publicJwk: JSON.stringify({ kty, n, e }) };
  } catch {
    return null;
  }
}

/** 公開鍵（fire_port_keys.public_jwk）を読む。読めなければ null */
export async function publicPortKey(text: string): Promise<Omit<PortKey, "publicJwk"> | null> {
  const jwk = parseJwk(text);
  if (jwk === null) return null;
  try {
    const { kty, n, e } = jwk;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty, n, e, alg: "RSA-OAEP-256", key_ops: ["encrypt"] },
      RSA,
      false,
      ["encrypt"],
    );
    return { keyId: await keyIdOf(jwk), key };
  } catch {
    return null;
  }
}

type Sealed = { keyId: string; wrappedKey: string; iv: string; ciphertext: string };

/**
 * 文を、その場かぎりの AES-GCM の鍵で暗号にし、鍵を公開鍵で包む。bound は、追加の認証データ
 * （暗号文を別の置き場に写したら、開かない）
 */
async function seal(to: Omit<PortKey, "publicJwk">, bound: Uint8Array<ArrayBuffer>, text: string) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: bound },
    aes,
    utf8(text),
  );
  const wrapped = await crypto.subtle.encrypt(RSA, to.key, raw);
  return {
    keyId: to.keyId,
    wrappedKey: new Uint8Array(wrapped).toBase64(),
    iv: iv.toBase64(),
    ciphertext: new Uint8Array(ciphertext).toBase64(),
  };
}

/** 開けなければ null（鍵が違う・行が書き換えられた・置き場が違う・JSON のオブジェクトでない） */
async function open(
  own: PortKey,
  bound: Uint8Array<ArrayBuffer>,
  sealed: Omit<Sealed, "keyId">,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await crypto.subtle.decrypt(RSA, own.key, Uint8Array.fromBase64(sealed.wrappedKey));
    const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.fromBase64(sealed.iv), additionalData: bound },
      aes,
      Uint8Array.fromBase64(sealed.ciphertext),
    );
    const secret: unknown = JSON.parse(new TextDecoder().decode(plain));
    return isRecord(secret) ? secret : null;
  } catch {
    return null;
  }
}

export function sealPort(
  to: Omit<PortKey, "publicJwk">,
  place: PortPlace,
  secret: PortSecret,
): Promise<Sealed> {
  return seal(to, placeBytes(place), JSON.stringify({ url: secret.url, token: secret.token }));
}

function portSecretOf(secret: Record<string, unknown> | null): PortSecret | null {
  const { url, token } = secret ?? {};
  return typeof url === "string" && typeof token === "string" ? { url, token } : null;
}

/** 開けなければ null（鍵が違う・行が書き換えられた・置き場が違う） */
export async function openPort(
  own: PortKey,
  place: PortPlace,
  sealed: Omit<Sealed, "keyId">,
): Promise<PortSecret | null> {
  return portSecretOf(await open(own, placeBytes(place), sealed));
}

/** 管理画面から作った GitHub App の、本体の Worker だけが読む値（docs/design/console.md の「GitHub App を作る」） */
type AppSecret = { pem: string; webhookSecret: string };

/** 口の暗号文と取り違えないよう、置き場の頭に種類を入れる */
const appBytes = (account: string, appId: number): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify(["github-app", account, appId]));

export function sealApp(
  to: Omit<PortKey, "publicJwk">,
  at: { account: string; appId: number },
  secret: AppSecret,
): Promise<Sealed> {
  const text = JSON.stringify({ pem: secret.pem, webhookSecret: secret.webhookSecret });
  return seal(to, appBytes(at.account, at.appId), text);
}

export async function openApp(
  own: PortKey,
  at: { account: string; appId: number },
  sealed: Omit<Sealed, "keyId">,
): Promise<AppSecret | null> {
  const secret = await open(own, appBytes(at.account, at.appId), sealed);
  if (secret === null) return null;
  const { pem, webhookSecret } = secret;
  return typeof pem === "string" && typeof webhookSecret === "string"
    ? { pem, webhookSecret }
    : null;
}

/** 管理画面から登録する、外のサービスの設定（docs/design/console.md の「連携」） */
export type ConnectionSecrets = {
  slack: { botToken: string; signingSecret: string };
  /** 送り先も封に入れる（D1 に書けるだけの人が、記録とトークンの送り先を変えられないように） */
  axiom: { token: string; domain: string; logs: string; traces: string; metrics: string };
};
export type Service = keyof ConnectionSecrets;

type ConnectionPlace<S extends Service> = { account: string; service: S };

const connectionBytes = (at: ConnectionPlace<Service>): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify(["connection", at.service, at.account]));

export function sealConnection<S extends Service>(
  to: Omit<PortKey, "publicJwk">,
  at: ConnectionPlace<S>,
  secret: ConnectionSecrets[S],
): Promise<Sealed> {
  return seal(to, connectionBytes(at), JSON.stringify(secret));
}

export const openConnection = (
  own: PortKey,
  at: ConnectionPlace<Service>,
  sealed: Omit<Sealed, "keyId">,
): Promise<Record<string, unknown> | null> => open(own, connectionBytes(at), sealed);

const claudeKeyBytes = (account: string): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify(["claude-api-key", account]));

export function sealClaudeKey(
  to: Omit<PortKey, "publicJwk">,
  account: string,
  apiKey: string,
): Promise<Sealed> {
  return seal(to, claudeKeyBytes(account), JSON.stringify({ apiKey }));
}

export async function openClaudeKey(
  own: PortKey,
  account: string,
  sealed: Omit<Sealed, "keyId">,
): Promise<string | null> {
  const apiKey = (await open(own, claudeKeyBytes(account), sealed))?.["apiKey"];
  return typeof apiKey === "string" ? apiKey : null;
}

const askRoutineBytes = (account: string): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify(["ask-routine", account]));

/** 判定用の Routine の起動の URL とトークン */
export function sealAskRoutine(
  to: Omit<PortKey, "publicJwk">,
  account: string,
  { url, token }: PortSecret,
): Promise<Sealed> {
  return seal(to, askRoutineBytes(account), JSON.stringify({ url, token }));
}

export async function openAskRoutine(
  own: PortKey,
  account: string,
  sealed: Omit<Sealed, "keyId">,
): Promise<PortSecret | null> {
  return portSecretOf(await open(own, askRoutineBytes(account), sealed));
}
