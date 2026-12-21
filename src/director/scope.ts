import { namesRepository, OWN_DIRECTOR } from "../repository/core/registry.ts";
import { scopeOfDirector } from "../repository/scope.ts";

const SCOPE_NAME_KEY = "scope.name";

/** 台帳の行を読み直す間（動かし方を書き換えてから、指揮に効くまでの長さ） */
const RESCOPE_MS = 30_000;

/**
 * 指揮のリポジトリ用の環境変数。台帳のリポジトリの指揮は、Worker の環境変数に台帳の行（動かし方・設定）を重ねたもので動く。
 * リポジトリの名前の形（owner/name）でない名前（OWN_DIRECTOR）は、Worker の環境変数のまま（D1 を読まない）
 */
export class DirectorScope {
  private scoped: Env | null = null;
  private scopedAt = 0;

  private readonly ctx: DurableObjectState;
  /** テストの台が差し替えるので、控えずに毎回読む */
  private readonly base: () => Env;

  constructor(ctx: DurableObjectState, base: () => Env) {
    this.ctx = ctx;
    this.base = base;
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

  /**
   * 台帳は人が書き換えるので、合図とアラームのたびに読み直す（RESCOPE_MS より近ければ読まない）。
   * 行を読めない・行が無いときは、止め札として動く（外へ出さない）
   */
  async refresh(now: number): Promise<void> {
    const name = this.name();
    if (!namesRepository(name)) return;
    if (this.scopedAt !== 0 && now - this.scopedAt < RESCOPE_MS) return;
    const base = this.base();
    const scoped = await scopeOfDirector(base, name);
    if (scoped === null)
      console.error("台帳にリポジトリの行が無いので、止め札として動きます", name);
    this.scoped =
      scoped ?? ({ ...base, GITHUB_REPOSITORY: name, DIRECTOR_MODE: "paused" } as unknown as Env);
    this.scopedAt = now;
  }
}
