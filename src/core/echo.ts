/**
 * 係の書き込みのこだま（Issue #70）。
 *
 * この PoC では、持ち主（人）・Routine のセッション・係の書き込みが同じ GitHub のアカウントで動くので、出来事の送り手
 * （sender）では、だれの操作かを見分けられない（送り手で捨てると、人の操作まで捨てる）。そこで、こだまは中身で見分ける。
 * 係は、ラベルを写す前に「どの Issue に・どのラベルを・付けるか外すか・いつ」を台帳に覚える（expectedChanges）。
 * 届いたラベルの出来事が、覚えた書き込みと同じ中身で、書き込みの間（の前後の少しのずれ）に GitHub で起きたものなら、
 * こだまとして受け流す（findEcho）。1 つの書き込みが受け流すのは、1 つの出来事だけ。
 * 書き終えたら、外すと覚えたのに外していない（付いていなかった）ラベルの覚えを消し、認める間を書き終えた少し後までに縮める
 * （echoUntil。指揮の endLabel）。付けるラベルは、届いたラベルの出来事から付いていると知っているものを覚えない
 * （それ以外は、もう付いていたかを受け手が知らないので、間を縮めるだけ）。
 * 向きの逆の出来事（係が付けたラベルを外した・外したラベルを付けた）は、こだまにしない（人の操作として扱う）。
 * そのときは、まだこだまの来ていない覚えの間を、その出来事の時刻までに縮める（cutByOpposite。こだまが遅れた・落ちた後の
 * 人の付け直しを、こだまと取り違えない）。
 *
 * 時刻は、出来事が GitHub で起きた時刻（core/github.ts の githubEventTime）で比べる。届いた時刻ではないので、
 * 受け箱の渡し直しで遅れて届いたこだまも見分けられる。
 */
import type { StatusLabel } from "./types.ts";

/**
 * ラベルの出来事の中身（Issue の出来事の label.name と action）。labels は、その出来事の後に Issue に付いている
 * ラベルの一覧（issue.labels。指揮が、付いているラベルを知るのに使う。前からある受け箱の行には無い）
 */
export type LabelChange = { label: string; action: "labeled" | "unlabeled"; labels?: string[] };

/** 係が書くと覚えたラベルの変更。from〜until の間に GitHub で起きた、同じ中身の出来事を、こだまとして受け流す */
export type ExpectedChange = {
  label: string;
  action: "labeled" | "unlabeled";
  from: number;
  until: number;
};

/**
 * 写しを書き始めた時刻より前に、こだまと認める長さ（GitHub の時計と Worker の時計のずれ。GitHub の時刻は秒の精度）
 */
export const ECHO_SKEW_MS = 60_000;

/**
 * 写しを書き始めた時刻から、こだまと認める長さ。書く手の印（director.ts の LABEL_LEASE_MS。3 分）の間に書き終えなければ、
 * 受け手は書く手を空けるので、その後に起きた出来事は、この写しのこだまではない。時計のずれの分を足す
 */
export const ECHO_WINDOW_MS = 3 * 60_000 + ECHO_SKEW_MS;

/**
 * 写しを書き終えた（書けなかったときも）時刻 at の後に、こだまと認める終わり。書き終えた後に GitHub で起きた出来事は、
 * その写しのこだまではない（時計のずれの分だけ待つ）。受け直すときは、書き始めに覚え直して延ばす
 */
export function echoUntil(at: number): number {
  return at + ECHO_SKEW_MS;
}

/**
 * 人の操作として通した出来事（こだまでない）の後に、こだまと認める間を縮める覚え。
 * 同じラベルで向きの逆の操作が時刻 at に GitHub で起きたなら、まだこだまの来ていない係の変更は、それより前に起きている。
 * そこで、その向きの覚えの終わりを at までにする（こだまが遅れた・落ちたときに、人の付け直しを、こだまと取り違えない）。
 * 遅れて届く本物のこだまは、at より前に起きているので、縮めた後の間にまだ入る。
 * この理屈が成り立つのは、at より前に書き始めた写しの覚えだけ（from が fromAtMost 以下。from は書き始めの ECHO_SKEW_MS 前）。
 * 書き始める前に起きた人の操作が、書き始めた後に届いたときは、その写しの覚えを縮めない
 */
export function cutByOpposite(
  change: LabelChange,
  at: number,
): { label: string; action: "labeled" | "unlabeled"; until: number; fromAtMost: number } {
  return {
    label: change.label.toLowerCase(),
    action: change.action === "labeled" ? "unlabeled" : "labeled",
    until: at,
    fromAtMost: at - ECHO_SKEW_MS,
  };
}

/** 覚えた書き込みを残す長さ（受け箱の渡し直しで遅れて届くこだまも見分けるため。こだまの時刻は GitHub で起きた時刻） */
export const ECHO_KEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * 写し（付けるラベル・外すラベル）を、書き始める時刻 at に覚える変更に直す。
 * 付けるのは labeled、外すのは unlabeled。もう付いているラベルを付けても、付いていないラベルを外しても、GitHub は出来事を
 * 送らないので、覚えた変更のうちこだまが来ないものもある。present は、指揮に届いたいちばん新しいラベルの出来事の
 * ラベルの一覧（LabelChange の labels。小文字）。付いていると知っているラベルを付ける変更は覚えない（こだまは来ない。覚えると、間のうちに人が外して
 * 付け直した操作を、こだまと取り違える）。外す変更は、書き終えたときに受け手が本当に外したものに絞る（指揮の endLabel）。
 */
export function expectedChanges(
  sync: { add: readonly StatusLabel[]; remove: readonly StatusLabel[] },
  at: number,
  present: ReadonlySet<string> = new Set(),
): ExpectedChange[] {
  const window = { from: at - ECHO_SKEW_MS, until: at + ECHO_WINDOW_MS };
  return [
    ...sync.add
      .filter((label) => !present.has(label.toLowerCase()))
      .map((label) => ({ label, action: "labeled" as const, ...window })),
    ...sync.remove.map((label) => ({ label, action: "unlabeled" as const, ...window })),
  ];
}

/**
 * 届いたラベルの出来事（GitHub で起きた時刻 at）が、覚えた変更のこだまか。こだまなら、受け流す元の変更（いちばん早く
 * 覚えたもの）の位置を返す。こだまでなければ null。
 * ラベルの名前は、GitHub と同じく大文字と小文字を区別しない。向き（labeled・unlabeled）が違えば、こだまではない。
 */
export function findEcho(
  expected: readonly ExpectedChange[],
  change: LabelChange,
  at: number,
): number | null {
  const name = change.label.toLowerCase();
  const index = expected.findIndex(
    (e) =>
      e.action === change.action && e.label.toLowerCase() === name && e.from <= at && at <= e.until,
  );
  return index === -1 ? null : index;
}
