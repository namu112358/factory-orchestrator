/**
 * 偽の GitHub。外へは出ない。テストと壊す試験で使い回す。
 *
 * 書く口（ラベルの写しの受け手が呼ぶ）:
 * - `DELETE /repos/{owner}/{repo}/issues/{n}/labels/{name}`: 付いていれば外して 200、無ければ 404（本物と同じ）。
 * - `POST /repos/{owner}/{repo}/issues/{n}/labels`（`{ labels: [...] }`）: 足して 200。付いていても同じ。
 * - `POST /graphql`（`markPullRequestReadyForReview`。変数 id は PR の node_id `PR_<番号>`）: その PR の draft を外す。
 *   reviewThreads の問い合わせ（読むだけなので、method を QUERY と残し、writes に入れない）には、`reviewThreads` に置いたスレッドを返す。
 * - `PATCH /repos/{owner}/{repo}/issues/{n}`（知らない番号は 404）: `{ state: "closed" }` なら閉じ（`state_reason` と閉じた時刻を残す）、`{ state: "open" }` なら開ける。
 * - `POST /repos/{owner}/{repo}/issues`（`{ title, body, labels }`）: 次の番号で Issue を作り、`created` に積んで 201。
 * - `PUT /repos/{owner}/{repo}/pulls/{n}/update-branch`（`{ expected_head_sha }`）: 本物と同じに、頭が expected_head_sha と違う・
 *   土台より遅れていない（`behindBy` が 0）なら 422。取り込めたら、頭の commit を `mergedSha` にし、遅れを 0 にして 202。
 * - `GET /git/commits/{sha}`・`POST /git/commits`・`PATCH /git/refs/heads/{branch}`: 頭に空の commit を積む。頭が親でなければ
 *   （早送りにならない）422。頭は `emptySha` になる
 * - `POST /repos/{owner}/{repo}/issues/{n}/assignees`（`{ assignees }`）: PR か Issue（`issueAssignees`）の担当者に足して 201（本物と
 *   同じに、`unassignable` の人は黙って外す）。DELETE は外して 200。
 * - `POST /repos/{owner}/{repo}/pulls/{n}/requested_reviewers`（`{ reviewers }`）: レビューを頼んで 201。PR の作者（`author`。
 *   無ければPR を作る bot）その人なら、本物と同じに 422。
 * - `POST /repos/{owner}/{repo}/issues/{n}/sub_issues`・`.../dependencies/blocked_by`（番号でなく Issue の id を渡す）: 親（`parents`）・
 *   前提（`dependencies`）を結んで 201。もう結んであれば 422。GET で一覧
 * - `GET /repos/{owner}/{repo}/issues/{n}/dependencies/blocking`: その Issue を前提にしている Issue の一覧（`dependencies` を逆に
 *   引いたものと、`foreignDependents` に置いた別のリポジトリのもの）
 *
 * 読む口（毎時の突き合わせが呼ぶ。ラベルは書く口と同じものを返す）:
 * - `GET /repos/{owner}/{repo}/issues?state=open&per_page=&page=`: 開いている Issue とラベル（`bodies` に置いた Issue は本文も。
 *   次のページがあれば、本物と同じに `Link` を返す）
 * - `GET /repos/{owner}/{repo}/issues?state=closed&labels=&per_page=&page=`: 閉じた Issue のうち、labels（`,` 区切り）を
 *   すべて持つもの（本物と同じ。labels が無ければ閉じた Issue のすべて）
 * - `GET /repos/{owner}/{repo}/issues/{n}`: 1 つの Issue の開閉（知らない番号は 404）。`unreadable` に置いた Issue は、置いた status で
 *   失敗するか、移した先の Issue（番号が違う）を返す（本物は 301 で、fetch が追った後の答え）
 * - `GET /repos/{owner}/{repo}/issues/{n}/labels`: 1 つの Issue に付いているラベル（ラベルの写しの受け手も呼ぶ）
 * - `GET /repos/{owner}/{repo}/issues/{n}/parent`: 親の Issue（`parents` に置いたもの。無ければ 404）。`sub_issues_summary` は、
 *   `parents` で同じ親を持つ子の数と、そのうち閉じた数。Issue の答えには、閉じた Issue の `state_reason`・`closed_at`
 *   （`closeInfo` に置いたもの）と、親を持つ Issue の `parent_issue_url` も入る
 * - `GET /repos/{owner}/{repo}/issues/{n}/timeline`: `timelines` に置いた出来事と、コメントと、本文に番号のある PR からの参照（ページは分けない）
 * - `GET /repos/{owner}/{repo}/issues/{n}/comments?since=`: コメント（`comments` と、その書いた時刻と人）。since より前は返さない。
 *   per_page があれば、page のページだけを返す
 * - `GET /repos/{owner}/{repo}/issues/comments/{id}`: 1 つのコメント（`issueComments` に置いたもの。知らない番号は 404。
 *   `issue_url` は、置いた `repository`（無ければ呼ばれたリポジトリ）のその Issue。`written` に置いた欄（書いた人・時刻）も入る）
 * - `GET /repos/{owner}/{repo}/pulls`: PR（`pulls` に置いたもの）
 * - `GET /repos/{owner}/{repo}/pulls/{n}`: 1 つの PR（知らない番号は 404。土台との衝突 `mergeable`・`mergeable_state` はここだけ）
 * - `GET /repos/{owner}/{repo}/commits/{ref}/statuses`: commit status（`statuses` に置いたもの。`statusesAnswer` を置けば、その失敗）
 * - `GET /repos/{owner}/{repo}/commits/{ref}/check-runs`: チェック（`checks` に ref（SHA かブランチの名前）で置いたもの。無ければ空。ページの分け方は出来事と同じ）
 * - `GET /repos/{owner}/{repo}/compare/{base}...{head}`: 頭が head の PR の `behindBy`（無ければ 0）を behind_by に返す
 * - `GET /repos/{owner}/{repo}/pulls/{n}/reviews`: レビュー（`reviews` に置いたもの。無ければ空）
 * - `GET /repos/{owner}/{repo}/pulls/{n}/files`: 変更ファイル（`files` に置いたもの。無ければ空）
 * - `GET /repos/{owner}/{repo}/issues/{n}/events?per_page=&page=`: 出来事（`events` に置いたもの。古い順。無ければ空。
 *   次のページがあれば、本物と同じに `Link` に `rel="next"`・`rel="last"` を返す）
 * - `GET /repos/{owner}/{repo}/collaborators/{username}/permission`: 書き手の権限（`permissions` に置いた role_name。
 *   無ければ read）。`permissionFailures` に置いた人は、置いた status で失敗する
 *
 * - `GET /repos/{owner}/{repo}/hooks`: リポジトリの Webhook（`hooks` に置いたもの。`hooksStatus` を置くと、その status で失敗する）
 * - `GET /repos/{owner}/{repo}/hooks/{id}/deliveries?per_page=&cursor=`: Webhook の配達（`deliveries` に置いたもの。新しい順に
 *   置く。次のページがあれば、本物と同じに `Link` の `rel="next"` に cursor を付けて返す。`deliveriesStatus` を置くと、その
 *   status で失敗する）
 * - `GET /repos/{owner}/{repo}`: リポジトリの `id`（`repositoryId`）
 * - `GET /app/hook/config`: App の Webhook の設定（`appHookUrl` を `url` に返す。置かなければ 404）
 * - `GET /app/hook/deliveries?per_page=&cursor=`: App の Webhook の配達（`appDeliveries` に新しい順に置く。ページは
 *   リポジトリの Webhook の配達と同じ。`appDeliveriesStatus` を置くと、その status で失敗する）
 *
 * App のトークン（`GET /repos/{owner}/{repo}/installation`・`POST /app/installations/{id}/access_tokens`）は、インストールの
 * ID `FAKE_INSTALLATION_ID` で、トークン `FAKE_INSTALLATION_TOKEN` を作る。書く権限を頼むと、その名前を後ろに付ける（`+issues` など）。
 * 呼ばれた口と `authorization` は `authorizations` に積む。ラベルの書く口は、App のトークンに、PR の番号なら `pull_requests`、Issue の
 * 番号なら `issues` の書く権限が無ければ、本物と同じに 403（App のトークンでないものは見ない）。
 *
 * Issue の開閉・ラベル・PR は、テストが人の手の代わりに変える（`addLabel`・`close`・`pulls`）。
 * 書く口で本当に変わったラベル（付いていなかったものを付けた・付いていたものを外した）は、`echoes` に積む
 * （本物の GitHub は、そのたびに Webhook を送る。送るかと、いつ送るかはテストが決める）。
 * failNext に数を置くと、その回数だけ status を返して失敗する（読む口も書く口も）。
 * hangNext に数を置くと、その回数だけ答えを返さない（呼んだ側が signal で取り消すまで待つ）。
 */
