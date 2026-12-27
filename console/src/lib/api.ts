import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

const MODES = ["shadow", "live", "paused"] as const;
export type Mode = (typeof MODES)[number];
const mode = v.picklist(MODES);

const meSchema = v.object({
  login: v.string(),
  accounts: v.array(v.string()),
  /** まだ入っていない、そのアカウントの GitHub App でログインすれば入れるアカウント */
  others: v.array(v.string()),
});

const lastSchema = v.object({
  result: v.nullable(v.string()),
  http_status: v.nullable(v.number()),
  called_at: v.number(),
  job: v.string(),
});

const portSchema = v.object({
  login: v.string(),
  repository: v.string(),
  kind: v.string(),
  slot: v.number(),
  label: v.string(),
  token_tail: v.string(),
  updated_at: v.number(),
  current: v.boolean(),
  last: v.nullable(lastSchema),
});
export type Port = v.InferOutput<typeof portSchema>;

/** 人が直すまで起動できない起動先。起動の上限と一時の失敗は、本体の Worker がやり直すので入れない */
export const needsCare = ({ current, last }: Port): boolean => !current || last?.result === "fatal";

const portsSchema = v.object({
  login: v.string(),
  ready: v.boolean(),
  registered: v.boolean(),
  repositories: v.array(v.string()),
  without: v.array(v.string()),
  ports: v.array(portSchema),
});
export type Ports = v.InferOutput<typeof portsSchema>;

const toolSchema = v.object({
  name: v.string(),
  /** unused は、使わない設定 */
  state: v.picklist(["running", "missing", "unused"]),
  /** チェックが最後に届いた時刻 */
  at: v.nullable(v.number()),
  note: v.nullable(v.string()),
});
export type Tool = v.InferOutput<typeof toolSchema>;

const repositorySchema = v.object({
  repository: v.string(),
  mode,
  /** 全員が登録した、今の鍵で開ける起動先の数（自分のほかの人の分は、管理する人にしか中身が見えない） */
  ports: v.number(),
  tools: v.array(toolSchema),
  warnings: v.array(v.string()),
});
export type Repository = v.InferOutput<typeof repositorySchema>;

const modesSchema = v.object({
  admin: v.boolean(),
  repositories: v.array(repositorySchema),
  changes: v.array(
    v.object({
      repository: v.string(),
      from_mode: v.string(),
      to_mode: v.string(),
      changed_by: v.string(),
      changed_at: v.number(),
    }),
  ),
});
export type Modes = v.InferOutput<typeof modesSchema>;

const appsSchema = v.object({
  admin: v.boolean(),
  apps: v.array(
    v.object({
      account: v.string(),
      slug: v.string(),
      updated_at: v.number(),
      updated_by: v.string(),
    }),
  ),
});

const labelRunSchema = v.object({
  repository: v.string(),
  issue: v.number(),
  result: v.string(),
  /** 選んだもの */
  labels: v.string(),
  /** そのうち、GitHub に付けたもの */
  added: v.string(),
  model: v.nullable(v.string()),
  input_tokens: v.number(),
  output_tokens: v.number(),
  http_status: v.nullable(v.number()),
  updated_at: v.number(),
});
export type LabelRun = v.InferOutput<typeof labelRunSchema>;

const claudeSchema = v.object({
  admin: v.boolean(),
  /** 本体の Worker が、キーに封をする公開鍵を置いたか */
  ready: v.boolean(),
  key: v.nullable(
    v.object({
      key_tail: v.string(),
      updated_at: v.number(),
      updated_by: v.string(),
      current: v.boolean(),
    }),
  ),
  runs: v.array(labelRunSchema),
});
export type Claude = v.InferOutput<typeof claudeSchema>;

const labelWriteSchema = v.object({
  repository: v.string(),
  mode,
  /** 台帳に設定が無ければ null（本体の Worker の環境の値で決まる） */
  write: v.nullable(v.boolean()),
  changed_by: v.nullable(v.string()),
  changed_at: v.nullable(v.number()),
});
export type LabelWrite = v.InferOutput<typeof labelWriteSchema>;

const labelWritesSchema = v.object({
  admin: v.boolean(),
  repositories: v.array(labelWriteSchema),
});
export type LabelWrites = v.InferOutput<typeof labelWritesSchema>;

const SLOTS = ["implement", "refine-scope", "refine-priority"] as const;
/** 同時に進める数を、分けて数える仕事 */
export type Slot = (typeof SLOTS)[number];
const limit = v.nullable(v.number());

const limitsSchema = v.object({
  admin: v.boolean(),
  /** すべての仕事と人を合わせた上限（無ければ null） */
  total: limit,
  repositories: v.array(
    v.object({
      repository: v.string(),
      /** 1 人あたり。null は、まだ決めておらず、本体の Worker の値も伝わっていない */
      limits: v.object({ implement: limit, "refine-scope": limit, "refine-priority": limit }),
      changed_by: v.nullable(v.string()),
      changed_at: v.nullable(v.number()),
    }),
  ),
});
export type Limits = v.InferOutput<typeof limitsSchema>;
export type RepositoryLimits = Limits["repositories"][number];

