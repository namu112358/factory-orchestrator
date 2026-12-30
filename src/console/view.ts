/**
 * ログインした人が GitHub で見られるリポジトリと、そのうち Admin の権限を持つものの控え
 * （D1 の console_views。docs/design/console.md の「見られるリポジトリ」「だれが何をできるか」）。
 * Cookie に入れると大きな組織で収まらないので、Cookie には控えの ID だけを持たせる
 */
type ViewEnv = { DB: D1Database };

/** ログインした人とアカウントの間柄。`collaborator` は、ほかの人の個人のアカウントに入った人 */
export type Relation = "self" | "collaborator" | "organization" | "unknown";

/** 1 つのアカウントの、見られるリポジトリ（小文字）と、そのうち Admin の権限を持つもの */
export type Seen = {
  relation: Relation;
  repositories: readonly string[];
  admin: readonly string[];
};

/** 期限は、控えの ID を持つ Cookie の側（session.ts）で見る。`id`・`account` は、バインドの番号（`?1` など） */
export const visible = (column: string, bind: { id: string; account: string }): string =>
  `lower(${column}) IN (SELECT seen.value FROM console_views v, json_each(v.repositories) seen
     WHERE v.id = ${bind.id} AND v.account = ${bind.account})`;

/** App が入っていて本人も見られるのに、台帳に無いリポジトリ（インストールの出来事が届かなかったなど） */
export async function unregistered(
  env: ViewEnv,
  at: { id: string; account: string },
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT seen.value AS repository FROM console_views v, json_each(v.repositories) seen
     WHERE v.id = ?1 AND v.account = ?2
       AND seen.value NOT IN (SELECT lower(repository) FROM repositories)
     ORDER BY seen.value`,
  )
    .bind(at.id, at.account)
    .all<{ repository: string }>();
  return results.map((row) => row.repository);
}

type Saved = {
  /** アカウントごとの、今 GitHub に聞いたリポジトリ */
  repositories: ReadonlyMap<string, Seen>;
  /** 前の控えから、確かめ直さずに持ち越すアカウント */
  carried: { from: string; accounts: readonly string[] } | null;
  /** 入れ替える前の控え。残すと、ログアウトしても、前の Cookie が期限まで使える */
  replaced: string | null;
  now: number;
  exp: number;
};

/** 入れるアカウントが無い人にも置く、ログインの印の行（アカウントの名前にはならない字） */
const SIGNED_IN = "*";

/** 控えを置いて、その ID を返す */
export async function saveView(env: ViewEnv, saved: Saved): Promise<string> {
  const id = crypto.randomUUID();
  const { carried, exp } = saved;
  const signedIn: [string, Seen] = [
    SIGNED_IN,
    { relation: "unknown", repositories: [], admin: [] },
  ];
  const fresh = [signedIn, ...saved.repositories].map(([account, seen]) =>
    env.DB.prepare(
      `INSERT INTO console_views (id, account, relation, repositories, admin_repositories, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      account,
      seen.relation,
      JSON.stringify(seen.repositories),
      JSON.stringify(seen.admin),
      exp,
    ),
  );
  const kept = (carried?.accounts ?? []).map((account) =>
    env.DB.prepare(
      `INSERT INTO console_views (id, account, relation, repositories, admin_repositories, expires_at)
       SELECT ?1, account, relation, repositories, admin_repositories, ?2 FROM console_views WHERE id = ?3 AND account = ?4`,
    ).bind(id, exp, carried?.from ?? "", account),
  );
  await env.DB.batch([
    env.DB.prepare("DELETE FROM console_views WHERE expires_at <= ?").bind(saved.now),
    ...fresh,
    ...kept,
    env.DB.prepare("DELETE FROM console_views WHERE id = ?").bind(saved.replaced ?? ""),
  ]);
  return id;
}

/** コラボレーターとして入っている、ほかの人の個人のアカウント */
export async function collaboratingIn(env: ViewEnv, id: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT account FROM console_views WHERE id = ? AND relation = 'collaborator'",
  )
    .bind(id)
    .all<{ account: string }>();
  return results.map((row) => row.account);
}

/** 控えが残っているか（ログアウトすると消える） */
export async function hasView(env: ViewEnv, id: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 FROM console_views WHERE id = ? LIMIT 1")
    .bind(id)
    .first();
  return row !== null;
}

export async function removeView(env: ViewEnv, id: string): Promise<void> {
  await env.DB.prepare("DELETE FROM console_views WHERE id = ?").bind(id).run();
}
