# poc-routines-metrics-20261215

Routine の中で、Claude Code のフックが呼ばれるかを確かめる試し用のリポジトリです。

- フックの設定は `.claude/settings.json`、呼ばれるスクリプトは `.claude/hooks/probe.mjs` にあります。
- フックが呼ばれるたびに、時刻とフックの名前が Issue #1 のコメントに 1 行ずつ付きます。道具を使った後のフック（PostToolUse）だけは、コンテナの中の `/tmp/probe.log` にだけ残します。