const standingSchema = v.object({
  issue: v.number(),
  title: v.string(),
  since: v.nullable(v.number()),
  place: v.picklist(["person", "waiting", "running", "manual"]),
  state: v.string(),
  /** 先頭が、いちばん先に片付けるもの */
  reasons: v.array(v.string()),
  /** 自動で進むなら null */
  todo: v.nullable(v.string()),
  people: v.array(v.string()),
  /** 今、どの仕事の数に入っているか（動いていなければ null） */
  slot: v.nullable(v.picklist(SLOTS)),
  /** 担当者（いなければ作った人）。people は、次に動く人 */
  owner: v.nullable(v.string()),
  /** 必須の検査を、次に自動で動かし直す時刻（動かし直していなければ null） */
  retry_at: v.nullable(v.number()),
});
export type Standing = v.InferOutput<typeof standingSchema>;

const statusSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      mode,
      /** 本体の Worker がまだ控えを置いていなければ null */
      read_at: v.nullable(v.number()),
      last_fired_at: v.nullable(v.number()),
      issues: v.array(standingSchema),
    }),
  ),
});
export type RepositoryStatus = v.InferOutput<typeof statusSchema>["repositories"][number];

const resultSchema = v.object({
  pr: v.number(),
  issue: v.nullable(v.number()),
  merged_at: v.number(),
  /** auto は、自動の回が commit を積んだ PR */
  driver: v.picklist(["auto", "other"]),
  job: v.nullable(v.string()),
  risk: v.nullable(v.string()),
  effort: v.nullable(v.string()),
  /** 記録が無ければ null（0 ドルではない） */
  cost_usd: v.nullable(v.number()),
  /** 1 以上なら、cost_usd は実際より安い */
  missing_runs: v.number(),
  fix_runs: v.number(),
  reverted: v.boolean(),
  caused_fix: v.boolean(),
  settled: v.boolean(),
});
export type PullResult = v.InferOutput<typeof resultSchema>;

const summarySchema = v.object({
  merged: v.number(),
  /** 費用の記録がある PR の数。average_usd の分母 */
  costed: v.number(),
  partial: v.number(),
  average_usd: v.nullable(v.number()),
  /** 人と進めた PR では数えられないので null */
  fix_runs: v.nullable(v.number()),
  reverted: v.number(),
  caused_fix: v.number(),
  /** マージから 14 日たっていない PR の数 */
  unsettled: v.number(),
});
export type ResultSummary = v.InferOutput<typeof summarySchema>;

const resultsSchema = v.object({
  days: v.number(),
  repositories: v.array(
    v.object({
      repository: v.string(),
      summary: v.object({ auto: summarySchema, other: summarySchema }),
      pulls: v.array(resultSchema),
    }),
  ),
});
export type RepositoryResults = v.InferOutput<typeof resultsSchema>["repositories"][number];

const verdictSchema = v.picklist(["few", "open", "same", "up", "down"]);
const rateSchema = v.object({ hit: v.number(), total: v.number() });
const middleSchema = v.object({ value: v.nullable(v.number()), total: v.number() });
const comparisonSchema = v.variant("measure", [
  v.object({
    measure: v.picklist(["stopped", "troubled"]),
    before: rateSchema,
    after: rateSchema,
    verdict: verdictSchema,
  }),
  v.object({
    measure: v.picklist(["minutes", "cost"]),
    before: middleSchema,
    after: middleSchema,
    verdict: verdictSchema,
  }),
]);
export type Comparison = v.InferOutput<typeof comparisonSchema>;

const deployDaySchema = v.object({
  from: v.number(),
  to: v.number(),
  deploys: v.array(v.object({ at: v.number(), sha: v.nullable(v.string()) })),
  guides_changed: v.boolean(),
  returned: v.boolean(),
  before_sha: v.nullable(v.string()),
  others: v.number(),
  comparisons: v.array(comparisonSchema),
});
export type DeployDay = v.InferOutput<typeof deployDaySchema>;

const deploysSchema = v.object({
  from: v.number(),
  until: v.number(),
  now: v.number(),
  window_days: v.number(),
  days: v.array(deployDaySchema),
  runs: v.array(
    v.object({
      at: v.number(),
      stopped: v.boolean(),
      minutes: v.nullable(v.number()),
      cost: v.nullable(v.number()),
    }),
  ),
  pulls: v.array(v.object({ at: v.number(), troubled: v.boolean(), settled: v.boolean() })),
});
export type Deploys = v.InferOutput<typeof deploysSchema>;

const manifestSchema = v.object({ action: v.string(), manifest: v.string() });
const errorSchema = v.object({ error: v.string(), warnings: v.optional(v.array(v.string())) });

/** API が断った答え。warnings があれば、読んだうえでの要求（confirmed）で通る */
export class ApiError extends Error {
  readonly status: number;
  readonly warnings: readonly string[];
  constructor(status: number, message: string, warnings: readonly string[] = []) {
    super(message);
    this.status = status;
    this.warnings = warnings;
  }
}

