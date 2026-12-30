import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { restReadAfter } from "./rest-read.ts";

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
  /** 起動したセッションが仕事を取りに来たか。null は、まだ分からない */
  claimed: v.nullable(v.boolean()),
  /** Routine に貼った指示文が古いか。古いままでも起動はできる */
  outdated: v.boolean(),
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

/** 人が直すまで起動できない起動用 API。起動の上限と一時の失敗は、本体の Worker がやり直すので入れない */
export const needsCare = ({ current, last }: Port): boolean =>
  !current || last?.result === "fatal" || last?.claimed === false;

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

/** 見ている人が、そのリポジトリの設定を変えられるか */
export const admin = v.boolean();

const repositorySchema = v.object({
  repository: v.string(),
  admin,
  mode,
  /** 全員が登録した、今の鍵で開ける起動用 API の数（自分のほかの人の分は、管理する人にしか中身が見えない） */
  ports: v.number(),
  tools: v.array(toolSchema),
  warnings: v.array(v.string()),
});
export type Repository = v.InferOutput<typeof repositorySchema>;

const modesSchema = v.object({
  repositories: v.array(repositorySchema),
  /** GitHub App は入っているのに、本体の Worker が見ていないもの */
  unregistered: v.array(v.string()),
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
  /** GitHub App を入れる・見せるリポジトリを替える、GitHub の画面 */
  installs: v.array(v.object({ account: v.string(), url: v.string() })),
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
  /** routine か claude。選べていない記録と、列を足す前の記録（どれも Claude API）は null */
  source: v.nullable(v.string()),
  model: v.nullable(v.string()),
  /** 答えたキーの末尾 */
  key_tail: v.nullable(v.string()),
  input_tokens: v.number(),
  output_tokens: v.number(),
  http_status: v.nullable(v.number()),
  updated_at: v.number(),
});
export type LabelRun = v.InferOutput<typeof labelRunSchema>;

const opinionSchema = v.object({
  repository: v.string(),
  issue: v.number(),
  run: v.number(),
  result: v.string(),
  /** リファインメントの回の見立て */
  refined: v.string(),
  /** 2 つめの見立て。取れなければ空 */
  opinion: v.string(),
  adopted: v.string(),
  model: v.nullable(v.string()),
  key_tail: v.nullable(v.string()),
  http_status: v.nullable(v.number()),
  updated_at: v.number(),
});
export type LabelOpinion = v.InferOutput<typeof opinionSchema>;

const claudeKeySchema = v.object({
  id: v.number(),
  key_tail: v.string(),
  updated_at: v.number(),
  updated_by: v.string(),
  current: v.boolean(),
  used_at: v.nullable(v.number()),
  /** 使えなかった理由。次に使えたら null に戻る */
  failure: v.nullable(v.string()),
  failed_status: v.nullable(v.number()),
  failed_at: v.nullable(v.number()),
  /** この時刻まで、ほかのキーを先に使う */
  rest_until: v.nullable(v.number()),
});
export type ClaudeKey = v.InferOutput<typeof claudeKeySchema>;

const claudeSchema = v.object({
  admin: v.boolean(),
  /** 本体の Worker が、キーに封をする公開鍵を置いたか */
  ready: v.boolean(),
  /** 使う順 */
  keys: v.array(claudeKeySchema),
  runs: v.array(labelRunSchema),
  opinions: v.array(opinionSchema),
});
export type Claude = v.InferOutput<typeof claudeSchema>;

const labelWriteSchema = v.object({
  repository: v.string(),
  admin,
  mode,
  /** 台帳に設定が無ければ null（本体の Worker の環境の値で決まる） */
  write: v.nullable(v.boolean()),
  /** 台帳に設定が無ければ null（同じ） */
  model: v.nullable(v.string()),
  pullfrog: v.object({
    /** false は「入っていない」でなく、分からない */
    found: v.boolean(),
    /** 直近の Issue に、最後にラベルを付けた時刻 */
    labeled_at: v.nullable(v.number()),
  }),
  changed_by: v.nullable(v.string()),
  changed_at: v.nullable(v.number()),
});
export type LabelWrite = v.InferOutput<typeof labelWriteSchema>;

const labelWritesSchema = v.object({
  repositories: v.array(labelWriteSchema),
});
export type LabelWrites = v.InferOutput<typeof labelWritesSchema>;

const mergeMode = v.picklist(["hitl", "hotl"]);
export type MergeMode = v.InferOutput<typeof mergeMode>;

const mergeModesSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** まだ選んでいなければ null（慎重型として動く） */
      merge_mode: v.nullable(mergeMode),
      changed_by: v.nullable(v.string()),
      changed_at: v.nullable(v.number()),
    }),
  ),
});
export type MergeModes = v.InferOutput<typeof mergeModesSchema>;
export type RepositoryMergeMode = MergeModes["repositories"][number];

const trunkSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** 今の入・切。queue は、マージの列に Trunk を使うか（使わなければ、ほかの 2 つは要らない） */
      features: v.object({
        queue: v.boolean(),
        "merge-protection": v.boolean(),
        "auto-merge": v.boolean(),
      }),
      /** Mergify でも Trunk でもない列の、チェックの名前 */
      other_queue: v.nullable(v.string()),
      changed_by: v.nullable(v.string()),
      changed_at: v.nullable(v.number()),
    }),
  ),
});
export type Trunk = v.InferOutput<typeof trunkSchema>;
export type RepositoryTrunk = Trunk["repositories"][number];
export type TrunkFeature = keyof RepositoryTrunk["features"];

const SLOTS = ["implement", "refine-scope", "refine-priority"] as const;
/** 同時に進める数を、分けて数える仕事 */
export type Slot = (typeof SLOTS)[number];
const limit = v.nullable(v.number());

const limitPerSlot = v.object({
  implement: limit,
  "refine-scope": limit,
  "refine-priority": limit,
});

const limitsSchema = v.object({
  /** すべての仕事と人を合わせた上限（無ければ null） */
  total: limit,
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** 1 人あたり。null は、まだ決めておらず、本体の Worker の値も伝わっていない */
      limits: limitPerSlot,
      changed_by: v.nullable(v.string()),
      changed_at: v.nullable(v.number()),
    }),
  ),
});
export type Limits = v.InferOutput<typeof limitsSchema>;
export type RepositoryLimits = Limits["repositories"][number];

const ownLimitsSchema = v.object({
  /** このアカウントに、自分の起動用 API を登録しているか */
  registered: v.boolean(),
  /** null は、選んでいない（リポジトリの数で動く） */
  repositories: v.array(v.object({ repository: v.string(), limits: limitPerSlot })),
});
export type OwnLimits = v.InferOutput<typeof ownLimitsSchema>;

const restSchema = v.object({ account: v.string(), until: v.number(), resting: v.boolean() });
/** 休みの Claude のアカウント。resting: 休みの最中か（false は、終わりを過ぎて試しているところ） */
export type AccountRest = v.InferOutput<typeof restSchema>;

const restsSchema = v.object({
  /** 答えたときの、サーバーの時刻 */
  now: v.number(),
  repositories: v.array(v.object({ repository: v.string(), rests: v.array(restSchema) })),
});

const instructionsVersionSchema = v.object({
  id: v.number(),
  instructions: v.string(),
  changed_by: v.string(),
  changed_at: v.number(),
});
export type InstructionsVersion = v.InferOutput<typeof instructionsVersionSchema>;

const labelInstructionsSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      /** 新しい順。先頭が、今使っているもの */
      versions: v.array(instructionsVersionSchema),
    }),
  ),
});

const labelTrialSchema = v.object({
  models: v.array(v.string()),
  answers: v.array(
    v.object({
      issue: v.number(),
      title: v.string(),
      current: v.string(),
      /** models の順。取れなければ null */
      chosen: v.array(v.nullable(v.string())),
    }),
  ),
});
export type LabelTrial = v.InferOutput<typeof labelTrialSchema>;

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
      /** 見直しが全部止まっているとき、動き出す見込みの時刻 */
      stopped_until: v.nullable(v.number()),
      issues: v.array(standingSchema),
    }),
  ),
});
export type RepositoryStatus = v.InferOutput<typeof statusSchema>["repositories"][number];

const manifestSchema = v.object({ action: v.string(), manifest: v.string() });
const errorSchema = v.object({
  error: v.string(),
  /** あれば、読んだうえでの要求（confirmed）で通る */
  warnings: v.optional(v.array(v.string()), []),
  /** ログインしていないとき（401）に、そのアカウントの GitHub App でログインできるもの */
  accounts: v.optional(v.array(v.string()), []),
});
type Refused = v.InferOutput<typeof errorSchema>;

/** API が断った答え */
export class ApiError extends Error {
  readonly status: number;
  readonly warnings: readonly string[];
  readonly accounts: readonly string[];
  constructor(status: number, { error, warnings, accounts }: Refused) {
    super(error);
    this.status = status;
    this.warnings = warnings;
    this.accounts = accounts;
  }
}

/** サーバーに届かなかった */
class Unreachable extends ApiError {
  constructor(message: string) {
    super(0, { error: message, warnings: [], accounts: [] });
  }
}

/** Cloudflare Access のログインの期限が切れ、サーバーの手前で止められた */
export class AccessExpired extends Unreachable {
  constructor() {
    super("ログインの期限が切れました。ページを開き直すと、ログインし直せます");
  }
}

export const isUnreachable = (error: Error | null): boolean => error instanceof Unreachable;

type Send = { method: "PUT" | "POST" | "PATCH" | "DELETE"; body: unknown };

export async function request(path: string, send?: Send): Promise<unknown> {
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
  throw new ApiError(
    response.status,
    refused.success
      ? refused.output
      : { error: "読めない答えが返りました", warnings: [], accounts: [] },
  );
}

/** GitHub のアカウント（個人か組織）の名前 */
export type Account = string;

export const accountPath = (account: Account, name: string): string =>
  `/api/accounts/${encodeURIComponent(account)}/${name}`;

