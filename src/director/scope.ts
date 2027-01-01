import {
  carryOwnerLimits,
  carryOwnerPortOrders,
  carryStoredPorts,
  withStoredApp,
} from "../dispatch/ports.ts";
import { namesRepository, OWN_DIRECTOR } from "../repository/core/registry.ts";
import { lookupScope } from "../repository/scope.ts";
import { RunFloors } from "./run-floors.ts";

const SCOPE_NAME_KEY = "scope.name";
const APPROVAL_CHANGE_KEY = "approval.change";
const START_CHANGE_KEY = "start.change";

/** 台帳の行を読み直す間（動かし方を書き換えてから、オーケストレーターに効くまでの長さ） */
const RESCOPE_MS = 30_000;

/**
 * オーケストレーターのリポジトリ用の環境変数。Worker の環境変数に、台帳の行（動かし方・設定）を重ねたもので動く。
 * OWN_DIRECTOR は環境変数のリポジトリの行を、リポジトリの名前（owner/name）のオーケストレーターはその名前の行を読む。
 * ほかの名前のオーケストレーター（試験）は、Worker の環境変数のまま（D1 を読まない）
 */
export class DirectorScope {
  private scoped: Env | null = null;
  private scopedAt = 0;
  readonly floors: RunFloors;

  private readonly ctx: DurableObjectState;
  /** テストの台が差し替えるので、控えずに毎回読む */
  private readonly base: () => Env;

  constructor(ctx: DurableObjectState, base: () => Env) {
    this.ctx = ctx;
    this.base = base;
    this.floors = new RunFloors(ctx);
    // 作り直された後の最初の呼び出しの前に読む。時刻 0 で読むので、次の合図・アラームでもう 1 回読み直す
    void ctx.blockConcurrencyWhile(() => this.refresh(0));
  }

  get env(): Env {
    return this.scoped ?? this.base();
  }

  /** アラームで起きたときなど、ID に名前が付いていない呼び出しに備えて、分かったときに残す */
  private name(): string {
    const { id, storage } = this.ctx;
    const given = id.name;
    if (given === undefined) return storage.kv.get<string>(SCOPE_NAME_KEY) ?? OWN_DIRECTOR;
    if (namesRepository(given) && storage.kv.get<string>(SCOPE_NAME_KEY) !== given) {
      storage.kv.put(SCOPE_NAME_KEY, given);
    }
    return given;
  }

  /** at（変更の時刻）が、前に取った変更より新しいときだけ取る。鍵の無い受け口が、1 つの変更で何度も積まないため */
  private takeChange(key: string, at: number): boolean {
    const { kv } = this.ctx.storage;
    if ((kv.get<number>(key) ?? 0) >= at) return false;
    kv.put(key, at);
    return true;
  }

  takeApprovalChange = (at: number): boolean => this.takeChange(APPROVAL_CHANGE_KEY, at);
  takeStartChange = (at: number): boolean => this.takeChange(START_CHANGE_KEY, at);

  private repository(name: string): string | undefined {
    if (name === OWN_DIRECTOR) return this.base().GITHUB_REPOSITORY?.trim() || undefined;
    return namesRepository(name) ? name : undefined;
  }

  /**
   * 台帳は人が書き換えるので、合図とアラームのたびに読み直す（RESCOPE_MS より近ければ読まない）。
   * 台帳を読めない間は、前に読んだもののまま動く。リポジトリの名前のオーケストレーターは、行が無い・まだ 1 回も読めていないときは、
   * 止め札として動く（外へ出さない）
   */
  async refresh(now: number): Promise<void> {
    const name = this.name();
    const repository = this.repository(name);
    if (repository === undefined) return;
    await this.rescope(name, repository, now);
    await this.floors.load(this.base().DB, repository);
  }

  private async rescope(name: string, repository: string, now: number): Promise<void> {
    if (this.scopedAt !== 0 && now - this.scopedAt < RESCOPE_MS) return;
    const raw = this.base();
    // 管理画面から作った App で動く Worker は、App の鍵も D1 から重ねる
    const base = await withStoredApp(raw, now);
    const found = await lookupScope(base, repository);
    this.scopedAt = now;
    if (found.unavailable && (this.scoped !== null || name === OWN_DIRECTOR)) return;
    if (found.env === null)
      console.error("台帳にリポジトリの行が無いので、止め札として動きます", name);
    const paused = { ...base, GITHUB_REPOSITORY: repository, DIRECTOR_MODE: "paused" };
    // 口の帳面は、関門と起動のたびに待たずに読むので、D1 に登録した口は、ここで読んで重ねておく
    const ported = await carryStoredPorts(found.env ?? (paused as unknown as Env), this.scoped);
    const limited = await carryOwnerLimits(ported, this.scoped);
    const env = await carryOwnerPortOrders(limited, this.scoped);
    // 行の無い環境変数のリポジトリは、控えずに Worker の環境変数を毎回読む
    this.scoped = env === raw ? null : env;
  }
}
