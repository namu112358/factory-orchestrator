import { accountName } from "./manifest.ts";

/** GitHub App で人がログインするための値（環境の値の名前のまま持つ） */
export type AppClient = { GITHUB_APP_CLIENT_ID: string; GITHUB_APP_CLIENT_SECRET: string };

type Read = {
  clients: ReadonlyMap<string, AppClient>;
  /** 形の合わないものの数。中身は秘密の値を含むので、外へ出さない */
  broken: number;
};

const ENTRY = /^([^:\s]+):([^:\s]+):([^:\s]+)$/u;

/**
 * 環境の値 `GITHUB_APP_CLIENTS`（`<アカウント>:<Client ID>:<Client secret>` を、コンマか改行で並べる）を読む。
 * JSON にしないのは、人が GitHub の画面に手で打つ値で、引用符や括弧の打ち間違いを増やさないため
 */
export function readAppClients(raw: string | undefined): Read {
  const clients = new Map<string, AppClient>();
  let broken = 0;
  for (const entry of (raw ?? "").split(/[,\n]/u).map((part) => part.trim())) {
    if (entry === "") continue;
    const [, name, id = "", secret = ""] = ENTRY.exec(entry) ?? [];
    const account = accountName(name);
    if (account === null || clients.has(account)) {
      broken += 1;
      continue;
    }
    clients.set(account, { GITHUB_APP_CLIENT_ID: id, GITHUB_APP_CLIENT_SECRET: secret });
  }
  return { clients, broken };
}
