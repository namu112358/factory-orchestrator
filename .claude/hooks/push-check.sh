#!/bin/sh
# push-check.mjs を動かし、0（通す）と 2（断る）のほかの終わり方（読み込みの失敗・強制終了・node が無いなど）なら、push を断る。
# Claude Code は、2 のほかの終わり方では push を止めないため（https://code.claude.com/docs/en/hooks-reference）。
# node で書かないのは、守りたい失敗と同じ原因で、これも落ちないようにするため。
input=$(cat)
printf '%s' "$input" | node "$(dirname "$0")/push-check.mjs"
code=$?
case $code in
0 | 2) exit "$code" ;;
*) ;; # 下で決める
esac

# コマンドの文字列に、送る語があるかだけを見る（JSON の文字列なので、中の " は \" になっている）。紛らわしいものは断る。
# grep が動かないときも断る
printf '%s' "$input" | LC_ALL=C grep -Eq '"command": *"([^"\\]|\\.)*(git([^"\\]|\\.)*push|gh([^"\\]|\\.)*stack([^"\\]|\\.)*(push|submit|sync))'
if [ $? -eq 1 ]; then exit 0; fi
echo "push の前の検査（.claude/hooks/push-check.mjs）が、終わらずに落ちた（終了コード $code）。確かめていない commit は送らない。上に出た原因を直してから、もう一度送る（フックを回り込まない）。" >&2
exit 2
