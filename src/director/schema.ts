import { SQL_USAGE_TABLE, type SqlExec } from "../d1/sql-meter.ts";

const FIRST_TABLES = `
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fires (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_until INTEGER,
        failures INTEGER NOT NULL,
        session_id TEXT,
        session_url TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job)
      );
      CREATE TABLE IF NOT EXISTS claims (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        outcome TEXT,
        done_at INTEGER,
        PRIMARY KEY (issue, run)
      );
      CREATE TABLE IF NOT EXISTS labels (
        issue INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        written_seq INTEGER NOT NULL DEFAULT 0,
        written_at INTEGER,
        lease_seq INTEGER,
        lease_until INTEGER
      );
      -- PR ごとの台帳（Issue #79）。issue: ブランチから引いた Issue（引けなければ NULL）・head_sha: 頭の commit・
      -- open: 開いているか（1・0）・at: 書き直しに使った出来事の updated_at（古い出来事では書き直さない）
      CREATE TABLE IF NOT EXISTS pulls (
        pr INTEGER PRIMARY KEY,
        issue INTEGER,
        head_sha TEXT,
        open INTEGER NOT NULL,
        at INTEGER
      );
      -- 指揮が見た PR の版（D1 の pr_revisions の seq・run・最初に見た時刻を、ここで 1 度だけ決める）
      CREATE TABLE IF NOT EXISTS pull_revisions (
        pr INTEGER NOT NULL,
        sha TEXT NOT NULL,
        seq INTEGER NOT NULL,
        issue INTEGER,
        run INTEGER,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (pr, sha)
      );
      -- 人待ちの入り（Issue #71）。人待ちにいる Issue ごとに 1 行。入るたびに作り直す。
      -- id: 入りごとの ID（DM の知らせの ID。配り直しでも同じ）・reason: 知らせる理由（core/slack.ts。NULL は知らせない）・
      -- since: 入った時刻（指揮の時計）・pr: 入った時の Issue の PR（無ければ NULL）・
      -- queued: DM の知らせをキューに渡したか（1: 渡した・送らないと決めた。0: まだ。渡せなければ次の書き込みで渡し直す）
      -- remind_at・reminded は後から足した列（下の addColumn。Issue #197）
      CREATE TABLE IF NOT EXISTS human_entries (
        issue INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        reason TEXT,
        since INTEGER NOT NULL,
        pr INTEGER,
        queued INTEGER NOT NULL
      );
    `;

