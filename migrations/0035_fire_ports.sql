-- 起動の口（Routine の API の URL とトークン）を、環境の秘密の値でなく D1 に持つ（Issue #855。docs/design/routines.md の「登録した口」）。
-- D1 は同じ Cloudflare アカウントの Worker が共有し、D1 を読める API トークンでも読めるので、URL とトークンは暗号にして入れる。
-- 暗号にするのは公開鍵（fire_port_keys）で、だれでもできる。読めるのは、秘密鍵を持つ、そのアカウントの係の Worker だけ。
--
-- 配る順: どちらが先でもよい。表が無い間、Worker は登録した口が無いものとして、環境の値の口で動く。

-- 係の Worker が、自分の公開鍵を置く（1 つのアカウントに 1 行）。account は GitHub のアカウント（App の持ち主）を小文字にしたもの
CREATE TABLE IF NOT EXISTS fire_port_keys (
  account TEXT PRIMARY KEY NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  key_id TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 1 行が 1 つの口。login は回の持ち主（小文字）、repository はその口の Routine が付いているリポジトリ（owner/name。小文字。
-- GitHub は大文字と小文字を区別しないので、書き方の違う同じリポジトリの行を並ばせない）。
-- kind は仕事の種類（''＝分けない・refine・implement）、slot は試す順（0 から。口の名前の番号になる）。
-- label は、使用量の上限で休むアカウントをまとめる短い名前（口の値の account と同じ。無ければ ''）。
-- key_id は暗号にした公開鍵の ID。鍵を替えると前の行は読めなくなるので、登録し直す。
-- wrapped_key・iv・ciphertext は base64。token_tail は、画面で見分けるためのトークンの末尾 4 文字
CREATE TABLE IF NOT EXISTS fire_ports (
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  login TEXT NOT NULL CHECK (login = lower(trim(login)) AND login <> ''),
  repository TEXT NOT NULL CHECK (repository = lower(trim(repository)) AND repository LIKE '_%/_%'),
  kind TEXT NOT NULL DEFAULT '' CHECK (kind IN ('', 'refine', 'implement')),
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

CREATE INDEX IF NOT EXISTS fire_ports_key ON fire_ports (key_id);
