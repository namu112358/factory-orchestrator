/**
 * 人の名義で作られ、マージの決まりで既定のブランチに入らない PR を見つける判定（docs/design/merge-protections.md の「人の名義の PR が入らないリポジトリの見分け方」）
 */
import * as v from "valibot";

import { LABELS } from "../../flow/core/labels.ts";
import { login, loginKey } from "../../flow/core/person.ts";
import { record } from "../../flow/core/schema.ts";
import { blockedOnlyByAuthor, type Config } from "./merge-protections.ts";
import { id, isoTime, nested, present, read, rows, text, userShape } from "./schema.ts";

/** people: 担当者。いなければ作った人 */
type HumanPull = {
  pr: number;
  title: string;
  people: string[];
  createdAt: number;
};

const rowShape = record({
  number: id,
  title: text,
  /** PR の行だけにある欄（値は問わない） */
  pull_request: v.unknown(),
  user: userShape,
  labels: rows(nested({ name: text })),
  assignees: rows(nested({ login: text })),
  created_at: isoTime,
});

type Row = v.InferOutput<typeof rowShape>;

/** 作った人。bot と、PR を作るアカウント（人のアカウントを置いたリポジトリもある）なら null */
function humanAuthor({ user }: Row, prAuthor: string): string | null {
  const name = user.type === "Bot" ? null : login(user.login);
  return name !== null && loginKey(name) !== loginKey(prAuthor) ? name : null;
}

function humanPull(row: Row, prAuthor: string): HumanPull | null {
  if (row.number === null || row.created_at === null) return null;
  const author = humanAuthor(row, prAuthor);
  if (author === null || row.labels.some((l) => l?.name === LABELS.human)) return null;
  const assignees = row.assignees.map((a) => a?.login ?? null).filter(present);
  return {
    pr: row.number,
    title: row.title ?? "",
    people: assignees.length > 0 ? assignees : [author],
    createdAt: row.created_at,
  };
}

/** 開いている Issue の一覧（PR も入る）の行から、人の名義の PR を古い順に選ぶ。向き先は載っていないので、PR を読んでから決める */
export const humanPulls = (json: readonly unknown[], prAuthor: string): HumanPull[] =>
  v
    .parse(rows(rowShape), json)
    .filter(present)
    .map((row) => humanPull(row, prAuthor))
    .filter(present)
    .toSorted((a, b) => a.createdAt - b.createdAt);

const pullShape = record({
  state: v.literal("open"),
  number: v.number(),
  user: record({ login: v.string() }),
  head: record({ ref: v.string(), repo: nested({ full_name: text }) }),
  base: record({
    ref: v.string(),
    repo: record({ full_name: v.string(), default_branch: v.string() }),
  }),
});

/** `GET /pulls/{n}` の答えが、作者が人だから既定のブランチに入らない PR か */
export function blockedPull(
  json: unknown,
  protections: Config["protections"],
  prAuthor: string,
): boolean {
  const pull = read(pullShape, json);
  if (pull === null || pull.base.ref !== pull.base.repo.default_branch) return false;
  const facts = {
    number: pull.number,
    author: pull.user.login,
    head: pull.head.ref,
    headRepository: pull.head.repo.full_name ?? "",
    base: pull.base.ref,
    repository: pull.base.repo.full_name,
  };
  return blockedOnlyByAuthor(protections, facts, prAuthor);
}
