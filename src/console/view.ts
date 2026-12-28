/**
 * ログインした人が GitHub で見られるリポジトリと、そのうち Admin の権限を持つものの控え
 * （D1 の console_views。docs/design/console.md の「見られるリポジトリ」「だれが何をできるか」）。
 * Cookie に入れると大きな組織で収まらないので、Cookie には控えの ID だけを持たせる
 */
type ViewEnv = { DB: D1Database };

/** 1 つのアカウントの、見られるリポジトリ（小文字）と、そのうち Admin の権限を持つもの */
export type Seen = { repositories: readonly string[]; admin: readonly string[] };

/** 期限は、控えの ID を持つ Cookie の側（session.ts）で見る。`id`・`account` は、バインドの番号（`?1` など） */
export const visible = (column: string, bind: { id: string; account: string }): string =>
  `lower(${column}) IN (SELECT seen.value FROM console_views v, json_each(v.repositories) seen
     WHERE v.id = ${bind.id} AND v.account = ${bind.account})`;

type Saved = {
  /** アカウントごとの、今 GitHub に聞いたリポジトリ */
  repositories: ReadonlyMap<string, Seen>;
  /** 前の控えから、確かめ直さずに持ち越すアカウント */
  carried: { from: string; accounts: readonly string[] } | null;
  now: number;
  exp: number;
};

/** 控えを置いて、その ID を返す */
export async function saveView(env: ViewEnv, saved: Saved): Promise<string> {
  const id = crypto.randomUUID();
  const { carried, exp } = saved;
  const fresh = [...saved.repositories].map(([account, seen]) =>
    env.DB.prepare(
      `INSERT INTO console_views (id, account, repositories, admin_repositories, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(id, account, JSON.stringify(seen.repositories), JSON.stringify(seen.admin), exp),
  );
  const kept = (carried?.accounts ?? []).map((account) =>
    env.DB.prepare(
      `INSERT INTO console_views (id, account, repositories, admin_repositories, expires_at)
       SELECT ?1, account, repositories, admin_repositories, ?2 FROM console_views WHERE id = ?3 AND account = ?4`,
    ).bind(id, exp, carried?.from ?? "", account),
  );
  await env.DB.batch([
    env.DB.prepare("DELETE FROM console_views WHERE expires_at <= ?").bind(saved.now),
    ...fresh,
    ...kept,
  ]);
  return id;
}
