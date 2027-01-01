/**
 * 管理画面の「Issue の状況」: 1 つの Issue が、どこで止まり（か進み）、なぜで、次にだれが何をするか（docs/design/console.md）。
 * 人待ちの理由と、することの文は flow.json から引く
 */
import { SLACK_DEF, WAIT_DEF } from "../../flow/core/flow.ts";
import type { GateRetry, Reviewed, SnapshotIssue } from "../../flow/core/issue-snapshot.ts";
import { hasSignal, LABELS, labelFlags } from "../../flow/core/labels.ts";
import { PHASE_NAME } from "../../flow/core/phase-words.ts";
import { autoRefinable, excluded, needsReview } from "../../flow/core/triage.ts";
import type { Phase } from "../../flow/core/types.ts";

/**
 * person: 人が何かするまで進まない・waiting: 着手の前で待っている・running: 自動で進んでいる・
 * manual: 自動に回っていない（人が進めるか、合図を付けるまで何も起きない）
 */
type Place = "person" | "waiting" | "running" | "manual";

/**
 * 着手の前で待っている理由の種類。画面が文を読んで分けずに済むように、文と別に渡す。
 * blocked: 前提の Issue・overlap: 触るファイルの重なり・person-pull: 人の PR・order: 起動の順番・
 * stopped: リポジトリを動かしていない（paused か shadow）・unknown: まだ分からない（次の見直しか一覧で分かる）
 */
type Hold = "blocked" | "overlap" | "person-pull" | "order" | "stopped" | "unknown";

type Standing = {
  place: Place;
  /** place が waiting のときだけ入る */
  hold: Hold | null;
  /** hold が overlap のときの、重なりの相手の Issue */
  overlap_with: readonly number[];
  state: string;
  /** 先頭が、いちばん先に片付けるもの */
  reasons: string[];
  /** 次にすること（自動で進むなら null） */
  todo: string | null;
  /** 次に動く人のログイン名。自動か、だれでもよければ空 */
  people: string[];
};

/** changed: 控えの後に状態が変わった（着手を止めた理由は、次の控えまで分からない） */
type Listed = SnapshotIssue & { changed?: boolean };
type Setting = { mode: string; autoRefine: boolean };
type Why = { reason: string; todo: string };
type HeldWhy = Why & { hold: Hold };

/** 起動しないリポジトリでは、起動できなかった・期限が切れたという人待ちも、起動していないだけのもの */
const NOT_STARTED: ReadonlySet<string | null> = new Set([
  "fire-failed",
  "fire-mismatch",
  "expired",
]);

const PAUSED_WHY: HeldWhy = {
  hold: "stopped",
  reason: "リポジトリを止めている",
  todo: "続けるなら「動かし方と枠」の画面で「running」にする",
};
const SHADOW_WHY: HeldWhy = {
  hold: "stopped",
  reason: "リポジトリが「shadow」なので、起動も GitHub への書き込みもしない",
  todo: "自動で進めるなら「動かし方と枠」の画面で「running」にする",
};

const NOT_HELD = { hold: null, overlap_with: [] } as const;

const numbers = (issues: readonly number[]): string => issues.map((n) => `#${n}`).join("・");

/** 着手の前で止めているもの（director/core/next-work.ts が決めた答えを読む） */
function holdOf(issue: SnapshotIssue): HeldWhy | null {
  if (issue.blockedBy > 0) {
    return {
      hold: "blocked",
      reason: `前提の Issue が ${issue.blockedBy} 件開いている`,
      todo: "前提の Issue を先に閉じる（閉じると自動で始まる）",
    };
  }
  if (issue.linkedHold !== null) {
    return {
      hold: "person-pull",
      reason: `人の PR #${issue.linkedHold} が、この Issue を進めている`,
      todo: `PR #${issue.linkedHold} をマージするか閉じる`,
    };
  }
  return null;
}