import { byCodeUnit } from "../../../src/flow/core/order.ts";
import type { RateLimit } from "../../../src/github/core/rate-limit.ts";

export type FakePull = {
  number: number;
  /** `claude/issue-<番号>` なら、その Issue の PR になる */
  ref: string;
  sha: string;
  state: "open" | "closed";
  draft: boolean;
  mergedAt: string | null;
  /** 向き先（既定は main） */
  base?: string;
  fork?: boolean;
  /**
   * `GET /pulls/{n}` の答えの `mergeable`・`mergeable_state`。一覧の答えには入れない（本物と同じ）。
   * 無ければ衝突していない（true・clean）
   */
  mergeable?: boolean | null;
  mergeableState?: string;
  /** PR の作者（無ければPR を作る bot） */
  author?: string;
  /** 担当者（POST /issues/{n}/assignees で足す） */
  assignees?: string[];
  /** レビューを頼んだ人（POST /pulls/{n}/requested_reviewers で足す） */
  requested?: string[];
  /** 土台より遅れている commit の数（compare の behind_by）。無ければ 0 */
  behindBy?: number;
  /** PR の本文（一覧の答えの body。無ければ null） */
  body?: string;
  /** update-branch で取り込んだ後の頭の commit（無ければ取り込めない。422 を返す） */
  mergedSha?: string;
  /** 空の commit を積んだ後の頭の commit */
  emptySha?: string;
};

export const FAKE_REPOSITORY = "owner/repo";

export const FAKE_INSTALLATION_ID = 77;

/** 本体の Worker の App のアカウント（コメントと Issue を書く） */
const FAKE_BOT = "n-factory-orchestrator[bot]";

/** Issue の id は、番号と取り違えたら分かるようにずらす */
export const FAKE_ID_BASE = 1_000_000;

const JOIN_PATH = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/(sub_issues|dependencies\/blocked_by)$/u;

/** 本物のトークンではない */
export const FAKE_INSTALLATION_TOKEN = "fake-installation-token";

type FakeDelivery = {
  id: number;
  delivered_at: string;
  status_code: number;
  repository_id?: number | null;
};

/** 本物なら Webhook が届く。labels は変えた後のラベルの一覧 */
export type FakeLabelChange = {
  issue: number;
  label: string;
  action: "labeled" | "unlabeled";
  labels: string[];
  at: number;
};

type GraphqlBody = { query: string; variables: { id: string; number?: number } };

export class FakeGithub {
  /** テストが取り出して、Webhook として届ける */
  readonly echoes: FakeLabelChange[] = [];
  readonly labels = new Map<number, Set<string>>();
  /** 番号 → 消された・移された・読めない Issue の、1 件の答え */
  readonly unreadable = new Map<number, { status: number } | { movedTo: number }>();
  /** 閉じた Issue の番号（labels にある Issue で、ここに無いものは開いている） */
  readonly closed = new Set<number>();
  readonly pulls: FakePull[] = [];
  readonly checks = new Map<
    string,
    {
      name: string;
      status: string;
      conclusion: string | null;
      app?: { slug?: string; id?: number };
      started_at?: string;
      completed_at?: string;
      output?: { title: string | null };
      head_sha?: string;
      details_url?: string;
    }[]
  >();
  /** commit → 付いた commit status。新しい順 */
  readonly statuses = new Map<
    string,
    { context: string; state: string; creator?: { login: string }; updated_at?: string }[]
  >();
  /** 置くと、commit status を読む口がこの答えを返す */
  statusesAnswer: { status: number; message: string; headers?: Record<string, string> } | null =
    null;
  /** Issue → 前提（POST /issues/{n}/dependencies/blocked_by で結んだもの） */
  readonly dependencies = new Map<number, number[]>();
  /** Issue → それを前提にしている、別のリポジトリの Issue の番号 */
  readonly foreignDependents = new Map<number, number[]>();
  /** 子 → 親 */
  readonly parents = new Map<number, number>();
  /** 置いた Issue だけ、Issue の答えに body が入る */
  readonly bodies = new Map<number, string>();
  /** `POST /issues` で作った Issue */
  readonly created: { number: number; title: string; body: string; labels: string[] }[] = [];
  /** 置いた Issue だけ、Issue の答えに issue_dependencies_summary が入る（値は開いている前提の数） */
  readonly blockedBy = new Map<number, number>();
  /** PR の番号 → `GET /pulls/{n}/reviews` の答え */
  readonly reviews = new Map<number, unknown[]>();

