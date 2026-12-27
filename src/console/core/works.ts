import type { WorkKind } from "../../dispatch/core/session-work.ts";

/** 人と進めるセッションの、1 つの作業の 1 日分。cost が null なら記録なし */
export type WorkCost = {
  repository: string;
  /** 分からなければ null */
  kind: WorkKind | null;
  title: string;
  pr: number | null;
  at: number;
  cost: number | null;
};

/** 記録のある分だけを足す。1 つも無ければ、0 でなく null */
const sum = (costs: readonly (number | null)[]): number | null => {
  const known = costs.filter((cost) => cost !== null);
  return known.length === 0 ? null : known.reduce((total, cost) => total + cost, 0);
};

const dear = (a: { cost: number | null }, b: { cost: number | null }): number =>
  (b.cost ?? -1) - (a.cost ?? -1);

/** 同じ作業は、日とセッションをまたいで 1 件にする */
const keyOf = ({ repository, kind, title, pr }: WorkCost): string =>
  JSON.stringify([repository.toLowerCase(), pr ?? [kind, title]]);

/** from から to の前までの費用を、種類ごとに高い順でまとめる */
export function worksOf(rows: readonly WorkCost[], from: number, to: number) {
  const shown = rows.filter(({ at }) => from <= at && at < to);
  const works = [...Map.groupBy(shown, keyOf).values()].map((days) => ({
    ...days[0]!,
    cost: sum(days.map(({ cost }) => cost)),
  }));
  const kinds = [...Map.groupBy(works, ({ kind }) => kind)].map(([kind, of]) => ({
    kind,
    works: of.toSorted(dear),
    cost: sum(of.map(({ cost }) => cost)),
    unrecorded: of.filter(({ cost }) => cost === null).length,
  }));
  return { cost: sum(works.map(({ cost }) => cost)), kinds: kinds.toSorted(dear) };
}
export type Works = ReturnType<typeof worksOf>;
