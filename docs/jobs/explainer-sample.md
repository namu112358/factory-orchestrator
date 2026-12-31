# 解説の見本（承認する人が先に読む解説を作るときに使う）

[approve.md](approve.md) の「頼み方」が渡す、解説（承認する人が先に読む HTML）の見本です。文・数・図の中身は、別の変更（土台との衝突だけの直しを、回数の上限に数えない）のもので、ほかの PR には写しません。使うのは、CSS・並べ方・見せ方だけです。

- 使わない部品の CSS は消し、絵は、その変更に合うものを描き直します（1 つの変更に合った絵なので、そのままでは合わない）。
- 「動かせる例」は、どれも選ばずに始まり、その間は全部の段と全部の説明文が並びます（`checked` を付けない）。押すと、その時点の説明文だけになります。段を増減したら、`repeat(6,1fr)` と、`#t0`〜`#t5` の決まりの数も合わせます。

```text
<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>（この PR の題）</title>
<style>
*{box-sizing:border-box;min-width:0}
body{margin:0;color-scheme:light;background:#fff;color:#0b0b10;font:16px/1.75 Inter,system-ui,"Hiragino Sans","Noto Sans JP",sans-serif}
.band{padding:clamp(32px,5vw,60px) max(5vw,18px)}.in{max-width:980px;margin:auto}
h1{font-size:clamp(26px,5vw,46px);line-height:1.25;margin:0 0 14px;font-weight:750;letter-spacing:-.01em}
h2{font-size:clamp(22px,3.2vw,30px);line-height:1.35;margin:0 0 8px;font-weight:700}p{margin:0 0 12px;max-width:42em;text-wrap:pretty}
h1 span,h2 span{display:inline-block}
.hero{background:#00a862;color:#06140d}.hero p{font-size:18px}
.clash{display:grid;grid-template-columns:1fr 1fr;position:relative;margin:34px auto 6px;max-width:760px}
.sheet{background:#fff;border-radius:6px;padding:16px 18px 20px;box-shadow:0 10px 0 #007a47;color:#0b0b10}
.sheet:nth-child(1){transform:rotate(-2.5deg)}.sheet:nth-child(2){transform:rotate(2.5deg);margin-top:26px}
.sheet b{display:block;font-size:14px;line-height:1.5;margin-bottom:10px}.sheet hr{border:0;height:8px;border-radius:4px;background:#e3e8e5;margin:9px 0;width:82%}.sheet hr:last-child{width:60%}
.sheet mark{display:block;background:#ffd9d6;color:#0b0b10;padding:6px 10px;margin:10px -8px;border-radius:4px;font-weight:700;font-size:clamp(14px,2.4vw,18px)}
.sheet:nth-child(2) mark{text-align:right}
.boom{position:absolute;left:50%;top:50%;width:84px;transform:translate(-50%,-46%)}
.cap{font-size:15px!important;margin:26px auto 0;max-width:760px}
.play input{position:absolute;opacity:0;pointer-events:none}
.tabs{display:grid;grid-template-columns:repeat(6,1fr);gap:4px;margin:20px 0 14px}
.tabs label{min-height:44px;display:grid;place-items:center;border-radius:8px;background:#eef1ef;font-weight:700;font-size:14px;cursor:pointer}
.caps{display:grid;background:#0b0b10;color:#fff;border-radius:10px;padding:16px 18px;margin-bottom:22px}.caps p{max-width:none;margin:0;font-size:17px;line-height:1.65}.play input:checked~.caps p{grid-area:1/1;visibility:hidden}
.lane{margin-bottom:26px}.lane h3{font-size:17px;margin:0 0 10px}
.lane ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(6,1fr);gap:4px;position:relative}
.lane ul:before{content:"";position:absolute;left:8%;right:8%;top:27px;height:4px;background:#e3e8e5}
.lane li{text-align:center;position:relative;transition:opacity .25s;line-height:1.35}
.lane li>i{display:grid;place-items:center;width:clamp(44px,8vw,58px);height:clamp(44px,8vw,58px);border-radius:50%;margin:0 auto 7px;box-shadow:0 0 0 5px #fff}
.lane svg{width:56%;fill:none;stroke:currentColor;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}
.fix i{background:#00a862;color:#fff}.wait i{background:#eafaf2;color:#007a47}.re i{background:#ffc44d}.stop i{background:#e5383b;color:#fff}
.lane b{display:block;font-size:15px}.lane small{font-size:13px;color:#4d5751;display:block}
.end{margin:12px 0 0;font-weight:700}
.mist{background:#eafaf2}
.sort{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:22px}
.sort>div{background:#fff;border-radius:12px;padding:20px}.sort h3{margin:0 0 4px;font-size:18px;line-height:1.5}.sort p{margin:0}
.big{font-size:clamp(30px,5vw,44px);font-weight:750;line-height:1.3;display:block;margin:10px 0 2px}.big em{font-style:normal;color:#008a50}
.dots{display:grid;grid-template-columns:repeat(12,1fr);gap:5px;margin:14px 0 6px}.dots i{aspect-ratio:1;border-radius:50%;background:#dfe5e1}.dots .on{background:#00a862}.B .on{background:#0b0b10}
.ab{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:22px}.ab>div{border:2px solid #cfd6d2;border-radius:12px;padding:20px}.ab .A{border-color:#00a862}
.ab h3{margin:0;font-size:20px;line-height:1.4}.ab small{font-size:14px;color:#4d5751}.ab ul{margin:12px 0 0;padding-left:1.2em}
.say{margin-top:22px;font-size:17px}
dl{display:grid;grid-template-columns:auto 1fr;gap:10px 22px;margin:18px 0 0}dt{font-weight:700;white-space:nowrap}dd{margin:0}
.foot{font-size:13px;color:#4d5751;margin-top:28px;overflow-wrap:anywhere}
@media(max-width:640px){.sort,.ab{grid-template-columns:1fr;gap:16px}.sheet{padding:12px 12px 16px}.boom{width:60px}.lane small{line-height:1.3}}
@media(prefers-reduced-motion:reduce){.lane li{transition:none}}
#t0:checked~.tabs label:nth-child(1){background:#0b0b10;color:#fff}.play #t0:checked~.caps .c0{visibility:visible}#t0:focus-visible~.tabs label:nth-child(1){outline:3px solid #00a862;outline-offset:2px}#t0:checked~.lane .s1{opacity:.13}#t0:checked~.lane .s2{opacity:.13}#t0:checked~.lane .s3{opacity:.13}#t0:checked~.lane .s4{opacity:.13}#t0:checked~.lane .s5{opacity:.13}#t1:checked~.tabs label:nth-child(2){background:#0b0b10;color:#fff}.play #t1:checked~.caps .c1{visibility:visible}#t1:focus-visible~.tabs label:nth-child(2){outline:3px solid #00a862;outline-offset:2px}#t1:checked~.lane .s2{opacity:.13}#t1:checked~.lane .s3{opacity:.13}#t1:checked~.lane .s4{opacity:.13}#t1:checked~.lane .s5{opacity:.13}#t2:checked~.tabs label:nth-child(3){background:#0b0b10;color:#fff}.play #t2:checked~.caps .c2{visibility:visible}#t2:focus-visible~.tabs label:nth-child(3){outline:3px solid #00a862;outline-offset:2px}#t2:checked~.lane .s3{opacity:.13}#t2:checked~.lane .s4{opacity:.13}#t2:checked~.lane .s5{opacity:.13}#t3:checked~.tabs label:nth-child(4){background:#0b0b10;color:#fff}.play #t3:checked~.caps .c3{visibility:visible}#t3:focus-visible~.tabs label:nth-child(4){outline:3px solid #00a862;outline-offset:2px}#t3:checked~.lane .s4{opacity:.13}#t3:checked~.lane .s5{opacity:.13}#t4:checked~.tabs label:nth-child(5){background:#0b0b10;color:#fff}.play #t4:checked~.caps .c4{visibility:visible}#t4:focus-visible~.tabs label:nth-child(5){outline:3px solid #00a862;outline-offset:2px}#t4:checked~.lane .s5{opacity:.13}#t5:checked~.tabs label:nth-child(6){background:#0b0b10;color:#fff}.play #t5:checked~.caps .c5{visibility:visible}#t5:focus-visible~.tabs label:nth-child(6){outline:3px solid #00a862;outline-offset:2px}
</style></head><body>
<!-- 見本。下の文・数・図の中身は、別の変更（衝突だけの直し）のもの。CSS と骨組みだけを使い、中身は全部書き替える -->
<header class="band hero"><div class="in">
<h1><span>衝突しただけの PR を、</span><span>止めずに AI が直し続けます</span></h1>
<p>中身に問題の無い PR が、あなたの承認を待つ間に止まってしまうのを無くします。</p>
<div class="clash"><div class="sheet"><b>本体（main）では、もう</b><hr><mark>上限は 5 回</mark><hr><hr></div>
<div class="sheet"><b>承認を待つ PR では、まだ</b><hr><mark>上限は 3 件</mark><hr><hr></div>
<svg class="boom" viewBox="0 0 100 100" aria-hidden="true"><path fill="#0b0b10" d="M50 0l10 27 25-14-9 27 24 10-24 10 9 27-25-14-10 27-10-27-25 14 9-27L0 50l24-10-9-27 25 14z"/><path d="M50 30v24M50 66v2" stroke="#fff" stroke-width="8" stroke-linecap="round"/></svg></div>
<p class="cap"><b>衝突とは:</b> 待っている間に、ほかの PR が本体の同じ所を先に書き換えることです（図の文は例）。PR が悪いわけではなく、待つほど起きやすくなります。</p>
</div></header>
<section class="band"><div class="in">
<h2>10 分おきに衝突したら、どうなるか</h2><p>時刻を押すと、その時までの動きだけが見えます。</p>
<div class="play"><input type="radio" name="t" id="t0"><input type="radio" name="t" id="t1"><input type="radio" name="t" id="t2"><input type="radio" name="t" id="t3"><input type="radio" name="t" id="t4"><input type="radio" name="t" id="t5"><div class="tabs"><label for="t0">0分</label><label for="t1">10分</label><label for="t2">20分</label><label for="t3">30分</label><label for="t4">40分</label><label for="t5">60分</label></div><div class="caps"><p class="c0"><b>0分:</b> 本体が進み、PR が衝突しました。ここまでは同じで、AI がすぐ直します。</p><p class="c1"><b>10分:</b> また衝突しました。今までは、すぐ 2 回目を直します。これからは、前の直しから 1 時間たつまで待ちます。</p><p class="c2"><b>20分:</b> 3 度目の衝突です。今までは、ここで 3 回の上限を使い切ります。</p><p class="c3"><b>30分:</b> 4 度目です。今までは、最後の 1 回の「見直し」まで、衝突を解くためだけに使ってしまいます。</p><p class="c4"><b>40分:</b> 5 度目です。今までは、ここで止まります。中身に問題は無いのに、あなたが見に行くまで動きません。</p><p class="c5"><b>60分:</b> これからは、1 時間たった所で、たまった衝突をまとめて 1 回で直し、承認待ちに戻ります。</p></div>
<div class="lane"><h3>今まで</h3><ul><li class="fix s0"><i><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i><b>直す</b><small>1回目</small></li><li class="fix s1"><i><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i><b>直す</b><small>2回目</small></li><li class="fix s2"><i><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i><b>直す</b><small>3回目</small></li><li class="re s3"><i><svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="5.5"/><path d="M15 15l5 5"/></svg></i><b>見直す</b><small>最後</small></li><li class="stop s4"><i><svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg></i><b>停止</b><small>人待ち</small></li><li class="stop s5"><i><svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg></i><b>停止</b><small>人待ち</small></li></ul></div>
<div class="lane"><h3>これから</h3><ul><li class="fix s0"><i><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i><b>直す</b><small>すぐ</small></li><li class="wait s1"><i><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg></i><b>待つ</b><small>&nbsp;</small></li><li class="wait s2"><i><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg></i><b>待つ</b><small>&nbsp;</small></li><li class="wait s3"><i><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg></i><b>待つ</b><small>&nbsp;</small></li><li class="wait s4"><i><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/></svg></i><b>待つ</b><small>&nbsp;</small></li><li class="fix s5"><i><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></i><b>直す</b><small>まとめて</small></li></ul></div></div>
</div></section>
<section class="band mist"><div class="in">
<h2>数え方を、原因で分けます</h2><p>上限が緩むのは、「衝突だけ」のときです。</p>
<div class="sort"><div><h3>衝突だけ</h3><span class="big"><em>1 時間に 1 回</em></span><p>合計の上限は無し。何回直しても、人待ちになりません。</p></div>
<div><h3>検査の失敗・直しの依頼がある</h3><span class="big">合計 3 回</span><p>今までと同じ。使い切ると、見直しを 1 回して人に渡します。衝突が重なっていても、こちらです。</p></div></div>
</div></section>
<section class="band"><div class="in">
<h2>決めてほしいこと: <span>合計の上限は、無しでよいか</span></h2>
<p>承認されないまま放っておいた PR が、ずっと衝突し続けた場合の 1 日です。丸 1 つが、AI の起動 1 回です。</p>
<div class="ab"><div class="A"><h3>A: 無しでよい</h3><small>Approve</small><div class="dots"><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i></div><p><b>1 日に最大 24 回</b></p><ul><li>衝突では止まらない</li><li>回数が増えても、知らせは来ない</li></ul></div>
<div class="B"><h3>B: 合計の上限も付ける</h3><small>Request changes</small><div class="dots"><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><p><b>作り直すまでは、今と同じ 4 回で停止</b></p><ul><li>AI が、1 日の回数などの上限を足して出し直す</li><li>その間は、衝突で止まる PR が残る</li></ul></div></div>
<p class="say"><b>AI のおすすめは A。</b>Issue で決めてもらった「1 日の上限は置かない」のとおりで、衝突は中身の問題ではないためです。気がかりは、放っておいた PR の費用に気付きにくいことです。</p>
</div></section>
<section class="band mist"><div class="in"><h2>確かめたことと、戻し方</h2>
<dl><dt>確かめた</dt><dd>偽の GitHub と時計で、衝突を 6 回続けても止まらないこと、59 分では動かず 61 分で 1 回だけ動くことを見た</dd>
<dt>まだ</dt><dd>本番での動き</dd><dt>戻し方</dt><dd>この PR を取り消して配る。使った費用は戻らず、すぐ人待ちになる PR が出ることがある</dd></dl>
<p class="foot">細かい記録は evidence にあります。commit （頭の commit の SHA）の内容です。</p></div></section>
</body></html>
```
