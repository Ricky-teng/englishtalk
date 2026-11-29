/**
 * quiz.js — 不用出聲的多種複習題型
 *
 *   ✅ 看英選中   認得（最簡單）
 *   🔁 看中選英   想得起來是哪個字
 *   🧩 例句填空   在句子裡用對（含詞形）
 *   ⌨️ 拼字       完全靠自己拼出來（最難）
 *   🎧 聽寫       聽得懂、拼得出來（要戴耳機）
 *   🌿 詞性變化   同一個字的其他詞性：decide 的名詞是？（打字）、dye 當名詞是什麼意思？（選擇）；答錯算在原本那個字
 *   🔀 混合       優先考這個字還沒通過的能力（認得 → 想得起 → 拼得出），都過了再輪著考
 *   🎮 配對遊戲   暖身用，不影響複習排程
 *
 * 全部在本地判分，不呼叫 API。每一題都會寫進作答紀錄，給「個人分析」用。
 */

import * as V from "./vocab.js";
import * as TTS from "./tts.js";
import { vocab, lookups, settings, save } from "./store.js";
import { openShadow } from "./shadow.js";
import { complete } from "./llm.js";

export const QUIZ_MODES = {
  mixed:  { icon: "🔀", name: "混合", tip: "依序考還沒通過的能力：看英選中、看中選英、填空／拼字／聽寫。答錯的字在這輪最後再考一次。（推薦）" },
  mcEn:   { icon: "✅", name: "看英選中", tip: "看英文，從四個中文選出意思。適合新字。" },
  mcZh:   { icon: "🔁", name: "看中選英", tip: "看中文，從四個英文選出正確的字。" },
  cloze:  { icon: "🧩", name: "例句填空", tip: "在例句空格打出正確字形，例如 negotiated。沒有例句的字改考拼字。" },
  spell:  { icon: "⌨️", name: "拼字", tip: "看中文，拼出英文。按提示可多看一個字母。" },
  listen: { icon: "🎧", name: "聽寫", tip: "聽發音，拼出單字。需要開聲音。" },
  pos:    { icon: "🌿", name: "詞性變化", tip: "考同一個字的其他詞性，例如「decide 的名詞是？」答 decision。答錯算在原本的字上。沒有詞性資料的字改考拼字。" },
  match:  { icon: "🎮", name: "配對遊戲", tip: "把英文和中文配對，越快越好。暖身用，不影響複習排程。" },
};

const ROUND = 15;
let hooks = { stage: null, onDone: () => {}, toast: () => {} };
let S = null;

export function initQuiz(h) {
  hooks = { ...hooks, ...h };
  // 答對後會自動跳下一題；手指按住畫面不放 = 留在這題（看例句、聽發音）
  const st = hooks.stage;
  if (!st || st._holdBound) return;
  st._holdBound = true;
  st.addEventListener("pointerdown", (e) => {
    if (!S || !S.answered || !S.lastOk || S.hold || S.match) return;
    if (e.target.closest("button, a, input")) return;   // 點按鈕照常
    press.down = true;
    clearTimeout(press.t);
    press.t = setTimeout(() => {
      if (!S || !S.answered) return;
      S.hold = true;
      S.heldAt = Date.now();
      try { window.getSelection().removeAllRanges(); } catch (e) {}
      paint();
    }, HOLD_MS);
  });
  const up = () => {
    if (!press.down) return;
    press.down = false;
    clearTimeout(press.t);
    // 按住期間剛好到了自動跳題的時間，但沒按滿：放開就跳
    if (S && S.answered && !S.hold && press.due) advance();
    press.due = false;
  };
  st.addEventListener("pointerup", up);
  st.addEventListener("pointercancel", up);
  st.addEventListener("pointerleave", up);
  // 看結果的時候：長按不要跳出選字／選單，連點兩下也不要觸發任何東西
  st.addEventListener("contextmenu", (e) => { if (S && S.answered && !S.match) e.preventDefault(); });
  st.addEventListener("dblclick", (e) => { if (S && S.answered) { e.preventDefault(); e.stopPropagation(); } }, true);
  st.addEventListener("selectstart", (e) => { if (S && S.answered && S.lastOk && isChoice(S.item)) e.preventDefault(); });
}
/*
 * 手機打字題用內建鍵盤：系統鍵盤會跳出「建議字」，等於直接給答案。
 * 觸控螢幕（pointer: coarse）就把輸入框設成唯讀、不叫出系統鍵盤，改用畫面上的字母鍵；
 * 電腦用實體鍵盤照常打字（實體鍵盤沒有建議字）。
 */
