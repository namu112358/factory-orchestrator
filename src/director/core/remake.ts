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

/**
 * 作り直しの受け手が GitHub にすること。copy: 担当者などを写し、元の PR に新しい番号を書く・tell: 元を開き直したことを担当者に知らせる・
 * hand-over: 開き直せないので、指す Issue を人に渡して知らせる
 */
type RemakeAct = "close" | "create" | "copy" | "reopen" | "tell" | "hand-over";

/**
 * GitHub の今の姿。made: 元と同じブランチ・向き先の、開いている bot の PR（元の PR は入れない）。
 * tried: 同じ受け取りの中で、直前にし終えたこと。refused は、受け直しても変わらない断りだけで、一時的な失敗なら判定せずに受け直す
 */
export type RemakeSeen = {
  source: "open" | "closed" | "merged";
  made: number | null;
  tried?: { act: RemakeAct; refused: boolean };
};

export type RemakeNext = { act: RemakeAct } | { move: RemakeMove };

const triedTo = ({ tried }: RemakeSeen, act: RemakeAct): boolean => tried?.act === act;
const refusedTo = (seen: RemakeSeen, act: RemakeAct): boolean =>
  triedTo(seen, act) && seen.tried?.refused === true;

function whileClosing(seen: RemakeSeen): RemakeNext {
  if (seen.source === "closed" && seen.made !== null)
    return { move: { stage: "copying", newPr: seen.made } };
  if (refusedTo(seen, "close") || refusedTo(seen, "create"))
    return { move: { stage: "reopening" } };
  return { act: seen.source === "open" ? "close" : "create" };
}

/** 元も新しい PR も開いていないとき */
function whileNoneOpen(seen: RemakeSeen): RemakeNext | null {
  // 人に渡せないまま終えると、開いた PR の無い Issue で別の実装が始まる
  if (triedTo(seen, "hand-over"))
    return refusedTo(seen, "hand-over") ? null : { move: { stage: "left" } };
  return { act: refusedTo(seen, "reopen") ? "hand-over" : "reopen" };
}

function whileReopening(seen: RemakeSeen): RemakeNext | null {
  // 知らせを断られても終える。元の PR は開いているので、続きは人に見える
  if (triedTo(seen, "tell")) return { move: { stage: "reopened" } };
  if (seen.source === "open") return { act: "tell" };
  if (seen.made !== null) return { move: { stage: "copying", newPr: seen.made } };
  return whileNoneOpen(seen);
}

/** 次の一手。null なら、今はすることが無い（終えた行か、人に渡せなかったので後で積み直す行） */
export function nextRemake({ stage }: Pick<Remake, "stage">, seen: RemakeSeen): RemakeNext | null {
  if (!underway({ stage })) return null;
  // 写しを断られても終える。新しい PR はもうあり、待っても写せるようにはならない
  if (stage === "copying")
    return triedTo(seen, "copy") ? { move: { stage: "made" } } : { act: "copy" };
  if (seen.source === "merged") return { move: { stage: "merged" } };
  return stage === "closing" ? whileClosing(seen) : whileReopening(seen);
}

/** 承認の要否を確かめる PR。sharing: 頭の commit が同じほかの PR（チェックは commit に付くので、互いの success が効く） */
export type JudgedPull = { pr: number; branch: string; sha: string; sharing: readonly number[] };

const isOwn = (row: Remake, pr: number): boolean => pr === row.pr || pr === row.newPr;

/** 途中か、新しい PR が開いているか */
function holdsByBranch(row: Remake, closed: (pr: number) => boolean): boolean {
  if (underway(row)) return true;
  return row.newPr !== null && !closed(row.newPr);
}

/**
 * この行があるので、PR を承認なしで通してはいけないか（範囲の理由は docs/design/director.md の「人の名義の PR を作り直す途中」）。
 * closed: 閉じたと知っている PR か（知らなければ false で、止める）
 */
export function holdsApproval(
  row: Remake,
  { pr, branch, sha, sharing }: JudgedPull,
  closed: (pr: number) => boolean,
): boolean {
  if (isOwn(row, pr)) return true;
  if (sharing.some((other) => isOwn(row, other) && !closed(other))) return true;
  const isSameWork = row.branch === branch || row.sha === sha;
  return isSameWork && holdsByBranch(row, closed);
}