/** 名指しが無ければ、既定の GitHub App でのログイン */
export const loginPath = (account?: string): string =>
  account === undefined ? "/auth/login" : `/auth/login?account=${encodeURIComponent(account)}`;

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async () => v.parse(meSchema, await request("/api/me")),
});

export const logOut = (): Promise<unknown> =>
  request("/api/session", { method: "DELETE", body: {} });

export const portsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "ports"],
    queryFn: async () => v.parse(portsSchema, await request(accountPath(account, "ports"))),
  });

/** 知らせが届かない・環境の値だけで動くリポジトリもあるので、待つのは初めの数回だけ */
const SETTLING_READS = 6;

export const modesQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "modes"],
    queryFn: async () => v.parse(modesSchema, await request(accountPath(account, "repositories"))),
    // GitHub で足して戻った直後は、インストールの知らせがまだ台帳に届いていないことがある
    refetchInterval: ({ state }) =>
      (state.data?.unregistered.length ?? 0) > 0 &&
      state.dataUpdateCount + state.errorUpdateCount < SETTLING_READS
        ? 3000
        : false,
  });

export const statusQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "status"],
    queryFn: async () => v.parse(statusSchema, await request(accountPath(account, "status"))),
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

export const ownLimitsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "own-limits"],
    queryFn: async () =>
      v.parse(ownLimitsSchema, await request(accountPath(account, "own-limits"))),
  });

/** 自分の分だけが返る。開いたままの画面でも、休みの終わりを過ぎたら読み直す */
export const restsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "rests"],
    queryFn: async () => v.parse(restsSchema, await request(accountPath(account, "rests"))),
    refetchInterval: ({ state }) => restReadAfter(state.data, state.status === "error"),
  });

export const limitsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "limits"],
    queryFn: async () => v.parse(limitsSchema, await request(accountPath(account, "limits"))),
  });

export const mergeModesQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "merge"],
    queryFn: async () => v.parse(mergeModesSchema, await request(accountPath(account, "merge"))),
  });

export const trunkQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "trunk"],
    queryFn: async () => v.parse(trunkSchema, await request(accountPath(account, "trunk"))),
  });

export const labelInstructionsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "instructions"],
    queryFn: async () =>
      v.parse(labelInstructionsSchema, await request(accountPath(account, "instructions"))),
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

export const renamePort = (account: string, port: Port, label: string): Promise<unknown> => {
  const { repository, kind, slot } = port;
  return request(accountPath(account, "ports"), {
    method: "PATCH",
    body: { repository, kind, slot, label },
  });
};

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

export const putClaudeKeyFirst = (account: string, id: number): Promise<unknown> =>
  request(accountPath(account, "claude"), { method: "PUT", body: { first: id } });

export const removeClaudeKey = (account: string, id: number): Promise<unknown> =>
  request(accountPath(account, "claude"), { method: "DELETE", body: { id } });

export const saveLabelWrite = (
  account: string,
  body: { repository: string; write: boolean },
): Promise<unknown> => request(accountPath(account, "labels"), { method: "PUT", body });

export const saveLabelModel = (
  account: string,
  body: { repository: string; model: string },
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

/** limit: null は、リポジトリの数に合わせる。shown: 選んだときに画面に出ていた、自分の数と既定 */
export type OwnLimitRequest = {
  repository: string;
  kind: Slot;
  limit: number | null;
  shown: { own: number | null; shared: number | null };
};

export const saveOwnLimit = (account: string, body: OwnLimitRequest): Promise<unknown> =>
  request(accountPath(account, "own-limits"), { method: "PUT", body });

/** shown: 選んだときに画面に出ていた、今の型 */
export type MergeModeRequest = {
  repository: string;
  merge_mode: MergeMode;
  shown: MergeMode | null;
};

export const resumeRest = (
  account: string,
  body: { repository: string; account: string },
): Promise<unknown> => request(accountPath(account, "rests"), { method: "POST", body });

export const saveMergeMode = (account: string, body: MergeModeRequest): Promise<unknown> =>
  request(accountPath(account, "merge"), { method: "PUT", body });

export type TrunkRequest = {
  repository: string;
  feature: TrunkFeature;
  on: boolean;
};

export const saveTrunk = (account: string, body: TrunkRequest): Promise<unknown> =>
  request(accountPath(account, "trunk"), { method: "PUT", body });

type InstructionsRequest = { repository: string; base: number; instructions: string };

export const saveLabelInstructions = (
  account: string,
  body: InstructionsRequest,
): Promise<unknown> => request(accountPath(account, "instructions"), { method: "PUT", body });

type TrialRequest = { repository: string; instructions: string; models: readonly string[] };

export const tryLabels = async (account: string, body: TrialRequest): Promise<LabelTrial> =>
  v.parse(
    labelTrialSchema,
    await request(accountPath(account, "trials"), { method: "POST", body }),
  );

export type AppRequest = { account: string; personal: boolean; confirmed: boolean };

export const prepareApp = async (body: AppRequest) =>
  v.parse(manifestSchema, await request("/api/apps", { method: "PUT", body }));
