-- 判定用の Routine の登録と、判定の頼みの記録（docs/design/routines.md の「判定用の Routine」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体と管理画面の Worker を配る。

-- 起動の URL とトークン。アカウントごとで、slot の順に試す（画面で扱うのは、今は 1 つめ＝0 だけ）。fire_ports に種類を足さないのは、前の版の Worker が、知らない種類の行を
-- フォールバックの口として読み、Issue の仕事をこの Routine に送るため
CREATE TABLE IF NOT EXISTS ask_routines (
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  slot INTEGER NOT NULL DEFAULT 0 CHECK (slot >= 0),
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  token_tail TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (account, slot)
);

CREATE TABLE IF NOT EXISTS routine_asks (
  id TEXT PRIMARY KEY NOT NULL,
  repository TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- src/dispatch/core/routine-ask.ts の AskKind
  subject TEXT NOT NULL,              -- 何の判定か（危なさの判定なら <PR の番号>@<commit>）。1 つの判定に 1 行
  state TEXT NOT NULL,                -- calling・fired・failed（起動できなかった）・claimed（材料を渡した）・answered
  token_hash TEXT NOT NULL,           -- 札の SHA-256（16 進）
  fires INTEGER NOT NULL DEFAULT 1,   -- 起動した回数（Claude API のキーが無いときだけ、起動し直す）
  fired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,        -- 過ぎたら札は効かない（Claude API に回すか、起動し直す）
  http_status INTEGER,                -- /fire の答え。届かなければ NULL
  context TEXT NOT NULL CHECK (json_valid(context)),  -- 答えを受けるのに要るもの（kind ごと）
  reads INTEGER NOT NULL DEFAULT 0,
  read_chars INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER,
  answered_at INTEGER,
  UNIQUE (repository, kind, subject)
);
CREATE INDEX IF NOT EXISTS routine_asks_fired ON routine_asks (fired_at);