  /** PR の番号 → GraphQL の reviewThreads の nodes */
  readonly reviewThreads = new Map<number, unknown[]>();
  /** PR の番号 → `GET /pulls/{n}/files` の答え */
  readonly files = new Map<number, unknown[]>();
  /** PR の番号 → `GET /pulls/{n}/files` が失敗して返す status */
  readonly filesStatus = new Map<number, number>();
  /** 番号 → `GET /issues/{n}/events` の答え。古い順 */
  readonly events = new Map<number, unknown[]>();
  /** 置いた Issue だけ、Issue の答えに updated_at が入る（UNIX 時刻のミリ秒） */
  readonly updatedAt = new Map<number, number>();
  /** 置いた Issue だけ、Issue の答えに created_at が入る（UNIX 時刻のミリ秒） */
  readonly createdAt = new Map<number, number>();
  /** 番号 → timeline に足す出来事（ラベルの付け外し・参照・コメントのほか） */
  readonly timelines = new Map<number, unknown[]>();
  /** Issue を書いた人。置かない Issue は、持ち主（OWNER）が書いたものとして答える */
  readonly authors = new Map<number, { login: string; association: string; type?: string }>();
  /** 書き手の login（小文字）→ role_name（admin・maintain・write・triage・read）。無い人は read */
  readonly permissions = new Map<string, string>();
  /** 小文字のログイン名 → 返す status */
  readonly permissionFailures = new Map<string, number>();
  /**
   * 小文字のログイン名。権限を聞くと、呼んだ側の時間切れ（AbortSignal.timeout が切れた）と同じ誤りで、待たずに落とす
   * （オーケストレーターの読む時間切れは 10 秒で、hangNext では試験が長くなるため）
   */
  readonly permissionTimeouts = new Set<string>();
  readonly hooks: { id: number; config: { url: string } }[] = [];
  /** hook の ID → 新しい順の配達 */
  readonly deliveries = new Map<number, FakeDelivery[]>();
  /** `GET /repos/{owner}/{repo}` の id */
  repositoryId = 4242;
  /** App の Webhook の config.url（null なら `GET /app/hook/config` は 404） */
  appHookUrl: string | null = null;
  /** 置くと、`GET /app` が、この名前の App を答える */
  appSlug: string | null = null;
  /** 新しい順の、App の Webhook の配達 */
  readonly appDeliveries: FakeDelivery[] = [];
  /** 置くと、`GET /app/hook/deliveries` がこの status で失敗する */
  appDeliveriesStatus: number | null = null;
  /** 呼ばれた口と、その authorization の見出し */
  readonly authorizations: { method: string; path: string; authorization: string | null }[] = [];
  /** 置くと、`GET /hooks` がこの status で失敗する */
  hooksStatus: number | null = null;
  /** 置くと、`GET /hooks/{id}/deliveries` がこの status で失敗する */
  deliveriesStatus: number | null = null;
  readonly calls: { method: string; path: string }[] = [];
  /** 呼ばれた道と問いの文字列（`?` から。無ければ空）。calls と同じ並び */
  readonly queries: { path: string; query: string }[] = [];
  failNext: { count: number; status: number } = { count: 0, status: 502 };
  hangNext = 0;
  /** 置くと、どの答えの見出しにも、この残りを付ける（自分では減らない） */
  rateLimit: RateLimit | null = null;
  /** トークン → そのトークンで呼んだ答えに付ける残り（rateLimit より先に見る） */
  readonly rateLimits = new Map<string, RateLimit>();
  /** 置くと、App のトークンを作る口（`GET /repos/{owner}/{repo}/installation`）がこの status で失敗する */
  installationStatus: number | null = null;

  /** 作った空の commit と、その親 */
  private readonly emptyParents = new Map<string, string>();

  /** `PUT /pulls/{n}/update-branch` が受けた頼み（断ったものも） */
  readonly branchUpdates: { pr: number; expectedHeadSha: string | undefined }[] = [];
  /** true なら、本物と同じに、Issue の一覧に開いた PR も入れる */
  listsPulls = false;
  /** ブランチ → push した人（新しい順）。`GET /activity` の答えの元 */
  readonly pushers = new Map<string, string[]>();
  /** 置いた回数だけ、`GET /activity` が 503 で失敗する */
  failActivity = 0;
  /** Issue の番号 → 担当者。置いていない Issue の担当者は、作った人（inputs.ts の issueLabel）と同じ defaultAssignee */
  readonly issueAssignees = new Map<number, string[]>();
  /** null なら、置いていない Issue の担当者は空 */
  defaultAssignee: string | null = "someone";
  /** 置いた回数だけ、`DELETE /issues/{n}/assignees` が 503 で失敗する */
  failUnassign = 0;
  /** 担当者に足せない人（小文字のログイン名） */
  readonly unassignable = new Set<string>();
  /** 置いた回数だけ、`POST /issues/{n}/assignees` が 503 で失敗する */
  failAssignees = 0;
  /** true なら、failAssignees の失敗を、503 でなく、答えの無い時間切れにする */
  assigneesTimeOut = false;
  /** 置くと、markPullRequestReadyForReview に、200 でこの誤りを返す（draft は外さない） */
  graphqlErrors: { type?: string; message: string }[] | null = null;
  /** true なら、非公開のリポジトリと同じに、Contents を書けない App のトークンの markPullRequestReadyForReview を断る */
  readyNeedsContents = false;
  /** App に無い書き込みの権限。頼まれたら、本物と同じに 422 でトークンを作らない */
  readonly missingWrites = new Set<string>();
  /** 置いた回数だけ、Contents の書き込みを頼んだトークンを作る口が 500 で失敗する */
  failContentsToken = 0;

  constructor(initial: Record<number, string[]> = {}) {
    for (const [issue, names] of Object.entries(initial))
      this.labels.set(Number(issue), new Set(names));
  }

  /** POST /issues/{n}/comments */
  readonly comments = new Map<number, string[]>();

  /** comments と同じ並びの、書いた時刻（UNIX 時刻のミリ秒） */
  readonly commentedAt = new Map<number, number[]>();

  /** `<Issue>:<comments の並びの番号>` → 書いた人（無ければ bot） */
  private readonly commentAuthors = new Map<string, string>();

  /** 閉じた Issue の閉じ方と時刻 */
  readonly closeInfo = new Map<number, { reason: string; at: number }>();

  /** at に書いたコメントを置く（Webhook は送らない） */
  addComment(issue: number, body: string, at: number = Date.now(), author = FAKE_BOT): void {
    this.commentAuthors.set(`${issue}:${this.comments.get(issue)?.length ?? 0}`, author);
    this.comments.set(issue, [...(this.comments.get(issue) ?? []), body]);
    this.commentedAt.set(issue, [...(this.commentedAt.get(issue) ?? []), at]);
  }