const useKb = () => !!(window.matchMedia && matchMedia("(pointer: coarse)").matches);
const KB_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
function kbHTML() {
  const key = (k, label = k, cls = "") => `<button type="button" class="kb-k ${cls}" data-k="${k}">${label}</button>`;
  return `<div class="qz-kb no-lookup" aria-label="字母鍵盤">
    <div class="kb-row">${[...KB_ROWS[0]].map(c => key(c)).join("")}</div>
    <div class="kb-row">${[...KB_ROWS[1]].map(c => key(c)).join("")}</div>
    <div class="kb-row">${key("'", "'", "sm")}${[...KB_ROWS[2]].map(c => key(c)).join("")}${key("-", "-", "sm")}</div>
    <div class="kb-row">${key("back", "⌫", "wide")}${key("space", "空格", "space")}${key("enter", "確定", "wide go")}</div>
  </div>`;
}
/** 內建鍵盤／實體鍵盤打進唯讀輸入框 */
function kbType(input, k) {
  if (k === "back") input.value = input.value.slice(0, -1);
  else if (k === "space") input.value += " ";
  else if (k === "enter") return input.form && input.form.requestSubmit();
  else input.value += k;
  input.classList.remove("shake");
}

const HOLD_MS = 350;          // 按住多久算「長按」
const AUTO_NEXT_MS = 900;     // 答對後幾毫秒自動下一題
const press = { down: false, t: 0, due: false };
export function isQuizActive() { return !!S; }

/* =========================================================================
   工具
   ========================================================================= */