// 変更を求めるレビューの書き手について、GitHub に聞いた書き込みの権限。login は小文字。
// writer: 書き込みの権限があるか（1・0）・asked_at: 聞いた時刻（指揮の時計）。PERMISSION_CACHE_MS の間は聞き直さない。
// 聞けなかった（上限・誤り）ことは覚えない（次のレビューで聞き直す）
const LATE_TABLES = `
      CREATE TABLE IF NOT EXISTS reviewer_permissions (
        login TEXT PRIMARY KEY,
        writer INTEGER NOT NULL,
        asked_at INTEGER NOT NULL
      );
      -- 回の持ち主の材料（Issue #125。core/person.ts）。Issue ごとに 1 行。
      -- marked_by・marked_at: 着手の札（implement:auto・refine）を最後に付けた人と、その出来事が GitHub で起きた時刻・
      -- assignee: 担当者の 1 人め・author: Issue を作った人・seen_at: assignee・author を書いた出来事の時刻・
      -- run_owner: 今の回を起動したときの持ち主（作業中の数を、人ごとに数えるのに使う）
      CREATE TABLE IF NOT EXISTS issue_owners (
        issue INTEGER PRIMARY KEY,
        marked_by TEXT,
        marked_at INTEGER,
        assignee TEXT,
        author TEXT,
        seen_at INTEGER,
        run_owner TEXT
      );
      -- 起動の口ごとの上限（Issue #125）。口（core/ports.ts の口の名前）が 429 を返したら、limited_until まで、その口の起動を
      -- 待たせる（ほかの口の起動は止めない）
      CREATE TABLE IF NOT EXISTS fire_ports (
        port TEXT PRIMARY KEY,
        limited_until INTEGER NOT NULL
      );
      -- 起動の依頼ごと・口ごとの失敗（Issue #128）。failures: その口で続いた 5xx・通信の失敗の数・spent: その口をこの依頼で
      -- 使い切った（やり直しても無駄な答え・続く 5xx。1 なら次の口に移る）。依頼が終わったら（起動した・あきらめた・
      -- その回をもう待っていない）消す
      CREATE TABLE IF NOT EXISTS fire_port_tries (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        port TEXT NOT NULL,
        failures INTEGER NOT NULL,
        spent INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job, port)
      );
      -- 起動の口を呼んだ時刻（Issue #238）。口ごとに、数える時間の幅（FIRE_LIMIT_WINDOW_MINUTES）の中で呼んだ回数を数え、
      -- 残りが少なければリファインメントと実装を待たせる（core/fire-budget.ts）。幅の外へ出た行は、呼ぶたびに消す
      CREATE TABLE IF NOT EXISTS fire_calls (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        port TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      -- 指揮が D1 に書けているか（Issue #249。1 行だけ）。状態（書ける ⇔ 書けない）が変わったときだけ書く。
      -- failing: 1 なら書けない・since: その状態になった時刻・error: 書けなくなったときの誤り
      CREATE TABLE IF NOT EXISTS d1_status (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        failing INTEGER NOT NULL,
        since INTEGER NOT NULL,
        error TEXT
      );
      -- 書く量を絞っている印（Issue #321。1 行だけ）。day: 絞りに入った UTC の日付・since: 入った時刻。日が替われば消す
      CREATE TABLE IF NOT EXISTS throttle (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        day TEXT NOT NULL,
        since INTEGER NOT NULL
      );
      -- 追いつき待ちの印（Issue #327。1 行だけ）。書けない状態（D1 に書けない・書く量の絞り）から戻ったときに立て、印がある
      -- 最初のアラームで開いている Issue を全部見直しに積んで消す。cause: d1・throttle・since: 書けなくなった時刻・at: 戻った時刻
      CREATE TABLE IF NOT EXISTS catch_up (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      -- 最後の追いつきの結果（Issue #327。1 行だけ。GET /state の catchUp.last）。dropped: since 以降に失敗した Webhook の配達の
      -- 数（読めなければ NULL）・complete: since まで読み切ったら 1・unreadable: 配達の一覧を読めなかった理由
      CREATE TABLE IF NOT EXISTS catch_up_last (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        recovered_at INTEGER NOT NULL,
        ran_at INTEGER NOT NULL,
        swept INTEGER NOT NULL,
        sweep_status TEXT NOT NULL,
        sweep_detail TEXT,
        dropped INTEGER,
        complete INTEGER NOT NULL,
        unreadable TEXT
      );
      -- 溜め置きに積まずに捨てた細かい記録の数（Issue #321。UTC の日ごと）。over_limit: 上限に達していた・throttled: 絞っていた
      CREATE TABLE IF NOT EXISTS outbox_drops (
        day TEXT PRIMARY KEY,
        over_limit INTEGER NOT NULL DEFAULT 0,
        throttled INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      -- 送り待ちの先頭で、一時的でない誤りで D1_DEAD_AFTER 回続けて落ちた記録（Issue #249。後ろを止めないよう、ここへ移す）
      CREATE TABLE IF NOT EXISTS outbox_dead (
        seq INTEGER PRIMARY KEY,
        record TEXT NOT NULL,
        error TEXT,
        moved_at INTEGER NOT NULL
      );
      -- 時間帯（時刻の時間帯）ごとに D1 に書いた行（文）の数と記録の数（Issue #284。書き戻しのペース。今より前の時間帯は消す）
      CREATE TABLE IF NOT EXISTS d1_writes (
        hour INTEGER PRIMARY KEY,
        rows INTEGER NOT NULL,
        records INTEGER NOT NULL DEFAULT 0
      );
      -- 回を起動した口（Issue #308）。起動できた回ごとに 1 行。owner・account: 口の持ち主（小文字のログイン名。既定の口は ''）と
      -- アカウントの名前（account を書いていない口は NULL）・fired_at: 起動した時刻・result: claimed（取る知らせが来た）・
      -- unclaimed（取る知らせが来ないまま期限切れ）・NULL（まだ分からない）。RUN_PORTS_KEEP_MS より古い行は、足すたびに消す
      CREATE TABLE IF NOT EXISTS run_ports (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        port TEXT NOT NULL,
        owner TEXT NOT NULL,
        account TEXT,
        fired_at INTEGER NOT NULL,
        result TEXT,
        PRIMARY KEY (issue, run)
      );
      CREATE INDEX IF NOT EXISTS run_ports_account ON run_ports (owner, account, fired_at);
      -- アカウントの休み（Issue #308。core/account-rest.ts）。使用量の上限で休んだとみなしたアカウントごとに 1 行。
      -- 口ごとの起動の上限（429）の fire_ports とは、理由も解け方も違うので混ぜない。owner: 口の持ち主（既定の口は ''）・
      -- until: 休みの終わりの時刻（過ぎたら試す。試した回で取る知らせが来たら行を消す）・since: 休みにした時刻
      CREATE TABLE IF NOT EXISTS account_rests (
        owner TEXT NOT NULL,
        account TEXT NOT NULL,
        until INTEGER NOT NULL,
        since INTEGER NOT NULL,
        PRIMARY KEY (owner, account)
      );
      -- Axiom へ流した数（Issue #320。1 行だけ。docs/runbooks/axiom.md）。受け口がキューに入れた件・受け手が送れた件・受け手が諦めた件・
      -- 1 件の記録だけで上限を超えて入れなかった記録・キューに入れられなかった件。D1 に書かず、ここに持つ（D1 の書き込みを増やさない）
      CREATE TABLE IF NOT EXISTS axiom_counts (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enqueued INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        gave_up INTEGER NOT NULL DEFAULT 0,
        too_large INTEGER NOT NULL DEFAULT 0,
        enqueue_failed INTEGER NOT NULL DEFAULT 0
      );
      -- 持ち主の口のアカウントがどれも休みになった「ひと続き」と、その知らせ（Issue #326。core/account-rest.ts の allAccountsResting）。
      -- 持ち主ごとに 1 行。owner: account_rests と同じ（既定の口は ''）・since: 全部休みに入った時刻・id: 知らせの ID
      -- （restNoticeId）・queued: 知らせをキューに渡したら 1（影では送らない記録を積んで 1）。どれかの休みが解けたら行を消す
      CREATE TABLE IF NOT EXISTS rest_notices (
        owner TEXT PRIMARY KEY,
        since INTEGER NOT NULL,
        id TEXT NOT NULL,
        until INTEGER NOT NULL,
        queued INTEGER NOT NULL
      );
    `;

