/**
 * GitHub の答えを、Mergify の条件が読む属性にする（https://docs.mergify.com/configuration/conditions/ の一覧の一部）。
 */
import type { Fact, Facts } from "./mergify-condition.ts";

export type CheckRun = {
  id: number;
  name: string;
  /** 走っている間は null */
  conclusion: string | null;
  completed_at: string | null;
  app: { slug: string } | null;
  check_suite: { id: number } | null;
  /** GitHub Actions のジョブが付けたものなら、そのワークフロー。API で付けたもの・ほかの App のものには無い */
  workflow?: { path: string; event: string };
};

export type PullFacts = {
  repository: string;
  pull: {
    number: number;
    title: string;
    body: string | null;
    draft: boolean;
    changed_files: number;
    user: { login: string };
    labels: readonly { name: string }[];
    head: { ref: string; repo: { full_name: string } | null };
    base: { ref: string };
    /** GitHub の Stacked PR の層なら付く */
    stack?: { base: { ref: string } } | null;
  };
  files: readonly { filename: string; previous_filename?: string }[];
  /** 古い順 */
  reviews: readonly { state: string; user: { login: string } | null }[];
  /** 書き込みの権限のある人。Approve はこの人のものだけを数える */
  writers: ReadonlySet<string>;
  runs: readonly CheckRun[];
  /** commit status。creator は付けた人か App（`<slug>[bot]`） */
  statuses: readonly { context: string; state: string; creator: { login: string } | null }[];
  commitsBehind: number;
  /** 列にいなければ -1 */
  queuePosition: number;
};

/** 結果 → 当たる属性（https://docs.mergify.com/configuration/conditions/checks/） */
const MATCHED: Readonly<Record<string, readonly string[]>> = {
  success: ["check-success"],
  neutral: ["check-neutral"],
  skipped: ["check-skipped"],
  failure: ["check-failure"],
  action_required: ["check-failure"],
  error: ["check-failure"],
  timed_out: ["check-failure", "check-timed-out"],
  cancelled: ["check-failure", "check-cancelled"],
  stale: ["check-stale"],
};

const CHECK_ATTRIBUTES = [...new Set(["check", "check-pending", ...Object.values(MATCHED).flat()])];

const newer = (a: CheckRun, b: CheckRun): boolean => {
  const [x, y] = [a.check_suite?.id ?? 0, b.check_suite?.id ?? 0];
  return x === y ? a.id > b.id : x > y;
};

/** App を書かない名前は、走っているものか、最後に終わったもの */
const later = (a: CheckRun, b: CheckRun): boolean =>
  a.conclusion === null ||
  (b.conclusion !== null && (a.completed_at ?? "") > (b.completed_at ?? ""));

/** 人が手で・時刻で動かした実行。ほかの出来事の実行もあれば、GitHub はマージの判断に数えない */
const ASIDE = new Set(["schedule", "workflow_dispatch", "repository_dispatch"]);

/** 後ろのものほど通しにくい。並びに無い結果は、いちばん通しにくい失敗とみなす */
const LENIENT = ["success", "skipped", "neutral", null];

/**
 * 同じ App の同じ名前のチェックのうち、答えにするもの。ワークフローごとに最新のものを取り、いちばん通しにくいものを選ぶ。
 * 別のワークフローに同じ名前のジョブを足しても、元のジョブの失敗を隠せないようにするため（GitHub の必須チェックと同じ読み方）
 */
function strictest(runs: readonly CheckRun[]): CheckRun[] {
  const groups = [...pick(runs, ({ workflow: w }) => (w ? `${w.path} ${w.event}` : ""), newer)];
  const main = groups.filter(([, run]) => !ASIDE.has(run.workflow?.event ?? ""));
  const rank = (run: CheckRun) => LENIENT.indexOf(run.conclusion);
  const order = (run: CheckRun) => (rank(run) === -1 ? LENIENT.length : rank(run));
  const all = (main.length > 0 ? main : groups).map(([, run]) => run);
  return all.toSorted((a, b) => order(b) - order(a)).slice(0, 1);
}

/** 鍵ごとに、wins が勝つと言うものを残す */
function pick(
  runs: Iterable<CheckRun>,
  keyOf: (run: CheckRun) => string,
  wins: (a: CheckRun, b: CheckRun) => boolean,
): Map<string, CheckRun> {
  const out = new Map<string, CheckRun>();
  for (const run of runs) {
    const known = out.get(keyOf(run));
    if (known === undefined || wins(run, known)) out.set(keyOf(run), run);
  }
  return out;
}

