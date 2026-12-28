-- 起動の口（fire_ports）の kind に 'implement-small'（小さい Issue の実装）と 'fix'（直し）を足す（docs/design/routines.md の
-- 「リファインメントと実装で口を分ける」）。
--
-- SQLite は CHECK を ALTER で変えられないので、0029_rest_notice.sql と同じく _next の表を作って移し替える。暗号文は、行の置き場
-- （アカウント・人・リポジトリ・種類・順）に結び付いている。どれも変えずに写すので、登録済みの口はそのまま開ける。
--
-- 配る順: 先にこのマイグレーションを当て、その後で Worker と管理画面を配る（逆にすると、新しい種類の登録が CHECK で落ちる）。
--   前の版の Worker は新しい種類を書かないので、当てた後も書ける。
-- 当て直し: 落ちた後に流し直せるよう、作り直しの途中の表と索引は IF EXISTS・IF NOT EXISTS で書く。
DROP TABLE IF EXISTS fire_ports_next;
CREATE TABLE fire_ports_next (
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  login TEXT NOT NULL CHECK (login = lower(trim(login)) AND login <> ''),
  repository TEXT NOT NULL CHECK (repository = lower(trim(repository)) AND repository LIKE '_%/_%'),
  kind TEXT NOT NULL DEFAULT ''
    CHECK (kind IN ('', 'refine', 'implement', 'implement-small', 'fix')),
  slot INTEGER NOT NULL CHECK (slot >= 0),
  label TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  token_tail TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (account, login, repository, kind, slot)
);

INSERT INTO fire_ports_next
  (account, login, repository, kind, slot, label, key_id, wrapped_key, iv, ciphertext, token_tail,
   updated_at, updated_by)
SELECT account, login, repository, kind, slot, label, key_id, wrapped_key, iv, ciphertext, token_tail,
       updated_at, updated_by
FROM fire_ports;

DROP TABLE fire_ports;
ALTER TABLE fire_ports_next RENAME TO fire_ports;

CREATE INDEX IF NOT EXISTS fire_ports_key ON fire_ports (key_id);