export function initDirectorSchema(sql: SqlExec): void {
  // 前の決まりだけが使っていた表（issues・issue_clock・echo_expected・issue_labels・approval_entries・
  // director_meta）は、作らず、読み書きもしない（今ある表は残る。落とすマイグレーションは別にする）
  sql.exec(SQL_USAGE_TABLE);
  sql.exec(FIRST_TABLES);
  addColumns(sql);
  sql.exec(LATE_TABLES);
}

// 前からある指揮の表に、列を足す（行は壊さない）。
// fires.started_at: 最初に起動を試みた時刻（無い行は、次に起動を始めるときに埋める。それまでは updated_at で数える）
// claims.session_id: 回を取ったセッションが名乗った ID（生存の知らせを、Issue と回に結ぶ）
function addColumns(sql: SqlExec): void {
  addColumn(sql, "fires", "started_at", "INTEGER");
  // fires.rate_limited: 上限（429）で起動を待たせている印（1: 待たせている。0・NULL: 起動中の借り・待っていない）。
  // lease_until は起動中の借りにも使うので、この印で見分ける。wait_port: 待たせた口の名前（1 つに決まらなければ NULL）
  addColumn(sql, "fires", "rate_limited", "INTEGER");
  addColumn(sql, "fires", "wait_port", "TEXT");
  addColumn(sql, "claims", "session_id", "TEXT");
  // human_entries.remind_at: 人待ちの再通知を送る時刻（入った時刻 + HUMAN_REMIND_MS。NULL は送らない。前からある行は NULL）
  // human_entries.reminded: 再通知をキューに渡したか（1: 渡した・送らないと決めた。0: まだ。前からある行は 0）
  addColumn(sql, "human_entries", "remind_at", "INTEGER");
  addColumn(sql, "human_entries", "reminded", "INTEGER NOT NULL DEFAULT 0");
  // claims.comment_id: `/done` が渡した、問いを書いたコメントの番号（文は持たない。無ければ NULL）。
  // human_entries.comment_id: 答え待ちの入りに、入ったときのいちばん新しい回の claims.comment_id を写したもの（DM に問いの文を出す）
  addColumn(sql, "claims", "comment_id", "INTEGER");
  addColumn(sql, "human_entries", "comment_id", "INTEGER");
  // labels.gave_up_seq・gave_up_at: 受け手が書くのをあきらめた、いちばん新しい写しの番号と時刻（無い行は NULL）
  addColumn(sql, "labels", "gave_up_seq", "INTEGER");
  addColumn(sql, "labels", "gave_up_at", "INTEGER");
  // outbox.dispatched: 「すること」を送ったか（1: 送った・0: 送らない記録・NULL: まだ決めていない。前からある行は NULL）。
  // 送るのを D1 に書くのより先に、送り待ちの量に依らず済ませる（flush）
  addColumn(sql, "outbox", "dispatched", "INTEGER");
  // outbox.failures: 送り待ちの先頭で、一時的でない誤りで D1 に書けなかった回数
  addColumn(sql, "outbox", "failures", "INTEGER");
  // まだ決めていない記録を、送り待ちの量に依らず引く（D1 に書けない間は送り待ちが溜まる）
  sql.exec("CREATE INDEX IF NOT EXISTS outbox_dispatched ON outbox (dispatched, seq)");
  // pulls.head_ref: 直しの回の /claim に、今ある PR のブランチを返す（無い行は NULL）
  addColumn(sql, "pulls", "head_ref", "TEXT");
}

function addColumn(sql: SqlExec, table: string, column: string, type: string): void {
  const columns = sql.exec(`SELECT * FROM ${table} LIMIT 0`).columnNames;
  if (!columns.includes(column)) {
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