  /** コメントの番号 → `GET /issues/comments/{id}` の答えの元 */
  readonly issueComments = new Map<
    number,
    { issue: number; body: string; repository?: string; written?: object }
  >();

  labelsOf(issue: number): string[] {
    return [...(this.labels.get(issue) ?? [])].sort(byCodeUnit);
  }

  /** GET でないもの */
  get writes(): { method: string; path: string }[] {
    return this.calls.filter((c) => c.method !== "GET" && c.method !== "QUERY");
  }

  /** Webhook は送らない。送るかはテストが決める */
  addLabel(issue: number, name: string): void {
    const set = this.labels.get(issue) ?? new Set<string>();
    set.add(name);
    this.labels.set(issue, set);
  }

  removeLabel(issue: number, name: string): void {
    this.labels.get(issue)?.delete(name);
  }

  close(issue: number): void {
    if (!this.labels.has(issue)) this.labels.set(issue, new Set());
    this.closed.add(issue);
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await this.answer(input, init);
    const sent = new Headers(input instanceof Request ? input.headers : init?.headers);
    const token = sent.get("authorization")?.replace(/^\S+ /u, "") ?? "";
    const rate = this.rateLimits.get(token) ?? this.rateLimit;
    if (rate === null) return response;
    const headers = new Headers(response.headers);
    headers.set("x-ratelimit-limit", String(rate.limit));
    headers.set("x-ratelimit-remaining", String(rate.remaining));
    headers.set("x-ratelimit-reset", String(rate.resetAt / 1000));
    return new Response(response.body, { status: response.status, headers });
  };

  private answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> | Response {
    const request = new Request(input, init);
    const url = new URL(request.url);
    this.record(request, url);
    if (this.hangNext > 0) {
      this.hangNext--;
      return untilAborted(request.signal);
    }
    if (this.failNext.count > 0) {
      this.failNext.count--;
      return new Response(null, { status: this.failNext.status });
    }
    const moved = this.moveHead(url.pathname, request);
    if (moved) return moved;
    if (request.method === "GET") return this.read(url.pathname, url.searchParams, url);
    return this.write(url.pathname, request);
  }

  private record(request: Request, url: URL): void {
    const { method } = request;
    const path = decodeURIComponent(url.pathname);
    this.calls.push({ method, path });
    this.queries.push({ path, query: url.search });
    this.authorizations.push({ method, path, authorization: request.headers.get("authorization") });
  }

  /** GET でない口（頭を替える口のほか）。どれにも合わなければ、読む口と違って本文なしの 404 */
  private write(pathname: string, request: Request): Promise<Response> | Response {
    const posted =
      request.method === "POST"
        ? (this.postShared(pathname, request) ?? this.postToNumber(pathname, request))
        : null;
    return (
      posted ??
      this.changeIssue(pathname, request) ??
      this.changeLabels(pathname, request) ??
      new Response(null, { status: 404 })
    );
  }

  private async mintToken(request: Request): Promise<Response> {
    const text = await request.text();
    if (this.failContentsToken > 0 && text.includes('"contents":"write"')) {
      this.failContentsToken--;
      return Response.json({ message: "Server Error" }, { status: 500 });
    }
    return installationToken(text, this.missingWrites);
  }

  /** 番号を持たない POST の口（graphql・App のトークン・Issue の作成）。ほかの口なら null */
  private postShared(pathname: string, request: Request): Promise<Response> | Response | null {
    if (pathname === "/graphql")
      return this.graphql(request, [this.calls.at(-1), this.authorizations.at(-1)]);
    if (pathname === ACCESS_TOKENS_PATH) return this.mintToken(request);
    return /^\/repos\/[^/]+\/[^/]+\/issues$/u.test(pathname) ? this.createIssue(request) : null;
  }

  /** 1 つの Issue か PR に足す POST の口（レビューの依頼・コメント・親と前提）。ほかの口なら null */
  private postToNumber(pathname: string, request: Request): Promise<Response> | null {
    const reviewing = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/requested_reviewers$/u.exec(pathname);
    if (reviewing) return this.requestReviewers(Number(reviewing[1]), request);
    const commented = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/u.exec(pathname);
    if (commented) return this.postComment(Number(commented[1]), request);
    const joined = JOIN_PATH.exec(pathname);
    return joined ? this.join(Number(joined[1]), joined[2] === "sub_issues", request) : null;
  }

  /** 担当者と、Issue そのものへの PATCH。ほかの口なら null */
  private changeIssue(pathname: string, request: Request): Promise<Response> | null {
    const assigning = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/assignees$/u.exec(pathname);
    if (assigning) return this.changeAssignees(Number(assigning[1]), request);
    const patched = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/u.exec(pathname);
    return patched && request.method === "PATCH"
      ? this.patchIssue(Number(patched[1]), request)
      : null;
  }

  /** ラベルの口。合うメソッドが無くても、知らない番号に空の Set を入れてから 405 */
  private changeLabels(pathname: string, request: Request): Promise<Response> | Response | null {
    const match = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels(?:\/(.+))?$/u.exec(pathname);
    if (!match) return null;
    const issue = Number(match[1]);
    const needed = this.pulls.some((p) => p.number === issue) ? "pull_requests" : "issues";
    if (lacksWrite(request, needed))
      return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    const set = this.labels.get(issue) ?? new Set<string>();
    this.labels.set(issue, set);
    if (request.method === "DELETE" && match[2])
      return this.deleteLabel(issue, set, decodeURIComponent(match[2]));
    if (request.method === "POST" && !match[2]) return this.postLabels(issue, set, request);
    return new Response(null, { status: 405 });
  }

  private deleteLabel(issue: number, set: Set<string>, name: string): Response {
    if (!set.delete(name))
      return Response.json({ message: "Label does not exist" }, { status: 404 });
    this.echo(issue, name, "unlabeled");
    return Response.json([...set].map((n) => ({ name: n })));
  }

  private async postLabels(issue: number, set: Set<string>, request: Request): Promise<Response> {
    const body = await request.json<{ labels: string[] }>();
    for (const name of body.labels) {
      if (set.has(name)) continue;
      set.add(name);
      this.echo(issue, name, "labeled");
    }
    return Response.json([...set].map((n) => ({ name: n })));
  }

  private async postComment(issue: number, request: Request): Promise<Response> {
    const body = await request.json<{ body?: string }>();
    this.addComment(issue, String(body.body ?? ""));
    return Response.json(
      { id: this.comments.get(issue)?.length, user: { login: FAKE_BOT } },
      { status: 201 },
    );
  }