const AUTO_OFF: Why = {
  reason: "このリポジトリでは、合図の無い Issue を自動で拾わない",
  todo: `${LABELS.refine} を付けて頼むか、人と対話するセッションで進める`,
};
const EXCLUDED: Why = {
  reason: "実装しない種類の Issue（Epic・調べもの・改善の記録）",
  todo: `中の作業を別の Issue にして進める。調べるだけなら ${LABELS.research} を付ける`,
};
const HUMAN: Why = {
  reason: `人が進める印（${LABELS.human}）が付いている`,
  todo: SLACK_DEF.interactive.action,
};

const skipped = (why: string): Why => ({
  reason:
    why === "outside"
      ? "書き込みの権限が無い人が書いた Issue なので、自動で拾わない"
      : "書いた人の権限を確かめられず、自動で拾っていない",
  todo: `中身を読み、よければ ${LABELS.refine} を付ける`,
});

/** 合図の無い Issue を、自動で拾わない理由 */
function unpickedWhys({ autoSkip }: SnapshotIssue, autoRefine: boolean): Why[] {
  if (!autoRefine) return [AUTO_OFF];
  return autoSkip === null ? [] : [skipped(autoSkip)];
}

/** 実装しない種類なので始まらない（調査の合図があれば、調査だけは始まる） */
const unstartable = (labels: readonly string[]): boolean =>
  excluded(labels) && !labelFlags(labels).research;

/** 自動に回らない理由の全部（片付ける順） */
function manualWhys(issue: SnapshotIssue, { autoRefine }: Setting): Why[] {
  return [
    ...(unstartable(issue.labels) ? [EXCLUDED] : []),
    ...(labelFlags(issue.labels).human ? [HUMAN] : []),
    ...(signalled(issue.labels) ? [] : unpickedWhys(issue, autoRefine)),
  ];
}

const NO_SIGNAL: Why = {
  reason: "着手の合図が無い（前の作業が終わった後か、人の PR が開いている）",
  todo: `AI に続けさせるなら ${LABELS.refine} か ${LABELS.implement} を付け直す（調べさせるなら ${LABELS.research}）`,
};

const SIGNALLED: Why = {
  reason: "合図は付いているが、人の PR が開いているか、AI の PR がマージされた後なので、始まらない",
  todo: "PR をマージするか閉じる。Issue に残りがあれば、書いてから合図を付け直す",
};

/** ラベルも、拾わなかった理由も、状態が変わる前のもの */
const CHANGED: Why = {
  reason: "一覧の後に、人が進める側へ変わった（理由は、次の毎時の一覧で分かる）",
  todo: "急ぐなら、Issue のラベルとコメントを見る",
};

const signalled = (labels: readonly string[]): boolean => hasSignal(labelFlags(labels));

const manual = (issue: SnapshotIssue, whys: readonly Why[]): Standing => {
  const [first = signalled(issue.labels) ? SIGNALLED : NO_SIGNAL, ...rest] = whys;
  return {
    place: "manual",
    ...NOT_HELD,
    state: PHASE_NAME["human-driven"],
    reasons: [first.reason, ...rest.map((w) => w.reason)],
    todo: first.todo,
    people: issue.people,
  };
};

const held = (state: string, why: HeldWhy, people: string[] = []): Standing => ({
  place: "waiting",
  hold: why.hold,
  overlap_with: [],
  state,
  reasons: [why.reason],
  todo: why.todo,
  people,
});

function humanWait(issue: SnapshotIssue): Standing {
  const def = WAIT_DEF[issue.wait ?? "human"];
  return {
    place: "person",
    ...NOT_HELD,
    state: def.slack === null ? PHASE_NAME["human-wait"] : SLACK_DEF[def.slack].text,
    reasons: [def.cause],
    todo: def.todo,
    people: issue.people,
  };
}

/**
 * 控えには PR の中身が無いので、Mergify が進めるか、人の Approve（CODEOWNERS のパス・人を待つ区分）かマージ（Mergify を使わない
 * リポジトリ）が要るかを見分けられない。見落とすと止まったままなので、人の番に寄せる
 */