/**
 * チェックの名前（`@<App>/<名前>` と、名前だけの両方）→ 今の結果。`@` で始まる名前は、App の付いた名前と見分けられないので、
 * 名前だけのほうには入れず、unclearNames で「決められない」とする
 */
function verdicts({ runs, statuses }: PullFacts): Map<string, string | null> {
  const nameOf = (run: CheckRun) => `@${run.app?.slug ?? ""}/${run.name}`;
  const byApp = pick([...Map.groupBy(runs, nameOf).values()].flatMap(strictest), nameOf, newer);
  const named = [...byApp.values()].filter((run) => !run.name.startsWith("@"));
  const bare = pick(named, (run) => run.name, later);
  const out = new Map([...bare, ...byApp].map(([key, run]) => [key, run.conclusion]));
  for (const { context, state, creator } of statuses) {
    const conclusion = state === "pending" ? null : state;
    // 名前だけの条件では、commit status がチェックに勝つ
    if (!context.startsWith("@")) out.set(context, conclusion);
    const app = /^(.+)\[bot\]$/u.exec(creator?.login ?? "")?.[1];
    const qualified = `@${app}/${context}`;
    if (app !== undefined && !byApp.has(qualified)) out.set(qualified, conclusion);
  }
  return out;
}

const unclearNames = ({ runs, statuses }: PullFacts): string[] =>
  [...runs.map((r) => r.name), ...statuses.map((s) => s.context)].filter((n) => n.startsWith("@"));

function checkFacts(input: PullFacts): [string, Fact][] {
  const found = verdicts(input);
  const unclear = unclearNames(input);
  const matching = (attribute: string) =>
    [...found].filter(([, conclusion]) => {
      if (attribute === "check") return true;
      if (conclusion === null) return attribute === "check-pending";
      // 知らない結果は、落ちたとみなす
      return (MATCHED[conclusion] ?? ["check-failure"]).includes(attribute);
    });
  return CHECK_ATTRIBUTES.map((attribute) => {
    const values = matching(attribute).map(([name]) => name);
    // 数えるのは名前だけのほう（App 付きの名前と二重に数えない）
    return [
      attribute,
      { values, count: values.filter((name) => !name.startsWith("@")).length, unclear },
    ];
  });
}

/** 人ごとの、最後の Approve・変更の要求・取り下げ。コメントだけのレビューは、前の答えを消さない */
function reviewers(input: PullFacts, state: string): string[] {
  const last = new Map<string, string>();
  for (const review of input.reviews)
    if (
      review.user !== null &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)
    )
      last.set(review.user.login, review.state);
  return [...last].filter(([, s]) => s === state).map(([login]) => login);
}

export function mergeFacts(input: PullFacts): Facts {
  const { pull, repository, files } = input;
  const headRepository = pull.head.repo?.full_name ?? "";
  // 改名は、前のパスでも数える
  const paths = files.flatMap((f) => [
    f.filename,
    ...(f.previous_filename ? [f.previous_filename] : []),
  ]);
  return new Map<string, Fact>([
    ["number", pull.number],
    ["title", pull.title],
    ["body-raw", pull.body ?? ""],
    ["draft", pull.draft],
    ["author", pull.user.login],
    ["label", { values: pull.labels.map((l) => l.name) }],
    // Stacked PR の層では、積んだ先でなく、スタックの向き先（Mergify の判定がこうなっている）
    ["base", pull.stack?.base.ref ?? pull.base.ref],
    ["head", pull.head.ref],
    ["head-repo-full-name", headRepository],
    ["from-fork", headRepository !== repository],
    ["repository-full-name", repository],
    // GitHub は 3,000 件までしか返さない。全部を読めていなければ、パスの条件は判定できない
    [
      "files",
      {
        count: pull.changed_files,
        ...(files.length >= pull.changed_files ? { values: paths } : {}),
      },
    ],
    [
      "approved-reviews-by",
      { values: reviewers(input, "APPROVED").filter((login) => input.writers.has(login)) },
    ],
    ["changes-requested-reviews-by", { values: reviewers(input, "CHANGES_REQUESTED") }],
    ["commits-behind", { count: input.commitsBehind }],
    ["queue-position", input.queuePosition],
    ...checkFacts(input),
  ]);
}

/** Stacked PR の下の層が入ると、GitHub が向き先をスタックの向き先に替える */
export const onLowerLayer = ({ stack, base }: PullFacts["pull"]): boolean =>
  stack !== undefined && stack !== null && stack.base.ref !== base.ref;