  /** 知らない番号なら、本文を読まずに 404 */
  private async patchIssue(issue: number, request: Request): Promise<Response> {
    if (!this.labels.has(issue)) return Response.json({ message: "Not Found" }, { status: 404 });
    const body = await request.json<{ state?: string; state_reason?: string; body?: string }>();
    this.patchState(issue, body);
    if (body.body !== undefined) this.bodies.set(issue, body.body);
    return Response.json(this.issueJson(issue));
  }

  private async createIssue(request: Request): Promise<Response> {
    const body = await request.json<{ title: string; body: string; labels?: string[] }>();
    const number = Math.max(9000, ...this.labels.keys()) + 1;
    const labels = body.labels ?? [];
    this.labels.set(number, new Set(labels));
    this.bodies.set(number, body.body);
    this.authors.set(number, { login: FAKE_BOT, association: "NONE", type: "Bot" });
    this.issueAssignees.set(number, []);
    this.created.push({ number, title: body.title, body: body.body, labels });
    return Response.json(this.issueJson(number), { status: 201 });
  }

  /** 親（sub_issues）・前提（blocked_by）を結ぶ。本物と同じに、もう結んであれば 422 */
  private async join(issue: number, sub: boolean, request: Request): Promise<Response> {
    const body = await request.json<{ sub_issue_id?: number; issue_id?: number }>();
    const other = ((sub ? body.sub_issue_id : body.issue_id) ?? 0) - FAKE_ID_BASE;
    if (!this.labels.has(other)) return Response.json({ message: "Not Found" }, { status: 404 });
    const before = this.dependencies.get(issue) ?? [];
    if (sub ? this.parents.has(other) : before.includes(other))
      return Response.json({ message: "Validation Failed" }, { status: 422 });
    if (sub) this.parents.set(other, issue);
    else this.dependencies.set(issue, [...before, other]);
    return Response.json(this.issueJson(issue), { status: 201 });
  }

  private echo(issue: number, label: string, action: "labeled" | "unlabeled"): void {
    this.echoes.push({ issue, label, action, labels: this.labelsOf(issue), at: Date.now() });
  }

  private async graphql(
    request: Request,
    recorded: ({ method: string } | undefined)[],
  ): Promise<Response> {
    const body = await request.json<GraphqlBody>();
    if (body.query.includes("reviewThreads")) {
      for (const r of recorded) if (r) r.method = "QUERY";
      return this.threadsJson(body.variables.number ?? 0);
    }
    return this.markReady(body, request);
  }

  private markReady(body: GraphqlBody, request: Request): Response {
    const pull = this.pulls.find((p) => `PR_${p.number}` === body.variables.id);
    if (this.graphqlErrors) return Response.json({ data: null, errors: this.graphqlErrors });
    if (this.readyNeedsContents && lacksWrite(request, "contents")) {
      const message = "Resource not accessible by integration";
      return Response.json({ data: null, errors: [{ type: "FORBIDDEN", message }] });
    }
    if (!body.query.includes("markPullRequestReadyForReview") || !pull) {
      return Response.json({ data: null, errors: [{ message: "Could not resolve to a node" }] });
    }
    pull.draft = false;
    return Response.json({
      data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
    });
  }

  private threadsJson(number: number): Response {
    const pull = this.pulls.find((p) => p.number === number);
    if (this.graphqlErrors || !pull) {
      return Response.json({ data: null, errors: this.graphqlErrors ?? [{ type: "NOT_FOUND" }] });
    }
    const nodes = this.reviewThreads.get(number) ?? [];
    const pullRequest = {
      state: pull.state.toUpperCase(),
      isDraft: pull.draft,
      isCrossRepository: false,
      title: "",
      body: "",
      headRefName: pull.ref,
      headRefOid: pull.sha,
      baseRefOid: "b".repeat(40),
      author: { type: "Bot", login: "factory" },
      reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
    };
    return Response.json({ data: { repository: { pullRequest } } });
  }

  /** PR の頭を替える口。ほかの口なら null */
  private moveHead(pathname: string, request: Request): Promise<Response> | null {
    if (pathname.includes("/git/")) return this.git(pathname, request);
    const updating = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/update-branch$/u.exec(pathname);
    return updating && request.method === "PUT"
      ? this.updateBranch(Number(updating[1]), request)
      : null;
  }

  private async git(pathname: string, request: Request): Promise<Response> {
    if (request.method === "GET") {
      const sha = pathname.split("/").at(-1) ?? "";
      return Response.json({ sha, tree: { sha: `tree-${sha}` } });
    }
    if (request.method === "POST") {
      const made = await request.json<{ tree: string; parents: string[] }>();
      const pull = this.pulls.find((p) => p.sha === made.parents[0]);
      if (!pull?.emptySha || made.tree !== `tree-${pull.sha}`) {
        return Response.json({ message: "Validation Failed" }, { status: 422 });
      }
      this.emptyParents.set(pull.emptySha, pull.sha);
      return Response.json({ sha: pull.emptySha }, { status: 201 });
    }
    const branch = decodeURIComponent(pathname).split("/git/refs/heads/")[1];
    const { sha, force } = await request.json<{ sha: string; force: boolean }>();
    const pull = this.pulls.find((p) => p.ref === branch);
    if (!pull || force || this.emptyParents.get(sha) !== pull.sha) {
      return Response.json({ message: "Update is not a fast forward" }, { status: 422 });
    }
    pull.sha = sha;
    return Response.json({ object: { sha } });
  }

