import { targetOf } from "./ask-worker.ts";
import {
  endWords,
  isKind,
  type Kind,
  KINDS,
  NEWEST,
  pageOf,
  parsePlace,
  type Place,
  RANK,
} from "./core/timeline.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { spellings } from "./spellings.ts";
import { visible } from "./view.ts";

/**
 * 「動きの記録」（docs/design/console.md）。起動・マージ・動かし方の切り替えを、今ある 3 つの表から、時刻の新しい順に区切って読む
 */
const PAGE = 30;

type Columns = {
  run: { job: string | null; end_kind: string | null; outcome: string | null };
  merge: { title: string | null; by_person: number };
  mode: { from_mode: string; to_mode: string; changed_by: string };
};
type RowOf<K extends Kind> = Place & { kind: K } & Columns[K];
type Row = { [K in Kind]: RowOf<K> }[Kind];

type Source = { table: Parameters<typeof spellings>[1]; at: string; keys: string; columns: string };

const SOURCES: Readonly<Record<Kind, Source>> = {
  run: {
    table: "runs",
    // 時刻が NULL になる回は出ない。影の間の回は起動していないので、頼んだ時刻では並べない。影の回も時間切れで fire-failed になるが、
    // 起動を試した回だけが失敗の数を持つ
    at: `COALESCE(t.fired_at, t.claimed_at,
      CASE WHEN t.end_kind = 'fire-failed' AND t.fire_failures IS NOT NULL THEN t.ended_at END)`,
    keys: "t.issue, t.run",
    columns: "t.issue AS k1, t.run AS k2, t.job, t.end_kind, t.outcome",
  },
  merge: {
    table: "pull_facts",
    at: "t.merged_at",
    keys: "t.pr, 0",
    columns: "t.pr AS k1, 0 AS k2, t.title, t.by_person",
  },
  mode: {
    table: "repository_mode_changes",
    at: "t.changed_at",
    keys: "t.id, 0",
    columns: "t.id AS k1, 0 AS k2, t.from_mode, t.to_mode, t.changed_by",
  },
};

const sqlOf = (kind: Kind): string => {
  const { table, at, keys, columns } = SOURCES[kind];
  return `WITH RECURSIVE ${spellings("names", table)}
    SELECT '${kind}' AS kind, ${at} AS at, ${RANK[kind]} AS rank, t.repository, ${columns}
    FROM names n CROSS JOIN ${table} t ON t.repository = n.repository
    WHERE ${visible("n.repository", { id: "?1", account: "?2" })}
      AND (?3 IS NULL OR lower(n.repository) = lower(?3))
      AND (${at}, ${RANK[kind]}, t.repository, ${keys}) < (?4, ?5, ?6, ?7, ?8)
    ORDER BY at DESC, t.repository DESC, k1 DESC, k2 DESC LIMIT ?9`;
};

type Asked = { kinds: readonly Kind[]; repository: string | null; before: Place };

async function readRows(
  env: PortsEnv,
  { who, account }: { who: Session; account: string },
  { kinds, repository, before }: Asked,
): Promise<Row[]> {
  const { at, rank, repository: name, k1, k2 } = before;
  const read = await env.DB.batch<Row>(
    kinds.map((kind) =>
      env.DB.prepare(sqlOf(kind)).bind(
        who.view,
        account,
        repository,
        at,
        rank,
        name,
        k1,
        k2,
        PAGE + 1,
      ),
    ),
  );
  return read.flatMap(({ results }) => results);
}

const issueKey = (repository: string, issue: number): string =>
  `${repository.toLowerCase()}#${issue}`;

/** Issue の題は、開いている Issue の控え（issue_snapshots）にだけある */
async function titlesOf(env: PortsEnv, rows: readonly Row[]): Promise<Map<string, string>> {
  const asked = rows.flatMap(({ kind, repository, k1 }) =>
    kind === "run" ? [{ repository: repository.toLowerCase(), issue: k1 }] : [],
  );
  if (asked.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT s.repository, json_extract(i.value, '$.issue') AS issue, json_extract(i.value, '$.title') AS title
     FROM issue_snapshots s CROSS JOIN json_each(s.snapshot, '$.issues') i
     WHERE (lower(s.repository), json_extract(i.value, '$.issue')) IN
       (SELECT json_extract(value, '$.repository'), json_extract(value, '$.issue') FROM json_each(?1))
     ORDER BY s.read_at`,
  )
    .bind(JSON.stringify(asked))
    .all<{ repository: string; issue: number; title: string }>();
  return new Map(results.map((row) => [issueKey(row.repository, row.issue), row.title]));
}

function shown(row: Row, titles: ReadonlyMap<string, string>) {
  const { kind, at, repository, k1, k2 } = row;
  const record = { id: [kind, repository, k1, k2].join("/"), at, repository };
  switch (kind) {
    case "run": {
      const title = titles.get(issueKey(repository, k1)) ?? null;
      const end = endWords(row.end_kind, row.outcome);
      return { ...record, kind, issue: k1, title, job: row.job, end };
    }
    case "merge": {
      return { ...record, kind, pr: k1, title: row.title, by_person: row.by_person === 1 };
    }
    case "mode": {
      const { from_mode, to_mode, changed_by } = row;
      return { ...record, kind, from_mode, to_mode, changed_by };
    }
  }
}

/** 読めない値なら、断る文 */
function parseQuery(query: URLSearchParams): Omit<Asked, "repository"> | string {
  const kind = query.get("kind");
  if (kind !== null && !isKind(kind))
    return "種類（kind）は run・merge・mode のどれかにしてください";
  const asked = query.get("before");
  const before = asked === null ? NEWEST : parsePlace(asked);
  if (before === null) return "続きの位置（before）の形が合いません";
  return { kinds: kind === null ? KINDS : [kind], before };
}

/** repository を名指ししなければ、見られるリポジトリの全部。台帳から外れたリポジトリの記録も、こちらには出る */
export async function showTimeline(
  env: PortsEnv,
  at: { who: Session; account: string },
  query: URLSearchParams,
): Promise<ApiAnswer> {
  const asked = parseQuery(query);
  if (typeof asked === "string") return refuse(400, asked);
  const name = query.get("repository");
  const target = name === null ? null : await targetOf(env, at.who, at.account, name);
  if (name !== null && target === null) {
    return refuse(400, "本体の Worker が見ていないリポジトリです");
  }
  const repository = target?.repository ?? null;
  const { rows, next } = pageOf(await readRows(env, at, { ...asked, repository }), PAGE);
  const titles = await titlesOf(env, rows);
  return { status: 200, body: { items: rows.map((row) => shown(row, titles)), next } };
}