function approveWait(issue: SnapshotIssue): Standing {
  const severe = needsReview(issue.labels);
  return {
    place: "person",
    ...NOT_HELD,
    state: PHASE_NAME["approve-wait"],
    reasons: [
      severe
        ? "危険度が高いので、AI の PR に人のレビューが要る"
        : "PR のチェックは通った。Mergify がマージするか、人の Approve かマージを待っている",
    ],
    todo: severe
      ? SLACK_DEF.approve.action
      : "すぐにマージされなければ、PR を開いて、Approve かマージが要るか確かめる",
    people: issue.people,
  };
}

const RUNNING_REASON: Readonly<Partial<Record<Phase, string>>> = {
  "review-wait": "PR の CI とレビューの結果を待っている",
  "fix-wait": "PR の直しを起動するのを待っている",
};

const running: Read = (_issue, _setting, phase) => ({
  place: "running",
  ...NOT_HELD,
  state: PHASE_NAME[phase],
  reasons: [RUNNING_REASON[phase] ?? "AI のセッションが作業している"],
  todo: null,
  people: [],
});

type Start = { hold: Hold; overlap_with: readonly number[]; reason: string };

function startOf(issue: Listed): Start {
  if (issue.overlapWith.length > 0) {
    return {
      hold: "overlap",
      overlap_with: issue.overlapWith,
      reason: `同じファイルに触る ${numbers(issue.overlapWith)} が終わるのを待っている`,
    };
  }
  if (issue.changed === true) {
    return {
      hold: "unknown",
      overlap_with: [],
      reason: "着手を待っている（順番か、前提か、触るファイルの重なり。次の毎時の一覧で分かる）",
    };
  }
  return {
    hold: "order",
    overlap_with: [],
    reason: "起動の順番を待っている（同時に動かす数か、起動の回数か、自動で拾う 1 日の数の上限）",
  };
}

function waitingStart(issue: Listed, phase: Phase): Standing {
  const state = PHASE_NAME[phase];
  const hold = holdOf(issue);
  if (hold !== null) return held(state, hold, issue.people);
  const { reason, ...start } = startOf(issue);
  return { place: "waiting", ...start, state, reasons: [reason], todo: null, people: [] };
}

function startWait(issue: Listed, setting: Setting, phase: Phase): Standing {
  if (unstartable(issue.labels)) return manual(issue, manualWhys(issue, setting));
  return waitingStart(issue, phase);
}

/** 始まった調査の続きは、合図が外れた後も、実装しない種類のまま始まる */
const researchWait: Read = (issue, _, phase) => waitingStart(issue, phase);

/** 会話の AI が付けた印（docs/jobs/record.md）。人が進める印も付いていれば、そちらを見せる */
const inSession = ({ labels }: SnapshotIssue): boolean =>
  labels.includes(LABELS.working) && !labelFlags(labels).human;

const SESSION: Standing = {
  place: "running",
  ...NOT_HELD,
  state: "会話の AI が作業中",
  reasons: [`会話で進めている印（${LABELS.working}）が付いている`],
  todo: null,
  people: [],
};

function unpicked(issue: Listed, setting: Setting): Standing {
  if (issue.changed === true) return manual(issue, [CHANGED]);
  // 台帳に載る前（次の見直しで状態が決まる）
  const startable = signalled(issue.labels) || autoRefinable(issue.labels);
  const whys = manualWhys(issue, setting);
  if (issue.phase === null && whys.length === 0 && startable) {
    if (setting.mode === "paused") return held("見直しの待ち", PAUSED_WHY);
    return {
      place: "waiting",
      hold: "unknown",
      overlap_with: [],
      state: "見直しの待ち",
      reasons: ["まだ見直していない（毎時の見直しで拾う）"],
      todo: null,
      people: [],
    };
  }
  return manual(issue, whys);
}

const undriven: Read = (issue, setting) =>
  issue.changed !== true && inSession(issue) ? SESSION : unpicked(issue, setting);

type Read = (issue: Listed, setting: Setting, phase: Phase) => Standing;