  private async updateBranch(number: number, request: Request): Promise<Response> {
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull) return Response.json({ message: "Not Found" }, { status: 404 });
    const body = await request.json<{ expected_head_sha?: string }>();
    this.branchUpdates.push({ pr: number, expectedHeadSha: body.expected_head_sha });
    if (body.expected_head_sha !== pull.sha || !pull.behindBy || pull.mergedSha === undefined) {
      return Response.json({ message: "Validation Failed" }, { status: 422 });
    }
    pull.sha = pull.mergedSha;
    pull.behindBy = 0;
    return Response.json({ message: "Updating pull request branch." }, { status: 202 });
  }

  private pullJson(p: FakePull) {
    return {
      number: p.number,
      node_id: `PR_${p.number}`,
      state: p.state,
      draft: p.draft,
      merged_at: p.mergedAt,
      mergeable: p.mergeable === undefined ? true : p.mergeable,
      mergeable_state: p.mergeableState ?? "clean",
      user: { login: p.author ?? "n-factory-orchestrator[bot]" },
      labels: this.labelsOf(p.number).map((name) => ({ name })),
      body: p.body ?? null,
      assignees: (p.assignees ?? []).map((login) => ({ login })),
      requested_reviewers: (p.requested ?? []).map((login) => ({ login })),
      ...this.repos(p),
    };
  }

  private failAssign(): Response {
    this.failAssignees--;
    if (this.assigneesTimeOut)
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return new Response(null, { status: 503 });
  }

  /** 本物と同じに、足せない人（unassignable）は黙って外して 201 を返す */
  private async assign(number: number, request: Request): Promise<Response> {
    if (this.failAssignees > 0) return this.failAssign();
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull && !this.labels.has(number))
      return Response.json({ message: "Not Found" }, { status: 404 });
    const body = await request.json<{ assignees: string[] }>();
    const now = (pull ? pull.assignees : this.assigneesOf(number)) ?? [];
    const adding = body.assignees.filter(
      (l) => !this.unassignable.has(l.toLowerCase()) && !now.includes(l),
    );
    const next = [...now, ...adding];
    if (pull) pull.assignees = next;
    else this.issueAssignees.set(number, next);
    return Response.json({ assignees: next.map((login) => ({ login })) }, { status: 201 });
  }

  private changeAssignees(number: number, request: Request): Promise<Response> {
    return request.method === "DELETE"
      ? this.unassign(number, request)
      : this.assign(number, request);
  }

  assigneesOf(issue: number): string[] {
    const fallback = this.defaultAssignee === null ? [] : [this.defaultAssignee];
    return this.issueAssignees.get(issue) ?? fallback;
  }

  private assigneesJson(issue: number) {
    return this.assigneesOf(issue).map((login) => ({ login }));
  }

  private async unassign(issue: number, request: Request): Promise<Response> {
    if (this.failUnassign > 0) {
      this.failUnassign--;
      return new Response(null, { status: 503 });
    }
    const body = await request.json<{ assignees: string[] }>();
    const now = this.assigneesOf(issue);
    this.issueAssignees.set(
      issue,
      now.filter((l) => !body.assignees.includes(l)),
    );
    return Response.json(this.issueJson(issue));
  }

  /** 本物と同じに、PR の作者その人には頼ませない（422） */
  private async requestReviewers(number: number, request: Request): Promise<Response> {
    const pull = this.pulls.find((p) => p.number === number);
    if (!pull) return Response.json({ message: "Not Found" }, { status: 404 });
    const body = await request.json<{ reviewers: string[] }>();
    const author = (pull.author ?? "n-factory-orchestrator[bot]").toLowerCase();
    if (body.reviewers.some((l) => l.toLowerCase() === author)) {
      return Response.json(
        { message: "Review cannot be requested from pull request author." },
        {
          status: 422,
        },
      );
    }
    const now = pull.requested ?? [];
    pull.requested = [...now, ...body.reviewers.filter((l) => !now.includes(l))];
    return Response.json(this.pullJson(pull), { status: 201 });
  }

  private repos(p: FakePull) {
    return {
      head: {
        ref: p.ref,
        sha: p.sha,
        repo: { full_name: p.fork ? "stranger/repo" : FAKE_REPOSITORY },
      },
      base: { ref: p.base ?? "main", repo: { full_name: FAKE_REPOSITORY } },
    };
  }

  private issueJson(issue: number) {
    return {
      id: FAKE_ID_BASE + issue,
      number: issue,
      state: this.closed.has(issue) ? "closed" : "open",
      labels: this.labelsOf(issue).map((name) => ({ name })),
      ...this.authorJson(issue),
      assignees: this.assigneesJson(issue),
      ...(this.bodies.has(issue) ? { body: this.bodies.get(issue) } : {}),
      ...this.updatedJson(issue),
      ...this.closedJson(issue),
      ...(this.parents.has(issue)
        ? {
            parent_issue_url: `https://api.github.com/repos/${FAKE_REPOSITORY}/issues/${this.parents.get(issue)}`,
          }
        : {}),
      ...(this.blockedBy.has(issue)
        ? { issue_dependencies_summary: { blocked_by: this.blockedBy.get(issue) } }
        : {}),
    };
  }

  private patchState(issue: number, body: { state?: string; state_reason?: string }): void {
    if (body.state === "open") this.closed.delete(issue);
    if (body.state !== "closed") return;
    this.closed.add(issue);
    this.closeInfo.set(issue, { reason: body.state_reason ?? "completed", at: Date.now() });
  }

  private authorJson(issue: number) {
    const author = this.authors.get(issue);
    return {
      user: { login: author?.login ?? "owner-person", type: author?.type ?? "User" },
      author_association: author?.association ?? "OWNER",
    };
  }

  private updatedJson(issue: number) {
    const at = (time: number | undefined) =>
      time === undefined ? undefined : new Date(time).toISOString();
    return {
      created_at: at(this.createdAt.get(issue)),
      updated_at: at(this.updatedAt.get(issue)),
    };
  }

  private closedJson(issue: number) {
    const info = this.closeInfo.get(issue);
    if (!this.closed.has(issue) || info === undefined) return {};
    return { state_reason: info.reason, closed_at: new Date(info.at).toISOString() };
  }

  private belowIssue(issue: number, kind: string | undefined, query: URLSearchParams): Response {
    if (kind === "parent") return this.parentJson(issue);
    if (kind === "timeline") return this.timelineJson(issue);
    if (kind === "dependencies/blocking") return pageOf(this.dependentsOf(issue), query);
    if (kind === "sub_issues" || kind === "dependencies/blocked_by") {
      const found =
        kind === "sub_issues"
          ? [...this.parents].filter(([, p]) => p === issue).map(([c]) => c)
          : (this.dependencies.get(issue) ?? []);
      return Response.json(found.map((n) => this.issueJson(n)));
    }
    return this.commentsJson(issue, query);
  }

  private dependentsOf(issue: number) {
    const own = [...this.dependencies].filter(([, on]) => on.includes(issue)).map(([n]) => n);
    const row = (n: number, repository: string) => ({
      ...this.issueJson(n),
      repository_url: `https://api.github.com/repos/${repository}`,
    });
    return [
      ...own.map((n) => row(n, FAKE_REPOSITORY)),
      ...(this.foreignDependents.get(issue) ?? []).map((n) => row(n, "owner/other")),
    ];
  }

  private commentsJson(issue: number, query: URLSearchParams): Response {
    const since = query.get("since");
    const size = Number(query.get("per_page") ?? Infinity);
    const start = size === Infinity ? 0 : (Number(query.get("page") ?? 1) - 1) * size;
    const from = since === null ? -Infinity : Date.parse(since);
    const at = this.commentedAt.get(issue) ?? [];
    const found = (this.comments.get(issue) ?? []).flatMap((body, i) =>
      (at[i] ?? 0) < from
        ? []
        : [
            {
              id: i + 1,
              body,
              created_at: new Date(at[i] ?? 0).toISOString(),
              user: { login: this.commentAuthors.get(`${issue}:${i}`) ?? FAKE_BOT },
            },
          ],
    );
    return Response.json(found.slice(start, start + size));
  }

  /** `timelines` に置いた出来事・コメント（どれも bot のもの）・本文に番号のある PR からの参照 */
  private timelineJson(issue: number): Response {
    const mention = new RegExp(`#${issue}\\b`, "u");
    const at = this.commentedAt.get(issue) ?? [];
    const comments = (this.comments.get(issue) ?? []).map((body, i) => ({
      event: "commented",
      id: i + 1,
      body,
      created_at: new Date(at[i] ?? 0).toISOString(),
      actor: { login: FAKE_BOT },
    }));
    const references = this.pulls
      .filter((p) => mention.test(p.body ?? ""))
      .map((p) => ({
        event: "cross-referenced",
        source: {
          issue: {
            number: p.number,
            state: p.state,
            closed_at: p.mergedAt,
            pull_request: { merged_at: p.mergedAt },
            body: p.body,
            repository: { full_name: FAKE_REPOSITORY },
          },
        },
      }));
    return Response.json([...(this.timelines.get(issue) ?? []), ...comments, ...references]);
  }

  private parentJson(child: number): Response {
    const parent = this.parents.get(child);
    if (parent === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    const children = [...this.parents].filter(([, p]) => p === parent).map(([c]) => c);
    return Response.json({
      ...this.issueJson(parent),
      sub_issues_summary: {
        total: children.length,
        completed: children.filter((c) => this.closed.has(c)).length,
      },
    });
  }

  private permissionJson(login: string): Response {
    if (this.permissionTimeouts.has(login))
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const failure = this.permissionFailures.get(login);
    if (failure !== undefined) return Response.json({ message: "failed" }, { status: failure });
    const role = this.permissions.get(login) ?? "read";
    const legacy = role === "maintain" ? "write" : role === "triage" ? "read" : role;
    return Response.json({ permission: legacy, role_name: role, user: null });
  }

  private read(pathname: string, query: URLSearchParams, url?: URL): Response {
    const path = pathname.replace(/^\/repos\/[^/]+\/[^/]+/u, "");
    return (
      this.issueRead(pathname, path, query, url) ??
      this.issuePartRead(path, query, url) ??
      this.pullRead(path) ??
      this.pullPartRead(path) ??
      this.repositoryRead(path, query, url) ??
      this.appRead(pathname, path, query, url) ??
      this.commitRead(path, query, url) ??
      Response.json({ message: "Not Found" }, { status: 404 })
    );
  }

  /** Issue の一覧と 1 件・番号で引く 1 つのコメント */
  private issueRead(
    pathname: string,
    path: string,
    query: URLSearchParams,
    url?: URL,
  ): Response | null {
    if (path === "/issues") return this.issueListJson(query, url);
    const comment = /^\/issues\/comments\/(\d+)$/u.exec(path);
    if (comment) return this.issueCommentJson(Number(comment[1]), pathname);
    const one = /^\/issues\/(\d+)$/u.exec(path);
    if (!one) return null;
    const issue = Number(one[1]);
    const broken = this.unreadable.get(issue);
    if (broken !== undefined)
      return "status" in broken
        ? Response.json({ message: "failed" }, { status: broken.status })
        : Response.json(this.issueJson(broken.movedTo));
    return this.labels.has(issue)
      ? Response.json(this.issueJson(issue))
      : Response.json({ message: "Not Found" }, { status: 404 });
  }

  private issueListJson(query: URLSearchParams, url?: URL): Response {
    const all = query.get("state") === "all";
    const closed = query.get("state") === "closed";
    const wanted = (query.get("labels") ?? "").split(",").filter((l) => l !== "");
    const found = [...this.labels.keys()]
      .filter((issue) => all || this.closed.has(issue) === closed)
      .filter((issue) => wanted.every((l) => this.labels.get(issue)?.has(l)))
      .toSorted((a, b) => b - a);
    const pulls = this.listsPulls ? this.pulls.filter((p) => all || p.state === "open") : [];
    const listed = [
      ...pulls.map((p) => ({ ...this.pullJson(p), pull_request: {} })),
      ...found.map((n) => this.issueJson(n)),
    ];
    return pageOf(listed, query, url);
  }

  private issueCommentJson(id: number, pathname: string): Response {
    const found = this.issueComments.get(id);
    if (!found) return Response.json({ message: "Not Found" }, { status: 404 });
    const repository = found.repository ?? pathname.split("/").slice(2, 4).join("/");
    return Response.json({
      id,
      body: found.body,
      issue_url: `https://api.github.com/repos/${repository}/issues/${found.issue}`,
      ...found.written,
    });
  }

  /** 1 つの Issue の下の口（ラベル・出来事と、belowIssue の分） */
  private issuePartRead(path: string, query: URLSearchParams, url?: URL): Response | null {
    const labels = /^\/issues\/(\d+)\/labels$/u.exec(path);
    if (labels) return Response.json(this.labelsOf(Number(labels[1])).map((name) => ({ name })));
    const events = /^\/issues\/(\d+)\/events$/u.exec(path);
    if (events) return pageOf(this.events.get(Number(events[1])) ?? [], query, url);
    const below =
      /^\/issues\/(\d+)\/(parent|comments|timeline|sub_issues|dependencies\/(?:blocked_by|blocking))$/u.exec(
        path,
      );
    return below ? this.belowIssue(Number(below[1]), below[2], query) : null;
  }

  /** PR の一覧と 1 件 */
  private pullRead(path: string): Response | null {
    if (path === "/pulls") return this.pullListJson();
    const one = /^\/pulls\/(\d+)$/u.exec(path);
    if (!one) return null;
    const found = this.pulls.find((p) => p.number === Number(one[1]));
    return found
      ? Response.json(this.pullJson(found))
      : Response.json({ message: "Not Found" }, { status: 404 });
  }

  /** 本物と同じに、一覧には mergeable・mergeable_state を入れない */
  private pullListJson(): Response {
    return Response.json(
      this.pulls.map((p) => ({
        number: p.number,
        state: p.state,
        draft: p.draft,
        merged_at: p.mergedAt,
        body: p.body ?? null,
        labels: this.labelsOf(p.number).map((name) => ({ name })),
        ...this.repos(p),
      })),
    );
  }

  /** 書き手の権限と、リポジトリの Webhook・その配達 */
  private repositoryRead(path: string, query: URLSearchParams, url?: URL): Response | null {
    if (path === "/activity") return this.activityJson(query.get("ref"));
    const permission = /^\/collaborators\/([^/]+)\/permission$/u.exec(path);
    if (permission) return this.permissionJson(decodeURIComponent(permission[1]).toLowerCase());
    if (path === "/hooks") return failedOr(this.hooksStatus, () => Response.json(this.hooks));
    const hook = /^\/hooks\/(\d+)\/deliveries$/u.exec(path);
    if (!hook) return null;
    return failedOr(this.deliveriesStatus, () =>
      deliveryPage(this.deliveries.get(Number(hook[1])) ?? [], query, url),
    );
  }

  private activityJson(ref: string | null): Response {
    if (this.failActivity > 0) {
      this.failActivity--;
      return new Response(null, { status: 503 });
    }
    const logins = this.pushers.get(ref?.replace("refs/heads/", "") ?? "") ?? [];
    return Response.json(logins.map((login) => ({ activity_type: "push", actor: { login } })));
  }

  /** App の Webhook と、App のトークンを作るための口・リポジトリそのもの */
  private appRead(
    pathname: string,
    path: string,
    query: URLSearchParams,
    url?: URL,
  ): Response | null {
    if (path === "") return Response.json({ id: this.repositoryId, full_name: FAKE_REPOSITORY });
    if (path === "/installation" && this.installationStatus !== null)
      return Response.json({ message: "failed" }, { status: this.installationStatus });
    if (path === "/installation")
      return Response.json({ id: FAKE_INSTALLATION_ID, permissions: { repository_hooks: "read" } });
    if (pathname === "/app" && this.appSlug !== null)
      return Response.json({ slug: this.appSlug, owner: { login: "acme" } });
    if (pathname === "/app/hook/config") {
      if (this.appHookUrl === null) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ content_type: "json", insecure_ssl: "0", url: this.appHookUrl });
    }
    if (pathname !== "/app/hook/deliveries") return null;
    if (this.appDeliveriesStatus !== null)
      return Response.json({ message: "failed" }, { status: this.appDeliveriesStatus });
    return deliveryPage(this.appDeliveries, query, url);
  }

  /** PR のレビューと変更ファイル */
  private pullPartRead(path: string): Response | null {
    const reviews = /^\/pulls\/(\d+)\/reviews$/u.exec(path);
    if (reviews) return Response.json(this.reviews.get(Number(reviews[1])) ?? []);
    const files = /^\/pulls\/(\d+)\/files$/u.exec(path);
    if (!files) return null;
    const status = this.filesStatus.get(Number(files[1])) ?? null;
    return failedOr(status, () => Response.json(this.files.get(Number(files[1])) ?? []));
  }

  /** 頭の commit のチェックと、土台と比べた答え */
  private commitRead(path: string, query: URLSearchParams, url?: URL): Response | null {
    const compare = /^\/compare\/[^/]+\.\.\.([0-9a-f]+)$/u.exec(path);
    if (compare) {
      const found = this.pulls.find((p) => p.sha === compare[1]);
      return Response.json({ status: "diverged", behind_by: found?.behindBy ?? 0, ahead_by: 1 });
    }
    const read = /^\/commits\/([^/]+)\/(check-runs|statuses)$/u.exec(path);
    if (!read) return null;
    if (read[2] === "statuses") return this.statusesRead(read[1], query, url);
    const all = this.checks.get(read[1]) ?? [];
    return pageOf(all, query, url, (rows) => ({ check_runs: rows }));
  }

  private statusesRead(sha: string, query: URLSearchParams, url?: URL): Response {
    if (this.statusesAnswer === null) return pageOf(this.statuses.get(sha) ?? [], query, url);
    const { status, message, headers = {} } = this.statusesAnswer;
    return Response.json({ message }, { status, headers });
  }
}

