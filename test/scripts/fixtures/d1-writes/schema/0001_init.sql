-- 前のマイグレーション（見本）。items は UNIQUE と索引で 2 つ、logs は主キーと索引で 2 つ、tmp は 0
CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  note TEXT CHECK (note <> 'UNIQUE;')
);
CREATE INDEX items_note ON items (note);

CREATE TABLE logs (
  repo TEXT NOT NULL,
  id TEXT NOT NULL,
  at INTEGER,
  PRIMARY KEY (repo, id)
);
CREATE INDEX logs_at ON logs (at);

CREATE TABLE tmp (id INTEGER, x TEXT, PRIMARY KEY (id));
CREATE INDEX tmp_x ON tmp (x);
DROP INDEX tmp_x;