/** 状態ごとの読み方。無い状態は、AI のセッションか PR のチェックが進めている */
const READ: Readonly<Partial<Record<Phase, Read>>> = {
  "human-driven": undriven,
  done: undriven,
  "human-wait": humanWait,
  "approve-wait": approveWait,
  "refine-wait": startWait,
  "research-wait": researchWait,
  "implement-wait": startWait,
};

/** 自動の側が動かすはずのもの（動かしていないリポジトリでは進まない）。実装しない種類は、動かしても始まらない */
function automatic(phase: Phase, issue: SnapshotIssue): boolean {
  if (phase === "human-wait") return NOT_STARTED.has(issue.wait);
  if (READ[phase] === startWait) return !unstartable(issue.labels);
  // PR の Approve とマージは、動かしていなくても人の番
  return phase !== "approve-wait" && READ[phase] !== undriven;
}

export function standingOf(issue: Listed, setting: Setting): Standing {
  const phase = issue.phase ?? "human-driven";
  if (setting.mode !== "live" && automatic(phase, issue)) {
    return held(PHASE_NAME[phase], setting.mode === "paused" ? PAUSED_WHY : SHADOW_WHY);
  }
  const standing = (READ[phase] ?? running)(issue, setting, phase);
  const retry = gateRetryOf(issue, setting);
  return retry === null ? standing : retrying(issue, standing, retry);
}

const RETRY_PHASES: ReadonlySet<Phase | null> = new Set(["approve-wait", "review-wait"]);
const FIX_PHASES: ReadonlySet<Phase | null> = new Set(["fix-wait", "fixing"]);
const retriable = (x: Reviewed): boolean => RETRY_PHASES.has(x.phase) || x.wait === "gate-missing";

/** 動かしていないリポジトリでは、動かし直しも止まる */
export const gateRetryOf = (issue: Listed, setting: Setting): GateRetry | null =>
  setting.mode === "live" && retriable(issue) ? issue.retry : null;

/** 知らせた後と、人のレビューが要る PR は、動かし直しの間も人の番のまま */
function retrying(issue: Listed, standing: Standing, { tries }: GateRetry): Standing {
  const reason = `PR に必須の検査が付かないので、自動で ${tries} 回動かし直した（付くまで、間隔を延ばしながら続ける）`;
  if (issue.phase === "human-wait" || needsReview(issue.labels)) {
    return { ...standing, reasons: [...standing.reasons, reason] };
  }
  return {
    place: "running",
    ...NOT_HELD,
    state: "必須の検査を動かし直している",
    reasons: [reason],
    todo: null,
    people: [],
  };
}

/** retry: この見直しで変わった動かし直し（変わらなければ undefined） */
export type Review = Reviewed & { at: number; retry?: GateRetry | null | undefined };

/** 直しの間も、台帳の回数は残る（gateRetryOf が隠す）。ほかの状態に移ったら終わり */
function retryAfter(before: GateRetry | null, reviews: readonly Review[]): GateRetry | null {
  let retry = before;
  for (const review of reviews) {
    if (!retriable(review) && !FIX_PHASES.has(review.phase)) retry = null;
    else if (review.retry !== undefined) ({ retry } = review);
  }
  return retry;
}

/**
 * 控えの後の見直しの答えを重ねる（閉じた Issue は null）。見直しの記録は、着手を止めた理由を持たないので、
 * 状態が変わったら、控えにある理由は捨てる
 */
export function withReviews(issue: SnapshotIssue, reviews: readonly Review[]): Listed | null {
  let last: Reviewed & { since: number | null } = issue;
  const retry = retryAfter(issue.retry, reviews);
  for (const { phase, wait, at } of reviews) {
    if (phase !== last.phase || wait !== last.wait) last = { phase, wait, since: at };
  }
  if (last === issue) return retry === issue.retry ? issue : { ...issue, retry };
  if (last.phase === "done") return null;
  const unknown = { blockedBy: 0, overlapWith: [], linkedHold: null, autoSkip: null };
  return { ...issue, ...last, ...unknown, retry, changed: true };
}
