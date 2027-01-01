/**
 * 人の名義の PR を閉じて、bot の名義で作り直す途中の行（src/director/remake-store.ts）の判定。
 * 途中の段階: closing（元を閉じて作るまで）・copying（作った後の写し）・reopening（作れないので元を開き直す）。
 * 終わった段階: made（作り直した）・reopened（元を開き直した）・merged（閉じる前にマージされた）・left（開き直せず人に渡した）
 */
export type RemakeStage =
  | "closing"
  | "copying"
  | "reopening"
  | "made"
  | "reopened"
  | "merged"
  | "left";

const NEXT_STAGES: Readonly<Record<RemakeStage, readonly RemakeStage[]>> = {
  closing: ["copying", "reopening", "merged"],
  copying: ["made"],
  reopening: ["copying", "reopened", "merged", "left"],
  made: [],
  reopened: [],
  merged: [],
  left: [],
};

/** 元の PR。issues: 本文とブランチが指す Issue */
export type RemakeSource = {
  pr: number;
  branch: string;
  base: string;
  sha: string;
  issues: readonly number[];
};

/** rev: 行を書くたびに、表の全部の行を通して 1 つ進む番号 */
export type Remake = RemakeSource & { stage: RemakeStage; newPr: number | null; rev: number };

/** underway と同じ段階。部分索引を使わせるため、文にそのまま入れる */
export const UNDERWAY_SQL = "stage IN ('closing', 'copying', 'reopening')";

/** newPr: copying に進むときだけ渡す */
export type RemakeMove = { stage: RemakeStage; newPr?: number };

export const underway = ({ stage }: Pick<Remake, "stage">): boolean =>
  NEXT_STAGES[stage].length > 0;

/** 進めた行。進めない段階と、新しい PR の番号の無い copying なら null */
export function movedTo(row: Remake, { stage, newPr }: RemakeMove): Remake | null {
  if (!NEXT_STAGES[row.stage].includes(stage)) return null;
  if ((stage === "copying") !== (newPr !== undefined)) return null;
  return { ...row, stage, newPr: newPr ?? row.newPr };
}

/** 行のどれかが、この Issue を指すか */
export const concerns = (rows: readonly Pick<Remake, "issues">[], issue: number): boolean =>
  rows.some((r) => r.issues.includes(issue));
