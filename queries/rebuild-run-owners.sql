-- runs.owner を記録から作り直す（Issue #125）
--
-- 何が分かるか:
--   回の持ち主（だれの Routine に頼んだか）。オーケストレーターが書いた runs.owner と同じ値になる。
--
-- 前提（オーケストレーターの決め方は src/director/records.ts の runStatement）:
--   回の持ち主は、その回の起動の依頼（director_actions の fire）のうち、持ち主の分かったいちばん先のもの（書いた順）の owner。
--   分からなければ NULL。
UPDATE runs SET owner = (
  SELECT a.owner FROM director_actions AS a
  WHERE a.repository = runs.repository AND a.issue = runs.issue AND a.run = runs.run AND a.type = 'fire' AND a.owner IS NOT NULL
  ORDER BY a.rowid
  LIMIT 1
);