const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const norm = (s) => String(s || "").toLowerCase().replace(/[’‘]/g, "'")
  .replace(/[.,!?;:"]+$/g, "").replace(/\s+/g, " ").trim();
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/** 編輯距離（判斷「差一個字母」的拼錯） */
function lev(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const d = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[m][n];
}

/** 挑三個干擾選項：同詞性優先，不能跟正解同義重複；單字本不夠就從查詢快取補 */
function distractors(card, field) {
  const right = norm(card[field]);
  const seen = new Set([right]);
  const pool = [];
  const pushIf = (val, pos) => {
    const k = norm(val);
    if (!k || seen.has(k)) return;
    if (field === "zh" && (right.includes(k) || k.includes(right))) return;   // 太像的中文不要
    seen.add(k);
    pool.push({ val, same: pos && card.pos && pos === card.pos ? 0 : 1, r: Math.random() });
  };
  for (const v of vocab()) if (v.id !== card.id) pushIf(v[field], v.pos);
  if (pool.length < 3) {
    for (const [k, v] of Object.entries(lookups())) {
      if (k === card.word.toLowerCase()) continue;
      pushIf(field === "zh" ? v.zh : (v.word || k), v.pos);
    }
  }
  return pool.sort((a, b) => a.same - b.same || a.r - b.r).slice(0, 3).map(x => x.val);
}

/** 找出例句裡那個字（含詞形變化、片語），回傳挖空後的句子與正確形態 */
export function clozeOf(card) {
  const ex = card.example || "";
  if (!ex) return null;
  const parts = card.word.trim().split(/\s+/).map(p => p.toLowerCase());
  const toks = [...ex.matchAll(/[A-Za-z][A-Za-z'’-]*/g)];
  for (let i = 0; i + parts.length <= toks.length; i++) {
    let ok = true;
    for (let k = 0; k < parts.length; k++) {
      if (!V.isFormOf(toks[i + k][0], parts[k])) { ok = false; break; }
    }
    if (!ok) continue;
    const start = toks[i].index;
    const last = toks[i + parts.length - 1];
    const end = last.index + last[0].length;
    const answer = ex.slice(start, end);
    return { before: ex.slice(0, start), after: ex.slice(end), answer };
  }
  return null;
}

/** 混合模式：依熟練度決定題型（由易到難的「漸進式回想」） */
function pickType(card) {
  // 先補還沒通過（或答錯退回）的能力：認得 → 想得起 → 拼得出
  const sk = card.sk || {};
  if (sk.see !== 1) return "mcEn";
  if (sk.recall !== 1) return "mcZh";
  if (sk.write !== 1) return clozeOf(card) ? "cloze" : "spell";   // 聽寫要開聲音，不主動出
  // 三項都過了：有詞性變化資料的字，四成機率考詞性變化
  if (posTargets(card).length && Math.random() < 0.4) return "pos";
  // 照熟練度輪著考，維持住
  const r = card.reps || 0;
  const relapse = (card.lapses || 0) > 0 && (card.interval || 0) === 0;
  if (r === 0 && !relapse) return "mcEn";
  if (r === 0 || r === 1) return "mcZh";
  if (r === 2) return clozeOf(card) ? "cloze" : "spell";
  return clozeOf(card) && Math.random() < 0.5 ? "cloze" : "spell";
}

/* ---------- 詞性變化題 ---------- */

const POS_NAME = { "n.": "名詞", "v.": "動詞", "adj.": "形容詞", "adv.": "副詞", "prep.": "介系詞", "conj.": "連接詞", "pron.": "代名詞" };

/**
 * 這個字可以出哪些詞性變化題：
 *   fam：拼法不同的同字根字（decide → decision n.），打字作答
 *   alt：同一個拼法的其他詞性（dye v. → n. 染料），選中文
 */
function posTargets(card) {
  const out = [];
  for (const f of card.family || []) {
    if (f && f.w && /^[A-Za-z][A-Za-z'-]*$/.test(f.w) && POS_NAME[f.pos]) out.push({ sub: "fam", ...f });
  }
  for (const a of card.alt || []) if (a && a.zh && POS_NAME[a.pos]) out.push({ sub: "alt", ...a });
  return out;
}

/** 「也當」題的錯誤選項：其他字的中文（優先同詞性），跟正解太像的不要 */
function altDistractors(right, pos, exceptId) {
  const r = norm(right), seen = new Set([r]), pool = [];
  const push = (z, p) => {
    const k = norm(z);
    if (!k || seen.has(k) || r.includes(k) || k.includes(r)) return;
    seen.add(k);
    pool.push({ z, same: p === pos ? 0 : 1, r: Math.random() });
  };
  for (const v of vocab()) {
    if (v.id === exceptId) continue;
    push(v.zh, V.posShort(v.pos));
    for (const a of v.alt || []) push(a.zh, a.pos);
  }
  return pool.sort((a, b) => a.same - b.same || a.r - b.r).slice(0, 3).map(x => x.z);
}

function buildPosItem(card) {
  const ts = shuffle(posTargets(card).slice());
  for (const t of ts) {
    if (t.sub === "fam") return { type: "pos", sub: "fam", card, target: t, answer: t.w };
    const ds = altDistractors(t.zh, t.pos, card.id);
    if (ds.length < 3) continue;
    const options = shuffle([t.zh, ...ds]);
    return { type: "pos", sub: "alt", card, target: t, options, answer: options.indexOf(t.zh) };
  }
  return null;
}

/** 依題型建立一題；條件不夠（例如選項湊不滿、沒有例句）就換一個做得出來的題型 */
function buildItem(card, type) {
  if (type === "pos") return buildPosItem(card) || buildItem(card, "spell");
  if (type === "mcEn" || type === "mcZh") {
    const field = type === "mcEn" ? "zh" : "word";
    if (!card.zh) return buildItem(card, "spell");
    const ds = distractors(card, field);
    if (ds.length < 3) return buildItem(card, type === "mcEn" ? "spell" : "spell");
    const options = shuffle([card[field], ...ds]);
    return { type, card, options, answer: options.indexOf(card[field]) };
  }
  if (type === "cloze") {
    const c = clozeOf(card);
    if (!c) return buildItem(card, "spell");
    return { type, card, cloze: c, answer: c.answer, base: card.word };
  }
  if (type === "listen") return { type, card, answer: card.word };
  return { type: "spell", card, answer: card.word };
}

/* =========================================================================
   一輪
   ========================================================================= */

/**
 * @param {Object} opts  {all: true} 一次考完全部（使用者有選複習範圍時），不然一輪最多 ROUND 題
 */
export function startQuiz(mode, cards, opts = {}) {
  stopQuiz();
  if (!cards.length) return;
  if (mode === "match") return startMatch(cards);
  const round = opts.all ? cards.slice() : cards.slice(0, ROUND);
  S = { mode, queue: round.map(c => ({ card: c, retry: false })), idx: 0, results: [], item: null,
        answered: false, hints: 0, shownAt: 0, retried: new Set() };
  document.addEventListener("keydown", onKey);
  next();
}

export function stopQuiz() {
  if (S && S.timer) clearInterval(S.timer);
  S = null;
  document.removeEventListener("keydown", onKey);
}

function next() {
  if (!S) return;
  if (S.idx >= S.queue.length) return finish();
  const q = S.queue[S.idx];
  const type = q.retry ? "mcZh" : (S.mode === "mixed" ? pickType(q.card) : S.mode);
  S.item = buildItem(q.card, type);
  S.answered = false;
  S.hints = 0;
  S.hold = false;
  S.shownAt = Date.now();
  paint();
  if (S.item.type === "listen") TTS.speak(q.card.word, undefined, null);
}

function record(ok, q, note = "", why = "") {
  const it = S.item;
  const cur = S.queue[S.idx];
  S.answered = true;
  S.judging = false;
  S.lastOk = ok;
  S.note = note;
  S.why = why;
  cur.result = ok;
  // 「這輪最後再考一次」的題目只是加強，不重複計分，避免同一個字一天被扣兩次
  if (!cur.retry) {
    V.grade(it.card.id, q, { mode: it.type, ms: Date.now() - S.shownAt });
    S.results.push({ word: it.card.word, zh: it.card.zh, ok, q, type: it.type });
    if (!ok && !S.retried.has(it.card.id)) {
      S.retried.add(it.card.id);
      S.queue.push({ card: it.card, retry: true });
    }
  }
  paint();
  hooks.onGraded && hooks.onGraded();
  if (ok && isChoice(it)) {
    // 選擇題答對就自動跳下一題；長按畫面可以停在這題
    const myIdx = S.idx;
    setTimeout(() => {
      if (!S || S.idx !== myIdx || !S.answered || S.hold) return;
      if (press.down) { press.due = true; return; }   // 手指還按著，放開再決定
      advance();
    }, AUTO_NEXT_MS);
  }
}

function advance() {
  if (!S) return;
  S.idx++;
  next();
}

async function submitTyped(raw) {
  const it = S.item;
  const v = norm(raw);
  if (!v || S.judging) return;
  const ans = norm(it.answer);
  if (v === ans) return record(true, S.hints ? 3 : 5);
  if (it.type === "cloze" && it.base && v === norm(it.base) && ans !== norm(it.base)) {
    return record(true, 4, `意思對了，這句要用 ${it.answer}`);
  }
  if (ans.length >= 5 && lev(v, ans) === 1) {
    return record(true, 3, `差一個字母：你打 ${raw.trim()}，正確是 ${it.answer}`);
  }
  // 打了別的字：意思一樣（近義詞）也算對。先查本機，查不到再問 AI
  if (it.type === "spell" || it.type === "cloze") {
    const myIdx = S.idx;
    S.judging = true;
    paint();
    let syn = null;
    try { syn = await sameMeaning(it, v); } catch (e) { syn = null; }
    if (!S || S.idx !== myIdx || S.answered) return;   // 等待期間離開了測驗
    S.judging = false;
    if (syn && syn.ok) {
      // 算對（三項能力照樣過關），但給「困難」：你沒想到目標字，排程不要拉太長
      return record(true, 3, `「${raw.trim()}」${syn.zh ? `（${syn.zh}）` : ""}意思也對，目標字是 ${it.answer}`, "syn");
    }
  }
  S.wrongTyped = raw.trim();
  record(false, 0);
}

/* ---------- 近義詞判斷 ---------- */

const judgeCache = new Map();   // "目標字|你打的字|題型" → {ok, zh}

/** 中文解釋切成一段一段（去掉括號說明），比對兩個字有沒有共同的意思 */
function zhSegs(zh) {
  return String(zh || "").split(/[；;，,、/／]/)
    .map(x => x.replace(/[（(][^）)]*[）)]/g, "").trim()).filter(x => x.length >= 2);
}

/** 不用 AI 就能確定的：卡片上列的近義詞、或單字本裡另一個字有一樣的中文意思（只用在拼字題） */
function localSynonym(card, v) {
  if ((card.synonyms || []).some(x => norm(x && (x.w || x)) === v)) return { ok: true, zh: "" };
  const other = vocab().find(o => o.id !== card.id && norm(o.word) === v);
  if (other) {
    const mine = new Set(zhSegs(card.zh));
    if (zhSegs(other.zh).some(z => mine.has(z))) return { ok: true, zh: other.zh.split(/[；;]/)[0] };
  }
  return null;
}

async function sameMeaning(it, v) {
  const card = it.card;
  if (!/^[a-z][a-z' -]{0,39}$/.test(v)) return null;          // 不是英文字，不用問
  const key = `${norm(it.answer)}|${v}|${it.type}`;
  if (judgeCache.has(key)) return judgeCache.get(key);
  if (it.type === "spell") {
    const local = localSynonym(card, v);
    if (local) { judgeCache.set(key, local); return local; }
  }
  const s = settings();
  if (!(s.provider === "groq" ? s.groqKey : s.geminiKey) || !navigator.onLine) return null;
  const task = it.type === "cloze"
    ? `The learner must fill the blank in this sentence: "${it.cloze.before}____${it.cloze.after}"
The expected answer is "${it.answer}" (meaning: ${card.zh || "?"}). The learner typed "${v}".
Is "${v}" a correctly spelled English word (in the right grammatical form) that fits the blank with essentially the same meaning?`
    : `The learner sees the Traditional Chinese meaning "${card.zh || ""}"${card.pos ? ` (${card.pos})` : ""} and must type the English word.
The expected answer is "${it.answer}". The learner typed "${v}".
Is "${v}" a correctly spelled, real English word or phrase that expresses essentially the same meaning (a valid synonym, same part of speech)?`;
  const prompt = `${task}
Be strict: misspellings, related-but-different meanings, or a different part of speech are NOT correct.
Reply with JSON only: {"ok": true or false, "zh": "short Traditional Chinese meaning of \"${v}\" (8 characters or fewer)"}`;
  const raw = await Promise.race([
    complete(prompt, { json: true, maxTokens: 120, priority: "fg", purpose: "lookup" }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000)),
  ]);
  let r = null;
  try { r = JSON.parse(String(raw).replace(/^```(json)?|```$/g, "").trim()); } catch (e) { r = null; }
  const out = r ? { ok: r.ok === true, zh: String(r.zh || "").slice(0, 12) } : null;
  if (out) judgeCache.set(key, out);
  return out;
}

function onKey(e) {
  if (!S || S.match) return;
  if (document.querySelector("dialog[open]")) return;
  const typing = e.target.matches("input, textarea");
  const it = S.item;
  if (!S.answered && isChoice(it) && /^[1-4]$/.test(e.key) && !typing) {
    e.preventDefault();
    choose(Number(e.key) - 1);
  } else if (S.answered && e.key === "Enter" && !typing) {
    e.preventDefault();
    advance();
  }
}

function choose(i) {
  if (!S || S.answered) return;
  S.chosen = i;
  const ok = i === S.item.answer;
  record(ok, ok ? 4 : 0);
}

/* =========================================================================
   畫面
   ========================================================================= */

function topHTML() {
  const total = S.queue.length;
  const dots = S.queue.map((q, i) => {
    let cls = i === S.idx ? "now" : "";
    if (q.result !== undefined) cls = q.result ? "ok" : "bad";
    if (q.retry) cls += " retry";
    return `<i class="${cls}"></i>`;
  }).join("");
  return `<div class="sr-top"><div class="sr-dots">${dots}</div>
          <span class="muted">${Math.min(S.idx + 1, total)} / ${total}</span>
          <button class="btn sm ghost qz-quit" type="button">結束</button></div>`;
}

const TYPE_LABEL = { mcEn: "看英選中", mcZh: "看中選英", cloze: "例句填空", spell: "拼字", listen: "聽寫", pos: "詞性變化" };
const isChoice = (it) => it.type === "mcEn" || it.type === "mcZh" || (it.type === "pos" && it.sub === "alt");

function promptHTML(it) {
  const c = it.card;
  const pos = c.pos ? `<span class="sr-pos">${esc(c.pos)}</span>` : "";
  if (it.type === "mcEn") return `<div class="qz-big">${esc(c.word)}</div>
      ${c.phonetic ? `<div class="qz-sub">${esc(c.phonetic)}</div>` : ""}
      <button class="mini qz-say" type="button">🔊 聽發音</button>`;
  if (it.type === "mcZh" || it.type === "spell") return `<div class="qz-big zh">${esc(c.zh || "（沒有中文）")}${pos}</div>`;
  if (it.type === "pos") {
    const t = it.target, base = `<span class="qz-posbase">${esc(c.word)}${pos}<small>${esc(c.zh || "")}</small></span>`;
    if (it.sub === "alt") return `<div class="qz-sub">同一個字，換個詞性</div>
      <div class="qz-big">${esc(c.word)} <span class="sr-pos">${esc(t.pos)}</span></div>
      <div class="qz-sub">當<b>${esc(POS_NAME[t.pos])}</b>時是什麼意思？</div>`;
    return `<div class="qz-sub">${base}</div>
      <div class="qz-big zh">${esc(POS_NAME[t.pos])}是？<span class="sr-pos">${esc(t.pos)}</span></div>
      ${t.zh ? `<div class="qz-sub">意思：${esc(t.zh)}</div>` : ""}`;
  }
  if (it.type === "listen") return `<div class="qz-sub">聽發音，拼出這個字</div>
      <div class="qz-listen"><button class="sr-mic qz-say" type="button">🔊 再聽一次</button>
      <button class="mini qz-slow" type="button">🐢 慢速</button></div>`;
  if (it.type === "cloze") {
    const blank = S.answered ? `<b class="qz-fill ${S.lastOk ? "ok" : "bad"}">${esc(it.answer)}</b>`
      : `<span class="qz-blank">${"＿".repeat(Math.min(8, Math.max(3, it.answer.length / 1.5 | 0)))}</span>`;
    return `<div class="qz-cloze">${esc(it.cloze.before)}${blank}${esc(it.cloze.after)}</div>
      ${c.exampleZh ? `<div class="qz-sub">${esc(c.exampleZh)}</div>` : ""}`;
  }
  return "";
}

/** 提示是累加的：填空題先給意思、再一個一個給字母；拼字題直接給字母 */
function hintHTML(it) {
  if (!S.hints) return "";
  const parts = [];
  if (it.type === "cloze") parts.push(`<div class="sr-hint">意思：<b>${esc(it.card.zh || "？")}</b></div>`);
  const n = it.type === "cloze" ? S.hints - 1 : S.hints;
  if (n > 0) {
    const letters = it.answer.split("").map((ch, i) => (ch === " " || i < n ? ch : "_")).join(" ");
    parts.push(`<div class="sr-hint"><code>${esc(letters)}</code></div>`);
  }
  return parts.join("");
}

function paint() {
  const it = S.item;
  const c = it.card;
  const isMC = isChoice(it);
  const retryTag = S.queue[S.idx].retry ? `<span class="qz-retry">再考一次</span>` : "";

  let body = "";
  if (isMC) {
    body = `<div class="qz-opts">${it.options.map((o, i) => {
      let cls = "";
      if (S.answered) cls = i === it.answer ? "ok" : (i === S.chosen ? "bad" : "dim");
      return `<button class="qz-opt ${cls}" type="button" data-i="${i}" ${S.answered ? "disabled" : ""}>
        <kbd>${i + 1}</kbd><span>${esc(o)}</span></button>`;
    }).join("")}</div>`;
  } else {
    const ph = S.answered
      ? (S.lastOk ? "" : "照正確答案打一次（可略過）")
      : (it.type === "cloze" ? "填入空格的字，按 Enter" : "輸入英文，按 Enter");
    body = `<form class="qz-form">
        <input type="text" class="qz-input" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
               ${useKb() ? `readonly inputmode="none"` : ""}
               placeholder="${ph}" ${(S.answered && S.lastOk) || S.judging ? "disabled" : ""} value="${S.judging ? esc(S.typed || "") : ""}">
      </form>
      ${useKb() && !(S.answered && S.lastOk) && !S.judging ? kbHTML() : ""}
      ${S.judging ? `<div class="qz-note qz-judging">🤔 不是目標字，確認意思中…</div>` : ""}
      ${!S.answered ? `<div class="sr-sub"><button class="mini qz-hint" type="button">💡 提示</button>
        <button class="mini qz-giveup" type="button">不會，看答案</button></div>` : ""}
      ${!S.answered ? hintHTML(it) : ""}`;
  }

  let result = "";
  if (S.answered) {
    const verdict = S.lastOk ? (S.why === "syn" ? "✓ 意思也對，算你對" : S.note ? "✓ 差一點，算你對" : "✓ 答對了") : "✗ 答錯了";
    result = `
      <div class="qz-result ${S.lastOk ? "pass" : "fail"}">
        <div class="sr-verdict">${verdict}${S.lastOk && isChoice(it) ? (S.hold ? `<span class="qz-hold on">已停在這題</span>` : `<span class="qz-hold">按住畫面可停在這題</span>`) : ""}</div>
        ${S.note ? `<div class="qz-note">${esc(S.note)}</div>` : ""}
        ${!S.lastOk && S.wrongTyped ? `<div class="qz-note">你打的是：<s>${esc(S.wrongTyped)}</s></div>` : ""}
        ${it.type === "pos" ? `<div class="sr-answer"><span class="muted">${esc(c.word)} ${esc(c.pos || "")} →</span>
          <span class="sr-word">${esc(it.sub === "fam" ? it.target.w : c.word)}</span><span class="sr-pos">${esc(it.target.pos)}</span>
          <span class="sr-zh">${esc(it.target.zh || "")}</span></div>`
        : `<div class="sr-answer"><span class="sr-word">${esc(c.word)}</span>
          ${c.phonetic ? `<span class="wp-ipa">${esc(c.phonetic)}</span>` : ""}
          <span class="sr-zh">${esc(c.zh || "")}</span></div>`}
        ${c.example && it.type !== "cloze" ? `<div class="sr-ex">${esc(c.example)}</div>` : ""}
        <div class="sr-actions">
          <button class="mini qz-say2" type="button">🔊</button>
          ${c.example ? `<button class="mini qz-shadow" type="button">🎤 跟讀例句</button>` : ""}
          <div class="spacer"></div>
          <button class="btn primary qz-next" type="button">${S.idx + 1 >= S.queue.length ? "看結果" : "下一題"} ⏎</button>
        </div>
      </div>`;
  }

  // 還沒作答前整張卡不能點字查詢，不然等於偷看答案
  hooks.stage.innerHTML = `${topHTML()}
    <div class="sr-card qz-card ${S.answered ? "" : "no-lookup"} ${S.answered && S.lastOk && isChoice(it) ? "qz-noselect" : ""}">
      <div class="qz-type">${TYPE_LABEL[it.type]}${retryTag}</div>
      ${promptHTML(it)}
      ${body}
      ${result}
    </div>`;

  const $ = (s) => hooks.stage.querySelector(s);
  $(".qz-quit").addEventListener("click", () => finish(true));
  hooks.stage.querySelectorAll(".qz-say, .qz-say2").forEach(b =>
    b.addEventListener("click", () => TTS.speak(c.word, undefined, null)));
  const slow = $(".qz-slow");
  if (slow) slow.addEventListener("click", () => TTS.speak(c.word, undefined, null, 0.6));
  hooks.stage.querySelectorAll(".qz-opt").forEach(b =>
    b.addEventListener("click", () => choose(Number(b.dataset.i))));
  const form = $(".qz-form");
  if (form) {
    const input = $(".qz-input");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!S.answered) { S.typed = input.value; return submitTyped(input.value); }
      // 答錯後照打一次：對了就綠一下再前進；空白直接前進
      if (!input.value.trim() || norm(input.value) === norm(it.answer)) {
        if (input.value.trim()) input.classList.add("ok");
        setTimeout(advance, input.value.trim() ? 350 : 0);
      } else {
        input.classList.add("shake");
        setTimeout(() => input.classList.remove("shake"), 400);
      }
    });
    if (useKb()) {
      // 畫面上的字母鍵；pointerdown 先擋掉，按鍵才不會把焦點搶走、也不會觸發雙擊放大
      hooks.stage.querySelectorAll(".kb-k").forEach(b => {
        b.addEventListener("pointerdown", (e) => e.preventDefault());
        b.addEventListener("click", () => kbType(input, b.dataset.k));
      });
      // 平板接實體鍵盤時，唯讀輸入框也要能打字
      input.addEventListener("keydown", (e) => {
        if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
        if (/^[a-zA-Z'\- ]$/.test(e.key)) { e.preventDefault(); kbType(input, e.key === " " ? "space" : e.key.toLowerCase()); }
        else if (e.key === "Backspace") { e.preventDefault(); kbType(input, "back"); }
      });
    }
    if (!input.disabled) setTimeout(() => input.focus({ preventScroll: true }), 30);
  }
  const hint = $(".qz-hint");
  if (hint) hint.addEventListener("click", () => {
    const max = it.answer.length + (it.type === "cloze" ? 1 : 0);
    if (S.hints < max) S.hints++;
    const val = $(".qz-input").value;
    paint();
    $(".qz-input").value = val;
  });
  const giveup = $(".qz-giveup");
  if (giveup) giveup.addEventListener("click", () => { S.wrongTyped = ""; record(false, 0); });
  const nx = $(".qz-next");
  if (nx) {
    // 停在這題之後，只有真的按「下一題」才會前進；剛停下的 0.6 秒內的點擊不算（避免放開手指時誤觸）
    nx.addEventListener("click", () => { if (S.hold && Date.now() - (S.heldAt || 0) < 600) return; advance(); });
    if ((isMC || S.lastOk) && !S.hold) nx.focus();   // 也會把結果捲進畫面
  }
  const sh = $(".qz-shadow");
  if (sh) sh.addEventListener("click", () => openShadow(c.example));
}

function finish(early = false) {
  if (!S) return;
  const res = S.results;
  const ok = res.filter(r => r.ok).length;
  const wrong = res.filter(r => !r.ok);
  const wrongCards = wrong.map(r => vocab().find(v => v.word === r.word)).filter(Boolean);
  stopQuiz();
  hooks.stage.innerHTML = `
    <div class="sr-card sr-summary">
      <div class="sr-verdict">${early ? "這輪先到這裡" : "這輪完成 🎉"}</div>
      <div class="sr-nums">
        <div><b>${res.length}</b><span>題</span></div>
        <div><b>${res.length ? Math.round(ok / res.length * 100) : 0}%</b><span>答對率</span></div>
        <div><b>${wrong.length}</b><span>要再練</span></div>
      </div>
      ${res.length ? `<div class="sr-list">${res.map(r =>
        `<span class="chip ${r.ok ? "syn" : "ant"}">${esc(r.word)}<i>${esc(r.zh || "")}</i></span>`).join("")}</div>` : ""}
      <div class="sr-actions">
        <button class="btn primary qz-again" type="button">再來一輪</button>
        ${wrongCards.length ? `<button class="btn qz-wrong" type="button">專攻答錯的 ${wrongCards.length} 個字</button>` : ""}
        <button class="btn ghost qz-home" type="button">回複習首頁</button>
      </div>
    </div>`;
  const $ = (s) => hooks.stage.querySelector(s);
  $(".qz-again").addEventListener("click", () => hooks.onDone("again"));
  $(".qz-home").addEventListener("click", () => hooks.onDone("home"));
  const w = $(".qz-wrong");
  if (w) w.addEventListener("click", () => startQuiz("mixed", wrongCards));
  hooks.onDone("finished");
}

/* =========================================================================
   🎮 配對遊戲（不影響複習排程）
   ========================================================================= */

function startMatch(cards) {
  const pick = shuffle(cards.filter(c => c.zh).slice()).slice(0, 6);
  if (pick.length < 3) {
    hooks.toast("配對遊戲至少要 3 個有中文的字");
    hooks.onDone("home");
    return;
  }
  const left = shuffle(pick.map(c => ({ id: c.id, text: c.word, side: "en" })));
  const right = shuffle(pick.map(c => ({ id: c.id, text: c.zh, side: "zh" })));
  S = { match: true, pick, left, right, sel: null, done: new Set(), mistakes: 0, start: Date.now(), timer: null };
  paintMatch();
  S.timer = setInterval(() => {
    const t = hooks.stage.querySelector(".mt-time");
    if (t && S) t.textContent = ((Date.now() - S.start) / 1000).toFixed(1) + " 秒";
  }, 100);
}

function paintMatch() {
  const col = (arr) => arr.map(x => {
    const done = S.done.has(x.id);
    const sel = S.sel && S.sel.id === x.id && S.sel.side === x.side;
    return `<button type="button" class="mt-tile ${done ? "done" : ""} ${sel ? "sel" : ""}"
      data-id="${x.id}" data-side="${x.side}" ${done ? "disabled" : ""}>${esc(x.text)}</button>`;
  }).join("");
  const best = settings().matchBest;
  hooks.stage.innerHTML = `
    <div class="sr-top"><span class="mt-time">0.0 秒</span>
      <span class="muted">${best ? `最佳 ${best.toFixed(1)} 秒` : ""}</span>
      <button class="btn sm ghost qz-quit" type="button">結束</button></div>
    <div class="sr-card mt-board no-lookup">
      <div class="mt-col">${col(S.left)}</div>
      <div class="mt-col">${col(S.right)}</div>
    </div>
    <p class="note" style="text-align:center">暖身遊戲，不影響複習排程。</p>`;
  hooks.stage.querySelector(".qz-quit").addEventListener("click", () => { stopQuiz(); hooks.onDone("home"); });
  hooks.stage.querySelectorAll(".mt-tile").forEach(b => b.addEventListener("click", () => tapTile(b)));
}

function tapTile(btn) {
  if (!S || !S.match) return;
  const id = btn.dataset.id, side = btn.dataset.side;
  if (!S.sel || S.sel.side === side) {
    S.sel = { id, side };
    paintMatch();
    return;
  }
  if (S.sel.id === id) {
    S.done.add(id);
    S.sel = null;
    if (S.done.size === S.pick.length) return finishMatch();
    paintMatch();
  } else {
    S.mistakes++;
    S.sel = null;
    paintMatch();
    const t = hooks.stage.querySelector(`.mt-tile[data-id="${id}"][data-side="${side}"]`);
    if (t) { t.classList.add("shake"); }
  }
}

function finishMatch() {
  const secs = (Date.now() - S.start) / 1000 + S.mistakes * 1;   // 配錯一次加 1 秒
  const s = settings();
  const isBest = !s.matchBest || secs < s.matchBest;
  if (isBest) { s.matchBest = secs; save(); }
  const mistakes = S.mistakes;
  stopQuiz();
  hooks.stage.innerHTML = `
    <div class="sr-card sr-summary">
      <div class="sr-verdict">${isBest ? "🏆 新紀錄！" : "完成"}</div>
      <div class="sr-nums">
        <div><b>${secs.toFixed(1)}</b><span>秒（含罰秒）</span></div>
        <div><b>${mistakes}</b><span>配錯</span></div>
        <div><b>${s.matchBest.toFixed(1)}</b><span>最佳紀錄</span></div>
      </div>
      <div class="sr-actions">
        <button class="btn primary qz-again" type="button">再玩一次</button>
        <button class="btn ghost qz-home" type="button">回複習首頁</button>
      </div>
    </div>`;
  hooks.stage.querySelector(".qz-again").addEventListener("click", () => hooks.onDone("again"));
  hooks.stage.querySelector(".qz-home").addEventListener("click", () => hooks.onDone("home"));
}