const ACCESS_TOKENS_PATH = `/app/installations/${FAKE_INSTALLATION_ID}/access_tokens`;

function installationToken(text: string, missing: ReadonlySet<string>): Response {
  const { permissions = {} } = (text === "" ? {} : JSON.parse(text)) as {
    permissions?: Record<string, string>;
  };
  const writes = Object.keys(permissions).filter((name) => permissions[name] === "write");
  if (writes.some((name) => missing.has(name)))
    return Response.json({ message: "Unprocessable Entity" }, { status: 422 });
  const token = [FAKE_INSTALLATION_TOKEN, ...writes].join("+");
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  return Response.json({ token, expires_at: expires }, { status: 201 });
}

/** App のトークンで、その権限の書き込みを頼んでいない */
function lacksWrite(request: Request, permission: string): boolean {
  const token = request.headers.get("authorization")?.split(" ").at(-1) ?? "";
  const [name, ...writes] = token.split("+");
  return name === FAKE_INSTALLATION_TOKEN && !writes.includes(permission);
}

/** 答えを返さず、呼んだ側が signal で取り消したら、その理由で落とす */
function untilAborted(signal: AbortSignal): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** status が置いてあれば、その失敗。無ければ answer の答え */
function failedOr(status: number | null, answer: () => Response): Response {
  return status === null ? answer() : Response.json({ message: "failed" }, { status });
}

