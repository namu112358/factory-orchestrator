-- 見本の作り直し; 注釈の中の ; では区切らない
/* 注釈の中の ; も区切らない; */
CREATE TABLE logs_next (
  repo TEXT NOT NULL,
  id TEXT NOT NULL,
  at INTEGER,
  kind TEXT CHECK (kind IN ('a;b', 'c')),
  PRIMARY KEY (repo, id)
);

INSERT INTO logs_next (repo, id, at, kind)
SELECT '', id, at, 'a;b'
FROM logs
WHERE at > 0;

DROP TABLE logs;
ALTER TABLE logs_next RENAME TO logs;

CREATE INDEX logs_at ON logs (repo, at);

UPDATE items SET note = 'x;y' WHERE id > 0;

ALTER TABLE items ADD COLUMN extra TEXT;

INSERT INTO items (name) VALUES ('p'), ('q;r');