/** サーバーに届かなかった */
class Unreachable extends ApiError {
  constructor(message: string) {
    super(0, message);
  }
}

/** Cloudflare Access のログインの期限が切れ、サーバーの手前で止められた */
export class AccessExpired extends Unreachable {
  constructor() {
    super("ログインの期限が切れました。ページを開き直すと、ログインし直せます");
  }
}

export const isUnreachable = (error: Error | null): boolean => error instanceof Unreachable;

type Send = { method: "PUT" | "DELETE"; body: unknown };

async function request(path: string, send?: Send): Promise<unknown> {
  // Access の期限が切れると、別のドメインへの転送が返る。追うと通信の失敗と区別できなくなる。この API は転送を返さない
  const init: RequestInit =
    send === undefined
      ? { redirect: "manual" }
      : {
          redirect: "manual",
          method: send.method,
          headers: { "content-type": "application/json", "x-factory-console": "1" },
          body: JSON.stringify(send.body),
        };
  const response = await fetch(path, init).catch(() => {
    throw new Unreachable("通信できませんでした");
  });
  if (response.type === "opaqueredirect") throw new AccessExpired();
  const answer: unknown = await response.json().catch(() => null);
  if (response.ok) return answer;
  const refused = v.safeParse(errorSchema, answer);
  if (!refused.success) throw new ApiError(response.status, "読めない答えが返りました");
  throw new ApiError(response.status, refused.output.error, refused.output.warnings);
}

const accountPath = (account: string, name: string): string =>
  `/api/accounts/${encodeURIComponent(account)}/${name}`;

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => v.parse(meSchema, await request("/api/me")),
});

export const portsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "ports"],
    queryFn: async () => v.parse(portsSchema, await request(accountPath(account, "ports"))),
  });

export const modesQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "modes"],
    queryFn: async () => v.parse(modesSchema, await request(accountPath(account, "repositories"))),
  });

export const statusQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "status"],
    queryFn: async () => v.parse(statusSchema, await request(accountPath(account, "status"))),
  });

export const resultsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "results"],
    queryFn: async () => v.parse(resultsSchema, await request(accountPath(account, "results"))),
    // 数え直しは、たまった費用の記録を全部読む。画面に戻るたびには流さない（D1 の読み取りの上限）
    staleTime: 5 * 60_000,
  });

export const deploysQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "deploys"],
    queryFn: async () => v.parse(deploysSchema, await request(accountPath(account, "deploys"))),
    // 「PR の結果」と同じ記録を読む
    staleTime: 5 * 60_000,
  });

export const claudeQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "claude"],
    queryFn: async () => v.parse(claudeSchema, await request(accountPath(account, "claude"))),
  });

export const labelWritesQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "labels"],
    queryFn: async () => v.parse(labelWritesSchema, await request(accountPath(account, "labels"))),
  });

export const limitsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "limits"],
    queryFn: async () => v.parse(limitsSchema, await request(accountPath(account, "limits"))),
  });

export const appsQuery = queryOptions({
  queryKey: ["apps"],
  queryFn: async () => v.parse(appsSchema, await request("/api/apps")),
});

export type NewPort = {
  repository: string;
  kind: string;
  slot: number;
  label: string;
  url: string;
  token: string;
};

export const savePort = (account: string, body: NewPort): Promise<unknown> =>
  request(accountPath(account, "ports"), { method: "PUT", body });

export const removePort = (account: string, port: Port): Promise<unknown> => {
  const { login, repository, kind, slot } = port;
  return request(accountPath(account, "ports"), {
    method: "DELETE",
    body: { login, repository, kind, slot },
  });
};

type ModeRequest = { repository: string; mode: Mode; confirmed: boolean };

export const saveMode = (account: string, body: ModeRequest): Promise<unknown> =>
  request(accountPath(account, "repositories"), { method: "PUT", body });

export const saveClaudeKey = (account: string, key: string): Promise<unknown> =>
  request(accountPath(account, "claude"), { method: "PUT", body: { key } });

export const removeClaudeKey = (account: string): Promise<unknown> =>
  request(accountPath(account, "claude"), { method: "DELETE", body: {} });

export const saveLabelWrite = (
  account: string,
  body: { repository: string; write: boolean },
): Promise<unknown> => request(accountPath(account, "labels"), { method: "PUT", body });

/** shown: 選んだときに画面に出ていた、今の数 */
export type LimitRequest = {
  repository: string;
  kind: Slot;
  limit: number;
  shown: number | null;
};

export const saveLimit = (account: string, body: LimitRequest): Promise<unknown> =>
  request(accountPath(account, "limits"), { method: "PUT", body });

export type AppRequest = { account: string; personal: boolean; confirmed: boolean };

export const prepareApp = async (body: AppRequest) =>
  v.parse(manifestSchema, await request("/api/apps", { method: "PUT", body }));