/** 一覧の 1 ページ。次のページがあれば、本物と同じに `Link` に `rel="next"`・`rel="last"` を付ける */
function pageOf(
  all: unknown[],
  query: URLSearchParams,
  url?: URL,
  body: (rows: unknown[]) => unknown = (rows) => rows,
): Response {
  const perPage = Number(query.get("per_page") ?? 30);
  const page = Number(query.get("page") ?? 1);
  const pages = Math.max(1, Math.ceil(all.length / perPage));
  const headers = new Headers();
  if (url && page < pages) {
    const at = (n: number) => {
      const next = new URL(url);
      next.searchParams.set("page", String(n));
      return next.toString();
    };
    headers.set("link", `<${at(page + 1)}>; rel="next", <${at(pages)}>; rel="last"`);
  }
  return Response.json(body(all.slice((page - 1) * perPage, page * perPage)), { headers });
}

/** 配達の一覧の 1 ページ。次のページがあれば、本物と同じに `Link` の `rel="next"` に cursor を付ける */
function deliveryPage(all: FakeDelivery[], query: URLSearchParams, url?: URL): Response {
  const perPage = Number(query.get("per_page") ?? 30);
  const from = Number(query.get("cursor") ?? 0);
  const headers = new Headers();
  if (url && from + perPage < all.length) {
    const next = new URL(url);
    next.searchParams.set("cursor", String(from + perPage));
    headers.set("link", `<${next.toString()}>; rel="next"`);
  }
  return Response.json(all.slice(from, from + perPage), { headers });
}
