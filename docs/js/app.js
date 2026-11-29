/**
 * app.js — 主程式：把對話、單字本、複習、統計四個分頁串起來
 */

import * as Store from "./store.js";
import * as LLM from "./llm.js";
import * as TTS from "./tts.js";
import * as V from "./vocab.js";
import * as Stats from "./stats.js";
import { Listener, isSupported, wordCount } from "./asr.js";
import { initLookup, closeLookup, formsHTML } from "./lookup.js";
import { initShadow, openShadow } from "./shadow.js";
import { initSpeakReview, startSpeakReview, stopSpeakReview, isActive as speakReviewActive } from "./speakreview.js";
import * as Insights from "./insights.js";
import { initQuiz, startQuiz, stopQuiz, isQuizActive, QUIZ_MODES } from "./quiz.js";
import * as Grammar from "./grammar.js";
import { mountPicker, info as modelInfo, CATALOG } from "./models.js";
import { initPacks, openPacks } from "./packs.js";
import * as Usage from "./usage.js";
import * as Sync from "./sync.js";
import { initNews, renderNews, hasUnread as newsUnread, leaveNews, newsStats } from "./news.js";
import { initOnboarding, needsOnboarding, openOnboarding, finishOnboarding, GOALS } from "./onboarding.js";
import { initWhatsNew, maybeShowWhatsNew, openWhatsNew, APP_VERSION } from "./whatsnew.js";

// 先把資料從瀏覽器資料庫（IndexedDB）讀進記憶體，下面的程式才能同步取用
await Store.init();
window.__etState = () => Store.load();   // 給自動測試與除錯用：目前記憶體中的資料
Sync.init();                             // 雲端同步：網站沒設定 Firebase 或沒登入過就什麼都不做
V.backfillSkills();                      // 舊單字從作答紀錄補上能力進度（只做一次）
// 單字包的詞性資料更新過：已經在單字本裡的字也補上（背景做，不擋畫面）
import("./packs.js").then(m => m.refreshAlt()).then(n => { if (n && document.getElementById("page-vocab").classList.contains("active")) renderVocab(); }).catch(() => {});

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/* =========================================================================
   通用 UI
   ========================================================================= */

let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

function applyTheme(mode) {
  if (mode === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", mode);
  try { localStorage.setItem("englishtalk.theme", mode); } catch (e) {}
}

$("btnTheme").addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme");
  const next = cur === "dark" ? "light" : cur === "light" ? "auto" : "dark";
  applyTheme(next);
  toast(next === "auto" ? "跟隨系統" : next === "dark" ? "深色" : "淺色", 1200);
});

/* ---------- 分頁 ---------- */

function showTab(name) {
  if (name !== "review" && speakReviewActive()) stopSpeakReview();
  if (name !== "review" && isQuizActive()) { stopQuiz(); }
  closeLookup();
  document.querySelectorAll("nav.tabs button").forEach(b => {
    b.setAttribute("aria-selected", String(b.dataset.tab === name));
  });
  document.querySelectorAll("section.page").forEach(p => {
    p.classList.toggle("active", p.id === "page-" + name);
  });
  if (name === "vocab") renderVocab();
  if (name === "review") renderReviewHome();
  if (name === "stats") renderStats();
  if (name === "news") renderNews(); else leaveNews();
}

document.querySelectorAll("nav.tabs button").forEach(b => {
  b.addEventListener("click", () => showTab(b.dataset.tab));
});

function refreshPills() {
  const c = V.counts();
  const pv = $("pillVocab"), pd = $("pillDue");
  pv.textContent = c.total;
  pv.classList.toggle("zero", c.total === 0);
  pd.textContent = c.due;
  pd.classList.toggle("zero", c.due === 0);
}

function refreshBadges() {
  const s = Store.settings();
  const hasKey = s.provider === "groq" ? !!s.groqKey : !!s.geminiKey;
  if (LLM.route.backup && LLM.route.chat) {
    $("badgeEngine").textContent = "備援中";
    $("badgeEngine").className = "badge warn";
    $("badgeEngine").title = `主要 AI 暫時無法使用，由 ${LLM.route.lastName} 代替。恢復後自動切回。`;
  } else {
    $("badgeEngine").textContent = s.provider === "groq" ? "Groq" : "Gemini";
    $("badgeEngine").className = "badge" + (hasKey ? " on" : " warn");
    $("badgeEngine").title = "";
  }
  const usingEdge = s.ttsEngine === "edge" && !TTS.edgeIsDisabled();
  $("badgeTTS").textContent = usingEdge ? "微軟語音" : "瀏覽器語音";
  $("badgeTTS").className = "badge" + (usingEdge ? " on" : "");
}

/* =========================================================================
   對話
   ========================================================================= */

const C = {
  running: false,
  state: "idle",            // idle | listening | thinking | speaking
  history: [],              // 傳給模型的對話歷史
  listener: null,
  abort: null,
  ttsQueue: [],
  ttsBusy: false,
  stopSpeaking: false,
  aiNode: null,
  interimNode: null,
  secondsTimer: null,
  turnCount: 0,        // 這場對話進行到第幾輪
  topic: null,         // 聊新聞時的話題 {title, text, words}；結束對話就清掉
  lastVocabTurn: -99,  // 上次注入單字是第幾輪
};

const chatInner = $("chatInner");

// 文法修正底下的「聽正確說法」「跟讀」
chatInner.addEventListener("fix:hear", (e) => {
  pauseConversationAudio();
  TTS.speak(e.detail, undefined, null).then(resumeConversationAudio);
});
chatInner.addEventListener("fix:shadow", (e) => openShadow(e.detail));

function setState(st) {
  C.state = st;
  $("dot").className = st;
  $("statusText").textContent = {
    idle: "尚未開始",
    listening: "聆聽中… 請說英文",
    thinking: "思考中…",
    speaking: "AI 說話中（可插話）",
  }[st] || st;
}

function addMsg(kind, text) {
  const d = el("div", "msg " + kind);
  const head = el("div", "msg-head");
  head.appendChild(el("span", "who", kind === "user" ? "你" : kind === "ai" ? "AI" : "系統"));
  d.appendChild(head);
  const body = el("span", "body");
  if (kind === "ai") renderClickableWords(body, text || "");
  else body.textContent = text || "";
  d.appendChild(body);

  // AI 的每一句話都可以再聽一次、或拿來跟讀
  if (kind === "ai") {
    const acts = el("div", "msg-acts");
    const bReplay = el("button", "mini", "🔊 再聽");
    bReplay.title = "再聽一次這句";
    bReplay.addEventListener("click", () => {
      const t = body.textContent.trim();
      if (t) { pauseConversationAudio(); TTS.speak(t, undefined, null).then(resumeConversationAudio); }
    });
    const bShadow = el("button", "mini", "🎤 跟讀");
    bShadow.title = "跟著唸，檢查發音";
    bShadow.addEventListener("click", () => {
      const t = body.textContent.trim();
      if (t) openShadow(t);
    });
    acts.append(bReplay, bShadow);
    head.appendChild(acts);          // 放在「AI」那一行的右邊，不額外佔高度
  }

  chatInner.appendChild(d);
  scrollChat();
  return { root: d, body };
}

/* ---------- 暫停／恢復對話的麥克風與喇叭（跟讀、用說的複習要獨占） ---------- */

let pausedForTool = false;

function pauseConversationAudio() {
  if (C.state === "speaking" || C.ttsBusy) bargeIn();
  TTS.stop();
  if (C.running && C.listener && C.listener.running) {
    C.listener.stop();
    pausedForTool = true;
  }
}

function resumeConversationAudio() {
  if (pausedForTool && C.running && C.listener) {
    C.listener.start();
    setState("listening");
  }
  pausedForTool = false;
}

function sysMsg(t) { addMsg("sys", t); }

function scrollChat() {
  const c = $("chat");
  c.scrollTop = c.scrollHeight;
}

/** 把 AI 的回覆切成可點擊的單字，點了就查詢 */
function renderClickableWords(container, text) {
  container.textContent = "";
  const saved = new Set(Store.vocab().map(v => v.word.toLowerCase()));
  const parts = text.split(/([A-Za-z][A-Za-z'-]*)/g);
  for (const part of parts) {
    if (/^[A-Za-z]/.test(part) && part.length > 1) {
      const w = el("span", "w", part);
      w.dataset.word = part;
      if (saved.has(part.toLowerCase())) w.classList.add("saved");
      container.appendChild(w);
    } else if (part) {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function showInterim(text) {
  if (!text) return clearInterim();
  if (!C.interimNode) {
    C.interimNode = addMsg("user", text);
    C.interimNode.root.classList.add("interim");
  } else {
    C.interimNode.body.textContent = text;
  }
  scrollChat();
}

function clearInterim() {
  if (C.interimNode) { C.interimNode.root.remove(); C.interimNode = null; }
}

/* ---------- 句子切割與 TTS 佇列 ---------- */

function splitSentences(buf) {
  const sentences = [];
  let rest = buf;
  const re = /[^.!?]*[.!?]+["')\]]*\s+/;
  let m;
  while ((m = rest.match(re)) !== null) {
    const s = m[0].trim();
    if (s) sentences.push(s);
    rest = rest.slice(m[0].length);
  }
  if (rest.length > 150) {
    const i = rest.lastIndexOf(", ");
    if (i > 40) { sentences.push(rest.slice(0, i + 1).trim()); rest = rest.slice(i + 2); }
  }
  return { sentences, rest };
}

function enqueueTTS(text) {
  if (!text || C.stopSpeaking) return;
  C.ttsQueue.push(text);
  if (!C.ttsBusy) runTTS();
}

async function runTTS() {
  C.ttsBusy = true;
  let prefetched = null;   // {text, promise}

  while (C.ttsQueue.length && !C.stopSpeaking) {
    const text = C.ttsQueue.shift();
    const p = (prefetched && prefetched.text === text)
      ? prefetched.promise : TTS.prefetch(text);
    prefetched = null;

    // 一邊播這句，一邊先抓下一句，接得比較順
    if (C.ttsQueue.length) {
      const nx = C.ttsQueue[0];
      prefetched = { text: nx, promise: TTS.prefetch(nx) };
    }

    let blob = null;
    try { blob = await p; } catch (e) { blob = null; }
    if (C.stopSpeaking) break;

    if (C.listener) C.listener.setSpeaking(true, text);
    setState("speaking");
    await TTS.speak(text, blob, () => setState("speaking"));
  }

  if (C.listener) C.listener.setSpeaking(false);
  C.ttsBusy = false;
  if (C.running && C.state !== "thinking") setState("listening");
  else if (!C.running) setState("idle");
}

function bargeIn() {
  if (C.state !== "speaking" && !C.ttsBusy) return;
  C.stopSpeaking = true;
  C.ttsQueue.length = 0;
  TTS.stop();
  if (C.abort) { try { C.abort.abort(); } catch (e) {} }
  if (C.listener) C.listener.setSpeaking(false);
  setState("listening");
}

/**
 * 決定這一輪要不要把單字池交給模型。
 *
 * 關鍵：頻率由這裡的機率決定，不是靠提示詞裡寫「偶爾用一下」——
 * 模型對程度副詞不敏感，但「這一輪根本沒拿到單字」是百分之百確定的。
 *
 * 另外兩個讓它不刻意的規則：
 *   1. 前兩輪不注入，先讓對話自然建立起來
 *   2. 除非設成「每一輪」，否則不會連續兩輪都注入
 */
function shouldInjectVocab() {
  const f = Number(Store.settings().vocabFrequency);
  if (!f || f <= 0) return false;
  if (!Store.vocab().length) return false;
  if (C.turnCount < 3) return false;   // 前兩輪一定不注入
  // 低頻率時強制隔一輪，高頻率時解除冷卻 —— 否則「常常」跟「適中」會被冷卻壓成一樣
  const gap = f >= 0.75 ? 1 : 2;
  if (f < 1 && C.turnCount - C.lastVocabTurn < gap) return false;
  if (f < 1 && Math.random() >= f) return false;
  C.lastVocabTurn = C.turnCount;
  return true;
}

/* ---------- 一回合 ---------- */

function removeWelcome() {
  const w = chatInner.querySelector(".welcome");
  if (w) w.remove();
}

async function sendTurn(userText) {
  removeWelcome();   // 直接打字開始聊也要收掉歡迎面板
  const node = addMsg("user", userText);
  const prevAI = [...C.history].reverse().find(m => m.role === "assistant");
  C.history.push({ role: "user", content: userText });
  if (C.history.length > 24) C.history = C.history.slice(-24);
  const rec = Stats.recordTurn("user", userText, wordCount(userText));

  // 文法檢查：排進佇列就走，不等結果、不影響 AI 回話的速度
  Grammar.check(userText, prevAI ? prevAI.content : "", node, rec);

  // 你自己把單字說出來了 —— 這才是真正的學習事件，記進產出紀錄。
  // 完全不打斷對話、不跳提示，結束時才在總結一次告訴你。
  const produced = V.markProduced(V.matchWords(userText));
  if (produced.length) Stats.recordProduced(produced.map(c => c.word));

  setState("thinking");
  C.stopSpeaking = false;
  C.aiNode = null;

  const ctrl = new AbortController();
  C.abort = ctrl;

  C.turnCount++;
  const s = Store.settings();
  const inject = shouldInjectVocab();
  // 聊新聞時，今天的生字優先
  const dueWords = inject ? [...new Set([...(C.topic ? C.topic.words : []), ...V.wordsForChat(8)])].slice(0, 10) : [];
  // 只有在最高的兩檔頻率，才額外要求 AI 問「會誘使你用到那個字」的問題
  const invite = inject && Number(s.vocabFrequency) >= 0.75;

  let full = "", pending = "";
  try {
    full = await LLM.chatStream(C.history, { dueWords, invite, topic: C.topic, signal: ctrl.signal }, (delta) => {
      pending += delta;
      if (!C.aiNode) C.aiNode = addMsg("ai", "");
      renderClickableWords(C.aiNode.body, (C.aiNode._raw = (C.aiNode._raw || "") + delta));
      scrollChat();
      const cut = splitSentences(pending);
      pending = cut.rest;
      for (const sent of cut.sentences) enqueueTTS(sent);
    });
  } catch (e) {
    if (e.name !== "AbortError") { sysMsg("⚠️ " + e.message); setState(C.running ? "listening" : "idle"); }
  } finally {
    if (C.abort === ctrl) C.abort = null;
  }

  const tail = pending.trim();
  if (tail && !C.stopSpeaking) enqueueTTS(tail);

  if (full.trim()) {
    C.history.push({ role: "assistant", content: full.trim() });
    Stats.recordTurn("assistant", full.trim());
    const heard = V.matchWords(full);
    V.markHeard(heard);                          // 曝光次數，不影響排程
    Stats.recordHeard(heard.map(c => c.word));   // 這場對話 AI 用過哪些字
  }
  $("turnInfo").textContent = Math.floor(C.history.length / 2) + " 回合";

  if (!C.ttsBusy && !C.ttsQueue.length && C.state === "thinking") {
    setState(C.running ? "listening" : "idle");
  }
}

/* ---------- 開始 / 結束 ---------- */

async function startChat() {
  if (C.running) return;
  removeWelcome();
  const s = Store.settings();
  // 任一家有金鑰就能聊（主要的那家沒有，備援會接手）
  if (!(s.groqKey || s.geminiKey)) {
    sysMsg("還沒有 AI 金鑰。免費申請約 1 分鐘。");
    openOnboarding(2);
    return;
  }

  if (!C.listener) {
    C.listener = new Listener({
      onInterim: showInterim,
      onCommit: (text) => { clearInterim(); sendTurn(text); },
      onBargeIn: bargeIn,
      onLevel: (rms) => { $("meterFill").style.width = Math.min(100, rms * 900) + "%"; },
      onError: (msg) => sysMsg("⚠️ " + msg),
    });
  }
  C.listener.configure({
    silenceMs: Number(s.silenceMs) || 1000,
    bargeSensitivity: Number(s.bargeSensitivity),
  });

  await TTS.loadVoices();
  await C.listener.start();

  C.running = true;
  C.stopSpeaking = false;
  if (!C.history.length) { C.turnCount = 0; C.lastVocabTurn = -99; }
  $("btnStart").disabled = true;
  $("btnStop").disabled = false;
  setState("listening");

  if (!Stats.currentSession()) Stats.beginSession();
  if (!C.secondsTimer) C.secondsTimer = setInterval(() => {
    if (C.running) Stats.tickSeconds(10);
  }, 10000);

  if (!C.history.length) await sendTurn("Hi!");
}

function stopChat() {
  C.running = false;
  bargeIn();
  C.stopSpeaking = true;
  if (C.listener) C.listener.stop();
  clearInterim();
  if (C.secondsTimer) { clearInterval(C.secondsTimer); C.secondsTimer = null; }
  const done = Stats.endSession();
  C.topic = null;
  $("btnStart").disabled = false;
  $("btnStop").disabled = true;
  setState("idle");
  if (done && done.turns > 0) {
    const s2 = Store.settings();

    // 「聽得懂但講不出來」：AI 用了、你沒接的字，提前到明天複習（純本地，不呼叫 API）
    const moved = s2.promoteHeard ? V.promoteHeardNotProduced(done.heard, done.produced) : [];
    renderRecap(done, moved);

    // 「想講但講不出來」：整場對話只呼叫一次 API
    if (s2.analyzeGaps && done.turns >= 3) renderGaps(done);

    // 文法：還沒檢查完的句子補檢查（「對話結束後」模式只在這裡打 API）
    Grammar.flushAll().then(() => updateRecapGrammar(done));
  }
  refreshPills();
}

/** 對話結束的總結卡：這次練了什麼、用出了哪些字、哪些字排進明天 */
function renderRecap(done, moved) {
  const mins = Math.max(1, Math.round((done.end - done.start) / 60000));
  const streak = Stats.streak();
  const produced = done.produced || [];
  const due = V.counts().due;

  const card = el("div", "recap");
  card.innerHTML = `
    <div class="recap-head">
      <span class="recap-title">這次練習</span>
      ${streak ? `<span class="recap-streak">🔥 連續 ${streak} 天</span>` : ""}
    </div>
    <div class="recap-nums">
      <div><b>${mins}</b><span>分鐘</span></div>
      <div><b>${done.turns}</b><span>回合</span></div>
      <div><b>${done.userWords}</b><span>開口字數</span></div>
      <div><b>${produced.length}</b><span>用出的單字</span></div>
    </div>
    <div class="recap-grammar"></div>
    ${produced.length ? `<div class="recap-sec"><span class="recap-label">你自己用出來的</span>
      <div class="chips">${produced.map(w => `<span class="chip syn">${esc(w)}</span>`).join("")}</div></div>` : ""}
    ${moved.length ? `<div class="recap-sec"><span class="recap-label">AI 用過、你還沒用 → 明天複習</span>
      <div class="chips">${moved.map(c => `<span class="chip ant">${esc(c.word)}${c.zh ? `<i>${esc(c.zh)}</i>` : ""}</span>`).join("")}</div></div>` : ""}
    ${!produced.length && Store.vocab().length
      ? `<p class="note" style="margin:10px 0 0">這次沒用到單字本的字。下次試著把正在背的字用進對話。</p>` : ""}
    <div class="recap-acts"></div>`;

  const acts = card.querySelector(".recap-acts");
  if (due > 0) {
    const b = el("button", "btn sm primary", reviewLabel(due));
    b.addEventListener("click", () => { showTab("review"); startReviewRound(); });
    acts.appendChild(b);
  }
  const again = el("button", "btn sm ghost", "再聊一場");
  again.addEventListener("click", () => {
    C.history = [];
    Grammar.reset();
    chatInner.innerHTML = "";
    startChat();
  });
  acts.appendChild(again);

  chatInner.appendChild(card);
  C.recapNode = card;
  updateRecapGrammar(done);
  scrollChat();
}

/** 總結卡上的文法摘要：檢查結果陸續回來時會更新 */
function updateRecapGrammar(done) {
  const box = C.recapNode && C.recapNode.querySelector(".recap-grammar");
  if (!box || Grammar.mode() === "off") return;
  const users = (done.messages || []).filter(m => m.role === "user");
  const checked = users.filter(m => m.fix);
  const bad = checked.filter(m => !m.fix.ok);
  if (!checked.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="recap-sec"><span class="recap-label">✏️ 文法</span>
    <p class="note" style="margin:4px 0 0">${bad.length
      ? `檢查了 ${checked.length} 句，<b>${bad.length}</b> 句有更好的說法，已標在句子下方。可以用「🎤 跟讀」唸一遍正確說法。`
      : `檢查了 ${checked.length} 句，都沒有文法問題 👍`}</p></div>`;
}

/** 對話頁一打開、還沒開始聊天時的歡迎面板 */
function renderWelcome() {
  if (chatInner.querySelector(".welcome")) return;
  const s = Store.settings();
  const h = new Date().getHours();
  const hello = h < 5 ? "夜深了" : h < 11 ? "早安" : h < 14 ? "午安" : h < 18 ? "下午好" : "晚上好";
  const streak = Stats.streak();
  const today = (Store.daily()[Store.todayKey()] || {});
  const c = V.counts();
  const hasKey = !!(s.groqKey || s.geminiKey);

  const box = el("div", "welcome");
  box.innerHTML = `
    <div class="wl-hello">${hello} 👋</div>
    <div class="wl-stats">
      ${streak ? `<span>🔥 連續 ${streak} 天</span>` : `<span>今天開始累積天數</span>`}
      <span>${(today.seconds || 0) >= 60 ? `今天練了 ${Stats.fmtDuration(today.seconds)}` : "今天還沒開口"}</span>
      <span>單字本 ${c.total} 字 · 說得出 ${c.spoken} 字</span>
    </div>
    <div class="wl-acts"></div>
    <div class="wl-tip">小技巧：點英文字可以查詢，AI 的每句話都能「跟讀」。</div>`;

  const acts = box.querySelector(".wl-acts");
  if (!hasKey) {
    const b = el("button", "btn primary", "🔑 申請免費 AI 金鑰（約 1 分鐘）");
    b.addEventListener("click", () => openOnboarding(2));
    acts.appendChild(b);
  } else {
    const b = el("button", "btn primary", "🗣️ 開始對話");
    b.addEventListener("click", startChat);
    acts.appendChild(b);
  }
  if (c.due > 0) {
    const b = el("button", "btn", reviewLabel(c.due));
    b.addEventListener("click", () => { showTab("review"); startReviewRound(); });
    acts.appendChild(b);
  }
  chatInner.prepend(box);
}

$("btnStart").addEventListener("click", startChat);
$("btnStop").addEventListener("click", stopChat);

$("textInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const t = e.target.value.trim();
  if (!t) return;
  e.target.value = "";
  if (C.state === "speaking") bargeIn();
  if (!C.running) {
    // 純打字模式：不開麥克風也能練
    C.running = true;
    $("btnStart").disabled = true;
    $("btnStop").disabled = false;
    if (!Stats.currentSession()) Stats.beginSession();
  }
  sendTurn(t);
});

window.addEventListener("tts:fallback", (e) => {
  refreshBadges();
  sysMsg("微軟語音連不上，已改用瀏覽器語音。");
});

window.addEventListener("beforeunload", () => { if (C.running) stopChat(); });

/** 對話結束後，把「你想講但講不出來」的字列出來，可一鍵加入單字本 */
async function renderGaps(session) {
  const node = addMsg("sys", "正在找你想講卻沒講出來的字…");
  let gaps = [];
  try {
    gaps = await V.findGaps(session.messages, Store.settings().level);
  } catch (e) {
    node.root.remove();
    return;                      // 失敗就安靜跳過，不要用錯誤訊息打擾練習心情
  }
  if (!gaps.length) {
    node.body.textContent = "這次講得很順，沒有卡住的地方。";
    return;
  }

  node.body.textContent = "";
  node.root.classList.add("gaps");
  node.body.appendChild(el("div", "gaps-title", "你想講的可能是這些字"));

  for (const g of gaps) {
    const row = el("div", "gap");
    if (g.said) row.appendChild(el("div", "gap-said", "你說：" + g.said));

    const head = el("div", "gap-head");
    head.appendChild(el("span", "gap-word", g.suggest));
    if (g.zh) head.appendChild(el("span", "gap-zh", g.zh));
    row.appendChild(head);

    if (g.better) row.appendChild(el("div", "gap-better", g.better));

    const acts = el("div", "gap-acts");
    const bSpeak = el("button", "btn sm ghost", "🔊");
    bSpeak.addEventListener("click", () => TTS.speak(g.suggest, undefined, null));
    const bAdd = el("button", "btn sm primary", "加入單字本");
    if (V.find(g.suggest)) { bAdd.textContent = "已在單字本"; bAdd.disabled = true; }
    bAdd.addEventListener("click", async () => {
      bAdd.disabled = true;
      bAdd.textContent = "查詢中…";
      try {
        const d = await V.lookup(g.suggest);     // 走快取，多半不會真的打 API
        // 一律用建議的那個字形當卡片名稱：字典可能回原形（reluctantly → reluctant），
        // 但畫面上顯示的是 suggest，加進去的就該是同一個，不然使用者會困惑。
        V.add(g.suggest, {
          ...d,
          word: g.suggest,
          zh: g.zh || d.zh,                      // 情境判斷過的中文比字典的通用解釋準
          example: d.example || g.better,
        });
      } catch (e) {
        V.add(g.suggest, { zh: g.zh, example: g.better });
      }
      bAdd.textContent = "已加入";
      refreshPills();
      toast(`已加入「${g.suggest}」`);
    });
    acts.append(bSpeak, bAdd);
    row.appendChild(acts);
    node.body.appendChild(row);
  }
  scrollChat();
}

/* =========================================================================
   單字彈窗
   ========================================================================= */

// 全站點字查詢與跟讀都在獨立模組裡（lookup.js、shadow.js），這裡只負責接線
initShadow({
  pauseAudio: pauseConversationAudio,
  resumeAudio: resumeConversationAudio,
});
initLookup({
  toast,
  onVocabChanged: (word) => { refreshPills(); markSaved(word); },
});

function markSaved(word) {
  document.querySelectorAll(".msg.ai .w").forEach(n => {
    if (n.dataset.word.toLowerCase() === word.toLowerCase()) n.classList.add("saved");
  });
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* =========================================================================
   單字本
   ========================================================================= */

function renderVocab() {
  refreshPills();
  // 「更多」上的小藍點：有字還沒查詞性變化
  $("vocabMoreDot").hidden = !V.missingDetails().length;
  const c = V.counts();
  // 說明文字放在 title（滑鼠移上去／長按才看得到），畫面上只留數字
  $("vocabCounts").innerHTML = `
    <div class="tile"><div class="t-label">總單字</div><div class="t-value">${c.total}</div></div>
    <div class="tile"><div class="t-label">待複習</div><div class="t-value">${c.due}</div></div>
    <div class="tile" title="認得、想得起、拼得出都通過，且複習間隔達 21 天"><div class="t-label">OK</div><div class="t-value">${c.mastered}</div></div>
    <div class="tile" title="在對話中用過，其中 ${c.spokenOften} 個用過 3 次以上"><div class="t-label">說得出</div><div class="t-value">${c.spoken}</div></div>`;

  // 標籤下拉
  const tagSel = $("vocabTag");
  const cur = tagSel.value;
  tagSel.innerHTML = '<option value="">所有標籤</option>';
  V.allTags().forEach(t => {
    const o = el("option", null, t);
    o.value = t;
    tagSel.appendChild(o);
  });
  tagSel.value = cur;

  const q = $("vocabSearch").value.trim().toLowerCase();
  const tag = tagSel.value;
  const sort = $("vocabSort").value;
  const today = Store.todayKey();

  let list = Store.vocab().filter(v => {
    if (tag && !(v.tags || []).includes(tag)) return false;
    if (!q) return true;
    return v.word.toLowerCase().includes(q) || (v.zh || "").includes(q);
  });

  if (sort === "az") list.sort((a, b) => a.word.localeCompare(b.word));
  else if (sort === "new") list.sort((a, b) => b.created - a.created);
  else if (sort === "spoken") list.sort((a, b) => (b.produced || 0) - (a.produced || 0));
  else if (sort === "unspoken") {
    list = list.filter(v => !(v.produced || 0));
    list.sort((a, b) => (a.due < b.due ? -1 : 1));
  }
  else list.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));

  const box = $("vocabList");
  box.innerHTML = "";
  if (!list.length) {
    box.appendChild(makeEmpty(
      Store.vocab().length ? "沒有符合條件的單字" : "單字本還是空的",
      Store.vocab().length ? "換個搜尋條件試試。"
        : "在對話中點英文字就會加進來，也可以加入課本單字包。"));
    if (!Store.vocab().length) {
      const b = el("button", "btn primary", "📦 瀏覽單字包");
      b.style.marginTop = "12px";
      b.addEventListener("click", openPacks);
      box.lastElementChild.appendChild(b);
    }
    return;
  }

  for (const v of list) {
    const item = el("div", "vitem");
    const main = el("div", "vmain");

    const line1 = el("div", "vline1");
    line1.appendChild(el("span", "vword", v.word));
    if (v.phonetic) line1.appendChild(el("span", "vipa", v.phonetic));
    // 能力進度（認得／想得起／拼得出）
    line1.insertAdjacentHTML("beforeend", V.skillBadgeHTML(v));
    main.appendChild(line1);

    const zhEl = sensesEl(v, "vzh");
    if (zhEl) main.appendChild(zhEl);
    const fm = formsHTML(v, false);
    if (fm) { const box = el("div", "vforms"); box.innerHTML = fm; main.appendChild(box); }
    if (v.example) main.appendChild(el("div", "vex", v.example));

    const relLine = (label, cls, list) => {
      if (!list || !list.length) return;
      const box = el("div", "vrel");
      box.appendChild(el("small", null, label));
      list.forEach(x => {
        const c = el("span", "chip " + cls, x.w);
        if (x.zh) { const i = el("i", null, x.zh); c.appendChild(i); }
        c.style.cursor = "default";
        box.appendChild(c);
      });
      main.appendChild(box);
    };
    relLine("近義", "syn", v.synonyms);
    relLine("反義", "ant", v.antonyms);

    const meta = el("div", "vmeta");
    const dueTag = el("span", "tag" + (v.due <= today ? " due" : ""),
      v.due <= today ? "今天複習" : "下次 " + v.due);
    meta.appendChild(dueTag);
    // 還沒複習過就不多放一個「尚未複習」，少一個標籤比較清爽
    if (v.reps) meta.appendChild(el("span", "tag", `複習 ${v.reps} 次`));
    // 產出是另一條線：說得出來比認得重要，所以給它獨立的綠色標記
    if (v.produced) meta.appendChild(el("span", "tag spoken", `說出 ${v.produced} 次`));
    (v.tags || []).forEach(t => meta.appendChild(el("span", "tag", t)));
    main.appendChild(meta);

    // 每個字只留「唸」跟「⋯」兩顆，其他動作收進選單
    const acts = el("div", "vacts");
    const bSpeak = el("button", "btn sm ghost", "🔊");
    bSpeak.title = "唸一次";
    bSpeak.addEventListener("click", () => TTS.speak(v.word, undefined, null));
    const bMore = el("button", "btn sm ghost", "⋯");
    bMore.title = "更多";
    bMore.setAttribute("aria-haspopup", "menu");
    bMore.addEventListener("click", () => popMenu(bMore, [
      { label: "✎ 編輯", run: () => openWordEditor(v) },
      { label: "🎤 跟讀例句", hint: v.example ? "" : "沒有例句", disabled: !v.example, run: () => openShadow(v.example) },
      { label: "🗑 刪除", danger: true, run: () => {
        if (!confirm(`刪除「${v.word}」？`)) return;
        V.remove(v.id);
        renderVocab();
      } },
    ]));
    acts.append(bSpeak, bMore);

    item.append(main, acts);
    box.appendChild(item);
  }
}

/**
 * 小型彈出選單：貼在按鈕下方（放不下就往上），點外面、按 Esc、捲動都會關。
 * items: [{ label, hint?, disabled?, danger?, run }]
 */
let popEl = null;
function closePop() {
  if (!popEl) return;
  popEl.remove();
  popEl = null;
  document.removeEventListener("pointerdown", onPopOutside, true);
  document.removeEventListener("keydown", onPopKey, true);
  window.removeEventListener("resize", closePop);
  document.removeEventListener("scroll", closePop, true);
}
function onPopOutside(e) { if (popEl && !popEl.contains(e.target) && e.target !== popEl._anchor) closePop(); }
function onPopKey(e) { if (e.key === "Escape") { e.stopPropagation(); const a = popEl && popEl._anchor; closePop(); a && a.focus(); } }
function popMenu(anchor, items) {
  // 再點同一顆按鈕 = 關掉
  if (popEl && popEl._anchor === anchor) { closePop(); return; }
  closePop();
  const m = el("div", "pop-menu");
  m.setAttribute("role", "menu");
  m._anchor = anchor;
  for (const it of items) {
    const b = el("button", it.danger ? "danger" : "", it.label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    if (it.hint) b.appendChild(el("small", null, it.hint));
    b.disabled = !!it.disabled;
    b.addEventListener("click", () => { closePop(); it.run(); });
    m.appendChild(b);
  }
  // 選單要放在打開中的 dialog 裡才不會被蓋住
  (anchor.closest("dialog[open]") || document.body).appendChild(m);
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth, h = m.offsetHeight;
  const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
  const top = r.bottom + 6 + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6;
  m.style.left = left + "px";
  m.style.top = top + "px";
  popEl = m;
  document.addEventListener("pointerdown", onPopOutside, true);
  document.addEventListener("keydown", onPopKey, true);
  window.addEventListener("resize", closePop);
  document.addEventListener("scroll", closePop, true);
  const first = m.querySelector("button:not([disabled])");
  first && first.focus({ preventScroll: true });
}

function makeEmpty(big, small) {
  const d = el("div", "empty");
  d.appendChild(el("div", "e-big", big));
  d.appendChild(el("div", null, small));
  return d;
}

$("vocabSearch").addEventListener("input", renderVocab);
$("vocabTag").addEventListener("change", renderVocab);
$("vocabSort").addEventListener("change", renderVocab);

/*
 * 同字根不同詞性的字只算一個字（create／creative）：列出可以合併的組合讓你勾選。
 * 意思不一樣的（詞性轉換後變成另一個意思）不會列出來，兩張都留。
 */
function openMergeDialog() {
  const pairs = V.familyMerges();
  if (!pairs.length) { toast("沒有可以合併的字"); return; }
  let dlg = document.getElementById("dlgMerge");
  if (!dlg) {
    dlg = document.createElement("dialog");
    dlg.className = "modal";
    dlg.id = "dlgMerge";
    document.body.appendChild(dlg);
  }
  const line = (c) => `<b>${esc(c.word)}</b> <span class="muted">${esc(V.posShort(c.pos) || "")} ${esc(c.zh || "")}</span>`;
  dlg.innerHTML = `
    <div class="m-head"><h2>合併同字根的字</h2>
      <p class="note" style="margin:0">同一個字的不同詞性算一個字。合併後，被併入的字會列在主字的「詞性」裡，標籤會合在一起，複習進度用主字的。</p></div>
    <div class="m-body"><div class="merge-list">${pairs.map((p, i) => `
      <label class="merge-row"><input type="checkbox" data-i="${i}" checked style="width:auto">
        <span>${line(p.drop)}<span class="merge-arrow">→ 併入</span>${line(p.keep)}</span></label>`).join("")}</div></div>
    <div class="m-foot"><button class="btn ghost" type="button" data-x>取消</button>
      <button class="btn primary" type="button" data-ok>合併勾選的 ${pairs.length} 組</button></div>`;
  const ok = dlg.querySelector("[data-ok]");
  dlg.querySelectorAll("input[type=checkbox]").forEach(cb => cb.addEventListener("change", () => {
    ok.textContent = `合併勾選的 ${dlg.querySelectorAll("input:checked").length} 組`;
  }));
  dlg.querySelector("[data-x]").addEventListener("click", () => dlg.close());
  ok.addEventListener("click", () => {
    let n = 0;
    dlg.querySelectorAll("input:checked").forEach(cb => { const p = pairs[Number(cb.dataset.i)]; V.mergeCards(p.keep, p.drop); n++; });
    Store.save(true);
    dlg.close();
    toast(n ? `合併了 ${n} 組` : "沒有合併");
    renderVocab();
  });
  dlg.showModal();
}

function exportVocabCSV() {
  if (!Store.vocab().length) return toast("單字本是空的");
  download(V.toCSV(), "englishtalk-vocab-" + Store.todayKey() + ".csv", "text/csv;charset=utf-8");
}

// 單字本右上「⋯」：比較少用的動作
$("btnVocabMore").addEventListener("click", () => {
  const miss = V.missingDetails().length;
  popMenu($("btnVocabMore"), [
    { label: "📋 批次貼上單字表", run: openBulk },
    fill.on
      ? { label: "⏹ 停止補齊", hint: `${fill.done}/${fill.total}`, run: () => { fill.stop = true; toast("這一批補完就停"); } }
      : { label: "✨ 補齊例句與詞性變化", hint: miss ? `${miss} 個字` : "都有了", disabled: !miss, run: fillDetails },
    { label: "🔗 合併同字根的字", hint: (() => { const n = V.familyMerges().length; return n ? `${n} 組` : "沒有"; })(),
      disabled: !V.familyMerges().length, run: openMergeDialog },
    { label: "⬇ 匯出 CSV", run: exportVocabCSV },
  ]);
});

/* ---------- 手動新增／編輯單一單字 ---------- */

const dlgWord = $("dlgWord");
let editingId = null;

/** [{w,zh}] → "settle(和解), resolve(解決)" 這種好編輯的一行文字 */
function relToText(list) {
  return (list || []).map(x => x.w + (x.zh ? `(${x.zh})` : "")).join(", ");
}

/** 反向：把一行文字解析回 [{w,zh}]，中文可用括號或不寫 */
function textToRel(text) {
  const out = [];
  for (const piece of String(text || "").split(/[,、;；]/)) {
    const t = piece.trim();
    if (!t) continue;
    const m = t.match(/^([A-Za-z][A-Za-z'’\- ]*?)\s*[（(]\s*([^）)]*)\s*[）)]\s*$/);
    if (m) out.push({ w: m[1].trim(), zh: m[2].trim() });
    else if (/^[A-Za-z]/.test(t)) out.push({ w: t, zh: "" });
    if (out.length >= 5) break;
  }
  return out;
}

let editingForms = null;   // 詞形（過去式等）不給手動編，查到的就跟著存
let editingSenses = null;  // 多個意思；中文欄位被改過就不再沿用（以你打的為準）

const allTags = () => [...new Set(Store.vocab().flatMap(v => v.tags || []))].sort();
function fillTagOptions() {
  $("tagOptions").innerHTML = allTags().map(t => `<option value="${esc(t)}">`).join("");
}

/**
 * 打開單字編輯器。
 * @param {Object|null} card     要編輯的卡；null 表示新增
 * @param {Object} prefill       新增時預先填好的內容（從候選清單按「編輯後加入」）
 */
function openWordEditor(card, prefill = null) {
  const d = card || prefill || {};
  editingId = card ? card.id : null;
  $("wordDlgTitle").textContent = card ? "編輯單字" : "新增單字";
  $("wfWord").value       = d.word || "";
  $("wfPhonetic").value   = d.phonetic || "";
  $("wfPos").value        = d.pos || "";
  $("wfZh").value         = d.zh || "";
  $("wfExample").value    = d.example || "";
  $("wfExampleZh").value  = d.exampleZh || "";
  $("wfSyn").value        = relToText(d.synonyms);
  $("wfAnt").value        = relToText(d.antonyms);
  $("wfFam").value        = V.familyToText(d.family);
  editingForms = Array.isArray(d.forms) ? d.forms : null;
  editingSenses = Array.isArray(d.senses) && d.senses.length > 1 ? d.senses : null;
  $("wfTags").value       = card ? (card.tags || []).join(" ")
                          : ((prefill && prefill.tags) || [$("vocabTag").value]).filter(Boolean).join(" ");
  // 有填進階欄位就展開，空的就收起來，畫面不會一打開就一長串
  $("wfMore").open = !!(d.example || (d.synonyms || []).length || (d.antonyms || []).length || (d.family || []).length);
  $("wfPick").innerHTML = "";
  $("wordDlgNote").textContent = "";
  fillTagOptions();
  dlgWord.showModal();
  setTimeout(() => $(d.word ? "wfZh" : "wfWord").focus(), 50);
}

/* ---------- 候選清單（新增單字的查詢結果、編輯器的 AI 補齊共用） ---------- */

/** 卡片上的意思清單（多個意思時一行一個；只有一個就照舊顯示「詞性 · 中文」） */
function sensesEl(card, cls) {
  const ss = V.sensesOf(card);
  if (ss.length <= 1) {
    if (!card.zh) return null;
    // 其他詞性（challenge n. 也當 v.）接在同一行；這時主要詞性也用同樣的藍色標籤，兩邊對得齊
    if (!(Array.isArray(card.alt) && card.alt.length)) return el("div", cls, (card.pos ? card.pos + " · " : "") + card.zh);
    const d = el("div", cls);
    if (card.pos) d.appendChild(el("span", "sense-pos", V.posShort(card.pos)));
    d.appendChild(document.createTextNode(card.zh));
    d.insertAdjacentHTML("beforeend", V.altInlineHTML(card.alt));
    return d;
  }
  const ol = el("ol", cls + " senses");
  ss.forEach(x => {
    const li = el("li");
    if (x.pos) li.appendChild(el("span", "sense-pos", V.posShort(x.pos)));
    li.appendChild(document.createTextNode(x.zh));
    ol.appendChild(li);
  });
  // 多個意思時，其他詞性接在最後一個意思後面
  if (ol.lastChild) ol.lastChild.insertAdjacentHTML("beforeend", V.altInlineHTML(card.alt));
  return ol;
}

/**
 * 候選清單：同一個英文字的不同意思放在同一張卡裡，一個意思一行。
 * @param {HTMLElement} box
 * @param {Array} results   V.search() 的結果（會先依英文字分組）
 * @param {"add"|"pick"} mode  add：勾選意思後加入單字本；pick：填進編輯器
 * @param {Function} onPick    pick 模式：選了哪個（已合成好的單筆資料）
 */
function renderCands(box, results, mode, onPick) {
  box.innerHTML = "";
  V.groupResults(results).forEach((g) => {
    const c = el("div", "cand");
    c.innerHTML = `
      <div class="cand-head"><b class="cand-word">${esc(g.word)}</b>
        ${g.phonetic ? `<span class="cand-ipa">${esc(g.phonetic)}</span>` : ""}
        ${g.senses.length > 1 ? `<span class="cand-n">${g.senses.length} 個意思</span>` : ""}
        <button class="mini cand-say" title="唸這個字" aria-label="唸 ${esc(g.word)}">🔊</button></div>
      <div class="cand-senses"></div>
      ${mode === "add" ? formsHTML(g, false) : ""}
      <div class="cand-acts"></div>`;
    c.querySelector(".cand-say").addEventListener("click", () => TTS.speak(g.word, undefined, null));
    const list = c.querySelector(".cand-senses");
    const acts = c.querySelector(".cand-acts");

    // 把「一個意思」合成可以填進編輯器的資料
    const asData = (ss) => {
      const j = V.joinSenses(ss);
      return { word: g.word, phonetic: g.phonetic, pos: j.pos, zh: j.zh,
               example: ss[0].example, exampleZh: ss[0].exampleZh,
               synonyms: ss[0].synonyms, antonyms: ss[0].antonyms,
               forms: g.forms, family: g.family, alt: g.alt, senses: ss.length > 1 ? ss : undefined };
    };
    const senseHTML = (x) => `
      <span class="sense-pos">${esc(V.posShort(x.pos))}</span><span class="sense-zh">${esc(x.zh)}</span>
      ${x.note ? `<span class="cand-note">${esc(x.note)}</span>` : ""}
      ${x.example ? `<div class="cand-ex">${esc(x.example)}${x.exampleZh ? `<br><span class="muted">${esc(x.exampleZh)}</span>` : ""}</div>` : ""}`;

    if (mode === "pick") {
      g.senses.forEach(x => {
        const row = el("div", "sense-row");
        row.innerHTML = `<div class="sense-body">${senseHTML(x)}</div>`;
        const b = el("button", "btn sm primary", "用這個");
        b.addEventListener("click", () => {
          box.querySelectorAll(".sense-row, .cand").forEach(n => n.classList.remove("chosen"));
          row.classList.add("chosen");
          onPick(asData([x]));
        });
        row.appendChild(b);
        list.appendChild(row);
      });
      if (g.senses.length > 1) {
        const all = el("button", "btn sm ghost", `用全部 ${g.senses.length} 個意思`);
        all.addEventListener("click", () => {
          box.querySelectorAll(".sense-row, .cand").forEach(n => n.classList.remove("chosen"));
          c.classList.add("chosen");
          onPick(asData(g.senses));
        });
        acts.appendChild(all);
      }
      box.appendChild(c);
      return;
    }

    // 加入模式：每個意思一個勾選框；單字本已經有的意思顯示「已收錄」
    const paint = () => {
      const card = V.find(g.word);
      const have = V.sensesOf(card);
      list.innerHTML = "";
      const boxes = [];
      g.senses.forEach((x, i) => {
        const owned = card && have.some(h => V.sameSense(h.zh, x.zh));
        const row = el("label", "sense-row" + (owned ? " owned" : ""));
        if (owned) row.appendChild(el("span", "sense-owned", "✓"));
        else {
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = true;              // 預設全選，不要的再取消
          cb.addEventListener("change", updateBtn);
          boxes.push({ cb, x });
          row.appendChild(cb);
        }
        const body = el("div", "sense-body");
        body.innerHTML = senseHTML(x) + (owned ? `<span class="sense-tag">已收錄</span>` : "");
        row.appendChild(body);
        list.appendChild(row);
      });

      acts.innerHTML = "";
      const tag = $("addTag").value.trim();
      const tags = tag ? [tag] : [];
      if (!boxes.length) {
        acts.appendChild(el("span", "cand-done", "✓ 已在單字本"));
        if (tag && card && !(card.tags || []).includes(tag)) {
          const b = el("button", "btn sm ghost", `也加上「${tag}」標籤`);
          b.addEventListener("click", () => { V.add(g.word, { tags }); paint(); renderVocab(); });
          acts.appendChild(b);
        }
        return;
      }
      const main = el("button", "btn sm primary");
      function updateBtn() {
        const n = boxes.filter(b => b.cb.checked).length;
        main.disabled = !n;
        main.textContent = !n ? "先勾選要加入的意思"
          : card ? `補上勾選的 ${n} 個意思`
          : g.senses.length > 1 ? `＋ 加入（${n} 個意思）` : "＋ 加入";
      }
      updateBtn();
      main.addEventListener("click", () => {
        const picked = boxes.filter(b => b.cb.checked).map(b => b.x);
        if (!picked.length) return;
        const res = V.addSenses(g, picked, tags);
        toast(res.isNew ? `已加入「${g.word}」${picked.length > 1 ? `（${picked.length} 個意思）` : ""}`
                        : `「${g.word}」多了 ${res.added} 個意思`);
        refreshPills();
        renderVocab();
        paint();
      });
      acts.appendChild(main);
      if (!card) {
        const ed = el("button", "btn sm ghost", "改一下再加入");
        ed.addEventListener("click", () => {
          const picked = boxes.filter(b => b.cb.checked).map(b => b.x);
          openWordEditor(null, { ...asData(picked.length ? picked : g.senses), tags });
        });
        acts.appendChild(ed);
      }
    };
    c._paint = paint;
    paint();
    box.appendChild(c);
  });
}

/* ---------- 新增單字：輸入英文或中文 → 列出候選 → 一鍵加入 ---------- */

const dlgAdd = $("dlgAdd");
let addSeq = 0;

function openAddDialog() {
  $("addQuery").value = "";
  $("addTag").value = $("vocabTag").value || "";
  $("addResults").innerHTML = "";
  fillTagOptions();
  dlgAdd.showModal();
  setTimeout(() => $("addQuery").focus(), 50);
}

async function runAddSearch(force = false) {
  const q = $("addQuery").value.trim();
  const box = $("addResults");
  if (!q) { $("addQuery").focus(); return; }
  const seq = ++addSeq;
  box.innerHTML = `<p class="muted note">查詢中…</p>`;
  $("btnAddSearch").disabled = true;
  try {
    const { results, cached, zh } = await V.search(q, { force, level: Store.settings().level });
    if (seq !== addSeq) return;
    if (!results.length) {
      box.innerHTML = `<p class="note">找不到「${esc(q)}」。換個說法，或改用「手動填寫」。</p>`;
      return;
    }
    box.innerHTML = "";
    const head = el("div", "add-head");
    const groups = V.groupResults(results);
    head.innerHTML = `<span>${zh ? `「${esc(q)}」可以說成 ${groups.length} 種：`
      : groups.length === 1 && groups[0].senses.length > 1 ? `「${esc(groups[0].word)}」有 ${groups[0].senses.length} 個意思，勾選你要的：`
      : "查到了："}</span>
      ${cached ? `<span class="muted">（已查過，未用 API）</span>` : ""}`;
    if (cached) {
      const again = el("button", "mini", "↻ 重查");
      again.addEventListener("click", () => runAddSearch(true));
      head.appendChild(again);
    }
    box.appendChild(head);
    const list = el("div", "cand-list");
    box.appendChild(list);
    renderCands(list, results, "add");
  } catch (e) {
    if (seq !== addSeq) return;
    box.innerHTML = `<p class="note">查詢失敗：${esc(e.message)}<br>請再試一次，或改用「手動填寫」。</p>`;
    const again = el("button", "btn sm primary", "↻ 再試一次");
    again.addEventListener("click", () => runAddSearch(true));
    box.appendChild(again);
  } finally {
    if (seq === addSeq) $("btnAddSearch").disabled = false;
  }
}

$("btnAddOne").addEventListener("click", openAddDialog);
$("btnPacks").addEventListener("click", openPacks);
initPacks({
  toast,
  onChanged: () => { refreshPills(); renderVocab(); },
});
$("btnAddSearch").addEventListener("click", () => runAddSearch());
$("addQuery").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); runAddSearch(); }
});
// 改了標籤，候選卡上的按鈕（例如「也加上標籤」）要跟著更新
$("addTag").addEventListener("input", () => $("addResults").querySelectorAll(".cand").forEach(c => c._paint && c._paint()));
$("btnAddDone").addEventListener("click", () => dlgAdd.close());
$("btnAddManual").addEventListener("click", () => {
  const q = $("addQuery").value.trim();
  const zh = /[㐀-鿿]/.test(q);
  openWordEditor(null, { word: zh ? "" : q, zh: zh ? q : "",
                         tags: $("addTag").value.trim() ? [$("addTag").value.trim()] : [] });
});
// 編輯器存檔（從候選「改一下再加入」）之後，候選卡的狀態要更新
dlgWord.addEventListener("close", () => {
  if (dlgAdd.open) $("addResults").querySelectorAll(".cand").forEach(c => c._paint && c._paint());
});

// 一次補齊單字本裡缺的例句、例句翻譯、音標、詞性變化：每 12 個字一個請求，進度用提示訊息顯示。
// 補到一半可以在「⋯」按停止；每一批補完就存檔，下次會從還沒補的字繼續。
const fill = { on: false, stop: false, done: 0, total: 0 };
async function fillDetails() {
  const todo = V.missingDetails();
  if (!todo.length) { toast("每個字的例句和詞性變化都齊了"); return; }
  if (fill.on) return;
  const s = Store.settings();
  if (!(s.provider === "groq" ? s.groqKey : s.geminiKey)) { toast("請先到設定填 API 金鑰"); return; }
  if (todo.length > 60 && !confirm(`有 ${todo.length} 個字要補，約需 ${Math.ceil(todo.length / V.DETAIL_BATCH)} 次 AI 請求，會用到免費額度。要開始嗎？可以在「⋯」中途停止。`)) return;
  Object.assign(fill, { on: true, stop: false, done: 0, total: todo.length });
  let filled = 0;
  try {
    for (let i = 0; i < todo.length && !fill.stop; i += V.DETAIL_BATCH) {
      toast(`補齊例句與詞性變化中 ${Math.min(i + V.DETAIL_BATCH, todo.length)}/${todo.length}…`, 120000);
      filled += await V.fetchDetails(todo.slice(i, i + V.DETAIL_BATCH));
      fill.done = Math.min(i + V.DETAIL_BATCH, todo.length);
      if ($("page-vocab").classList.contains("active")) renderVocab();
    }
    toast(fill.stop ? `已停止，補好 ${filled} 個字` : `已補好 ${filled} 個字的例句與詞性變化`, 4000);
  } catch (e) {
    toast(`補齊失敗，已補好 ${filled} 個：${e.message}`, 5000);
  } finally {
    fill.on = false;
    renderVocab();
  }
}
/*
 * 每天自動補齊：打開網站一陣子後在背景補，一天一次、最多 AUTO_FILL_MAX 個字（新加的字優先）。
 * 設定裡可以關。失敗就安靜地等下次打開再試，不跳錯誤。
 */
const AUTO_FILL_MAX = 36;
async function autoFillDaily() {
  const s = Store.settings();
  if (s.autoFill === false || fill.on || !navigator.onLine) return;
  if (!(s.provider === "groq" ? s.groqKey : s.geminiKey)) return;
  const today = Store.todayKey();
  let last = "";
  try { last = localStorage.getItem("englishtalk.autoFillDay") || ""; } catch (e) {}
  if (last === today) return;
  const todo = V.missingDetails().sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, AUTO_FILL_MAX);
  const done = () => { try { localStorage.setItem("englishtalk.autoFillDay", today); } catch (e) {} };
  if (!todo.length) { done(); return; }
  Object.assign(fill, { on: true, stop: false, done: 0, total: todo.length });
  let filled = 0;
  try {
    for (let i = 0; i < todo.length && !fill.stop; i += V.DETAIL_BATCH) {
      filled += await V.fetchDetails(todo.slice(i, i + V.DETAIL_BATCH));
      fill.done = Math.min(i + V.DETAIL_BATCH, todo.length);
    }
    done();
    if (filled) toast(`已自動補齊 ${filled} 個字的例句與詞性變化`);
  } catch (e) {
    console.warn("[autoFill] 這次沒補完，下次打開再試", e);
  } finally {
    fill.on = false;
    if ($("page-vocab").classList.contains("active")) renderVocab();
  }
}

$("btnCloseWord").addEventListener("click", () => dlgWord.close());

/** 把選中的候選填進編輯器：只補空白欄位，你自己打的不動 */
function applyCand(r) {
  const fill = (id, val) => { if (!$(id).value.trim() && val) $(id).value = val; };
  fill("wfWord", r.word);
  fill("wfZh", r.zh);
  fill("wfPhonetic", r.phonetic);
  fill("wfPos", r.pos);
  fill("wfExample", r.example);
  fill("wfExampleZh", r.exampleZh);
  fill("wfSyn", relToText(r.synonyms));
  fill("wfAnt", relToText(r.antonyms));
  fill("wfFam", V.familyToText(r.family));
  if (Array.isArray(r.forms)) editingForms = r.forms;
  editingSenses = r.senses || null;
  $("wordDlgNote").textContent = "已補上空白欄位。例句、近義詞在「更多欄位」。";
}

$("btnAutoFill").addEventListener("click", async () => {
  const word = $("wfWord").value.trim();
  const zh = $("wfZh").value.trim();
  const note = $("wordDlgNote");
  const pick = $("wfPick");
  if (!word && !zh) { note.textContent = "英文或中文先填一個。"; $("wfWord").focus(); return; }
  const btn = $("btnAutoFill");
  btn.disabled = true;
  pick.innerHTML = "";
  note.textContent = "查詢中…";
  try {
    const { results } = await V.search(word || zh, { level: Store.settings().level });
    // 填了英文：只留這個字的各個意思；填了中文：全部候選都給你挑
    let list = word ? results.filter(r => r.word.toLowerCase() === word.toLowerCase()) : results;
    if (!list.length) list = results;
    if (!list.length) { note.textContent = "查不到，請自行填寫。"; return; }
    if (list.length === 1) { applyCand(list[0]); return; }
    const nGroups = V.groupResults(list).length;
    note.textContent = "";
    renderCands(pick, list, "pick", (r) => { applyCand(r); });
    // 說明放在候選清單正上方，不要放在最底下看不到
    pick.prepend(el("div", "add-head", word ? `「${word}」有 ${list.length} 個意思，請選一個：`
                                            : `「${zh}」有 ${nGroups} 種說法，請選一個：`));
  } catch (e) {
    note.textContent = "查詢失敗：" + e.message + "（可自行填寫）";
  } finally {
    btn.disabled = false;
  }
});

$("btnSaveWord").addEventListener("click", () => {
  const word = $("wfWord").value.trim();
  if (!word) {
    $("wordDlgNote").textContent = $("wfZh").value.trim()
      ? "還沒填英文。按「✨ 用 AI 補齊」從中文找，或自行填寫。" : "英文單字不能空白。";
    $("wfWord").focus();
    return;
  }
  const data = {
    word,
    phonetic:  $("wfPhonetic").value.trim(),
    pos:       $("wfPos").value.trim(),
    zh:        $("wfZh").value.trim(),
    example:   $("wfExample").value.trim(),
    exampleZh: $("wfExampleZh").value.trim(),
    synonyms:  textToRel($("wfSyn").value),
    antonyms:  textToRel($("wfAnt").value),
    family:    V.textToFamily($("wfFam").value),
    ...(editingForms ? { forms: editingForms } : {}),
    tags:      $("wfTags").value.split(/\s+/).filter(Boolean),
  };
  // 多個意思：中文欄位沒被改過才沿用；改過就以你打的為準
  const js = editingSenses ? V.joinSenses(editingSenses) : null;
  data.senses = js && js.zh === data.zh ? editingSenses : undefined;
  if (editingId) {
    V.update(editingId, data);
    toast(`已更新「${word}」`);
  } else {
    const dup = V.find(word);
    if (dup && data.zh && !V.sameSense(dup.zh, data.zh)) {
      // 同一個字、不同意思 → 併成同一張卡的另一個意思，不會變兩張
      const ss = data.senses || [{ pos: data.pos, zh: data.zh, example: data.example, exampleZh: data.exampleZh }];
      V.addSenses({ word: dup.word, phonetic: data.phonetic, forms: data.forms, family: data.family }, ss, data.tags);
      toast(`「${word}」已在單字本，已新增意思「${data.zh}」`);
    } else if (dup) {
      V.add(word, data);           // 同一個意思：只補空白欄位、合併標籤
      toast(`「${word}」已在單字本，已補上空白欄位`);
    } else {
      V.add(word, data);
      toast(`已加入「${word}」`);
    }
  }
  dlgWord.close();
  refreshPills();
  renderVocab();
});

// Enter：還沒有英文就先幫你查，有英文就直接存檔（方便連續輸入）
dlgWord.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT") {
    e.preventDefault();
    if (!$("wfWord").value.trim() && $("wfZh").value.trim()) $("btnAutoFill").click();
    else $("btnSaveWord").click();
  }
});

/* ---------- 批次貼上 ---------- */

function openBulk() {
  $("bulkTag").value = $("vocabTag").value || "";
  $("bulkNote").textContent = "";
  $("dlgBulk").showModal();
}
$("btnCloseBulk").addEventListener("click", () => $("dlgBulk").close());

$("btnDoBulk").addEventListener("click", async () => {
  const rows = V.parseWordLines($("bulkText").value);
  const tag = $("bulkTag").value.trim();
  const useAI = $("bulkUseAI").checked;
  const note = $("bulkNote");
  const btn = $("btnDoBulk");

  if (!rows.length) { note.textContent = "沒有認出任何英文單字。"; return; }

  // 不用 AI：完全照貼上的內容存，不動任何欄位，也不花 API 額度
  if (!useAI) {
    let added = 0;
    for (const r of rows) {
      const res = V.add(r.word, { word: r.word, zh: r.zh, tags: tag ? [tag] : [] });
      if (res.isNew) added++;
    }
    note.textContent = `完成：新增 ${added} 個，${rows.length - added} 個已存在。`;
    toast(`已加入 ${added} 個單字`);
    $("bulkText").value = "";
    refreshPills();
    renderVocab();
    return;
  }

  if (rows.length > 20) {
    note.textContent = `一次最多 20 個，目前 ${rows.length} 個。請分批，或取消勾選 AI 補齊。`;
    return;
  }

  btn.disabled = true;
  note.textContent = `認出 ${rows.length} 個單字，查詢中…`;
  try {
    // 已經查過的字直接從快取拿，只有真的沒查過的才送出去
    const { byWord, asked } = await V.lookupBatchCached(rows.map(r => r.word));
    let added = 0;
    rows.forEach((r) => {
      const d = byWord[r.word.toLowerCase()] || {};
      const merged = {
        word: r.word,
        phonetic: d.phonetic || "",
        pos: d.pos || "",
        zh: r.zh || d.zh || "",          // 你自己打的中文永遠優先
        example: d.example || "",
        exampleZh: d.exampleZh || "",
        synonyms: d.synonyms || [],
        antonyms: d.antonyms || [],
        ...(Array.isArray(d.family) ? { forms: d.forms || [], family: d.family } : {}),
        ...(Array.isArray(d.alt) ? { alt: d.alt } : {}),
        tags: tag ? [tag] : [],
      };
      const res = V.add(r.word, merged);
      if (res.isNew) added++;
    });
    const cached = rows.length - asked;
    note.textContent = `完成：新增 ${added} 個，${rows.length - added} 個已存在。`
                     + (cached > 0 ? `（${cached} 個用快取，未用 API）` : "");
    toast(`已加入 ${added} 個單字`);
    $("bulkText").value = "";
    refreshPills();
    renderVocab();
  } catch (e) {
    note.textContent = "AI 查詢失敗：" + e.message + "　可取消勾選「用 AI 補齊」後再存。";
  } finally {
    btn.disabled = false;
  }
});

/* =========================================================================
   複習
   ========================================================================= */

const R = { queue: [], idx: 0, revealed: false, tag: "", done: 0 };

/** 練習模式的提示橫幅 */
function setPracticeBanner(on) {
  let b = $("practiceBanner");
  if (!b) {
    b = el("div", "practice-banner");
    b.id = "practiceBanner";
    $("reviewStage").before(b);
  }
  b.hidden = !on;
  b.innerHTML = on ? `<b>練習模式</b><span>今天的複習已完成，這輪從所有單字隨機抽，不影響複習排程。</span>` : "";
}

/** 「繼續練習」按鈕（今天的複習做完之後） */
function practiceButton(tag) {
  const n = V.practicePool(tag, tag ? Infinity : 20).length;
  if (!n) return null;
  const b = el("button", "btn", tag ? `把這個範圍的 ${n} 個字再練一次` : `再隨機練 ${n} 個字`);
  b.addEventListener("click", () => startReviewRound());
  return b;
}

function renderReviewHome() {
  setPracticeBanner(false);
  $("page-review").classList.remove("reviewing");
  R.flipActive = false;
  paintReviewMode();
  const sel = $("reviewTag");
  const cur = sel.value;
  sel.innerHTML = '<option value="">全部單字</option>';
  V.allTags().forEach(t => {
    const c = V.counts(t);
    const o = el("option", null, `${t}（待複習 ${c.due} / 共 ${c.total}）`);
    o.value = t;
    sel.appendChild(o);
  });
  sel.value = cur;

  const c = V.counts(cur);
  const stage = $("reviewStage");
  stage.innerHTML = "";
  if (!Store.vocab().length) {
    stage.appendChild(makeEmpty("還沒有單字可以複習",
      "在對話中點單字，或到「單字本」加入單字。"));
    return;
  }
  if (!c.due) {
    stage.appendChild(makeEmpty("今天的複習做完了 🎉",
      `這組 ${c.total} 個字，OK ${c.mastered} 個。明天再來吧。`));
    const pb = practiceButton(cur);
    if (pb) { pb.style.marginTop = "12px"; stage.lastElementChild.appendChild(pb); }
    $("btnStartReview").textContent = "開始練習";
    return;
  }
  $("btnStartReview").textContent = "開始複習";
  stage.appendChild(makeEmpty(`${c.due} 個字待複習`, "按上面的「開始複習」。"));
}

$("reviewTag").addEventListener("change", renderReviewHome);

/* ---------- 複習方式：用說的／翻卡 ---------- */

/* 所有複習方式。翻卡是預設；「用說的」要能語音辨識；其餘都是不用出聲的題型（quiz.js） */
const REVIEW_MODES = {
  flip:  { icon: "🃏", name: "翻卡", tip: "看英文想中文，翻面後自評。最快，可離線。" },
  ...QUIZ_MODES,
  speak: { icon: "🎤", name: "用說的", tip: "看中文，聽 AI 提問，用那個英文字說一句話回答。" },
};
const MODE_ORDER = ["flip", "mixed", "mcEn", "mcZh", "cloze", "spell", "listen", "pos", "speak", "match"];

function reviewMode() {
  const m = Store.settings().reviewMode;
  if (!REVIEW_MODES[m]) return "flip";
  if (m === "speak" && !isSupported()) return "flip";
  return m;
}

/** 各處「去複習」按鈕的文字跟著目前的複習方式走 */
function reviewLabel(n) {
  const m = REVIEW_MODES[reviewMode()];
  return `${m.icon} 複習 ${n} 個字`;
}

function paintReviewMode() {
  const mode = reviewMode();
  const grid = $("reviewMode");
  grid.innerHTML = "";
  for (const key of MODE_ORDER) {
    const m = REVIEW_MODES[key];
    const b = el("button", "mode-btn");
    b.type = "button";
    b.dataset.mode = key;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(key === mode));
    b.innerHTML = `<span class="mi">${m.icon}</span><span class="mn">${m.name}</span>`;
    if (key === "speak" && !isSupported()) {
      b.disabled = true;
      b.title = "這個瀏覽器不支援語音辨識，請改用 Chrome 或 Edge";
    }
    b.addEventListener("click", () => {
      if (speakReviewActive() || isQuizActive()) return;
      Store.settings().reviewMode = key;
      Store.settings().reviewModeChosen = true;   // 記住是自己選的，之後不會被預設值蓋掉
      Store.save();
      paintReviewMode();
    });
    grid.appendChild(b);
  }
  $("reviewModeNote").textContent = REVIEW_MODES[mode].tip;
}


initSpeakReview({
  stage: $("reviewStage"),
  pauseAudio: pauseConversationAudio,
  resumeAudio: resumeConversationAudio,
  toast,
  onDone: (what) => {
    refreshPills();
    if (what === "again") startReviewRound();
    if (what === "home") renderReviewHome();
  },
});

initQuiz({
  stage: $("reviewStage"),
  toast,
  onGraded: refreshPills,
  onDone: (what) => {
    refreshPills();
    if (what === "again") startReviewRound();
    if (what === "home") renderReviewHome();
  },
});

/**
 * 開始一輪複習。
 * @param {Array} override 指定要練的卡（例如分析頁的「專攻最難的字」），不給就用到期的字
 * @param {string} forceMode 指定題型（不改變使用者的預設選擇）
 */
function startReviewRound(override, forceMode) {
  const mode = forceMode || reviewMode();
  R.tag = $("reviewTag").value;
  R.flipActive = false;
  if (Array.isArray(override) && override.length) {
    R.queue = override.slice();
  } else if (mode === "match") {
    // 配對是暖身遊戲：不限到期，從整個範圍隨機抽
    R.queue = Store.vocab().filter(v => !R.tag || (v.tags || []).includes(R.tag));
  } else {
    R.queue = V.due(R.tag);
    // 到期的都複習完了 → 自動接「練習」：從所有單字隨機抽，作答不改變排程
    if (!R.queue.length) {
      // 有選範圍（某一課）就整個範圍都練；沒選就隨機抽 20 個
      R.queue = V.practicePool(R.tag, R.tag ? Infinity : 20);   // 上方會出現「練習模式」說明，不另外跳通知
    }
  }
  R.idx = 0;
  R.done = 0;
  R.revealed = false;
  if (!R.queue.length) { toast("這組還沒有可以練習的單字"); renderReviewHome(); return; }
  // 這輪全部都還沒到期 → 練習模式（配對遊戲本來就不計分，不用標）
  R.practice = mode !== "match" && R.queue.every(c => !V.isDue(c));
  setPracticeBanner(R.practice);
  $("page-review").classList.add("reviewing");   // 複習進行中收起上方控制列，手機上卡片才看得到
  // 有選複習範圍：這個範圍一次練完，不切成一輪 15 題
  const all = !!R.tag && !(Array.isArray(override) && override.length);
  if (mode === "speak") { startSpeakReview(R.queue, { all }); return; }
  if (mode !== "flip") { startQuiz(mode, R.queue, { all }); return; }
  R.flipActive = true;
  paintCard();
}

$("btnStartReview").addEventListener("click", () => startReviewRound());

function paintCard() {
  const stage = $("reviewStage");
  stage.innerHTML = "";

  if (R.idx >= R.queue.length) {
    // 把這輪答錯（interval 被歸零）的重新排進來，今天再看一次
    const again = R.queue.filter(c => c.interval === 0 && c.lastReview);
    if (again.length && R.done < 200) {
      R.queue = again;
      R.idx = 0;
    } else {
      // 結束畫面要留著，不要馬上被首頁蓋掉
      R.flipActive = false;
      setPracticeBanner(false);
      $("page-review").classList.remove("reviewing");
      const end = makeEmpty(R.practice ? "這輪練習完成 💪" : "這輪複習完成 🎉",
        R.practice ? `練習了 ${R.done} 次，複習排程沒有變動。` : `共複習 ${R.done} 次。`);
      const row = el("div", "row");
      row.style.cssText = "justify-content:center;margin-top:12px";
      const more = practiceButton(R.tag);
      if (V.due(R.tag).length) {
        const b = el("button", "btn primary", "繼續複習到期的字");
        b.addEventListener("click", () => startReviewRound());
        row.appendChild(b);
      } else if (more) row.appendChild(more);
      const home = el("button", "btn ghost", "回複習首頁");
      home.addEventListener("click", renderReviewHome);
      row.appendChild(home);
      end.appendChild(row);
      stage.appendChild(end);
      refreshPills();
      return;
    }
  }

  const card = R.queue[R.idx];
  if (!R.revealed) R.shownAt = Date.now();   // 從看到題目開始計時
  const prog = el("div", "review-progress");
  prog.appendChild(el("span", null, `第 ${R.idx + 1} / ${R.queue.length} 張`));
  prog.appendChild(el("span", null, `本輪已${R.practice ? "練習" : "複習"} ${R.done}`));
  stage.appendChild(prog);

  // 正面還沒翻牌時不能點字查詢，不然等於直接看答案
  const fc = el("div", "flashcard" + (R.revealed ? "" : " no-lookup"));
  fc.appendChild(el("div", "fc-word", card.word));
  if (card.phonetic) fc.appendChild(el("div", "fc-ipa", card.phonetic));

  if (R.revealed) {
    const zhEl = sensesEl(card, "fc-zh");
    if (zhEl) fc.appendChild(zhEl);
    if (card.example) {
      fc.appendChild(el("div", "fc-ex", card.example));
      if (card.exampleZh) fc.appendChild(el("div", "fc-exzh", card.exampleZh));
    }
    if (!card.zh) fc.appendChild(el("div", "fc-zh muted", "（還沒有中文意思）"));

    // 背面才顯示近義／反義 —— 正面看到就變成提示，失去回想的效果
    const relBox = el("div", "fc-rel");
    const addRel = (label, cls, list) => {
      if (!list || !list.length) return;
      const row = el("div", "wp-rel");
      row.appendChild(el("span", "wp-rel-label", label));
      const chips = el("div", "chips");
      list.forEach(x => {
        const c = el("span", "chip " + cls, x.w);
        if (x.zh) c.appendChild(el("i", null, x.zh));
        c.style.cursor = "default";
        chips.appendChild(c);
      });
      row.appendChild(chips);
      relBox.appendChild(row);
    };
    addRel("近義", "syn", card.synonyms);
    addRel("反義", "ant", card.antonyms);
    const fm = formsHTML(card, false);
    if (fm) { const box = el("div", "fc-forms"); box.innerHTML = fm; fc.appendChild(box); }
    if (relBox.children.length) fc.appendChild(relBox);
  } else {
    fc.appendChild(el("div", "muted", "想一想意思，再按「顯示答案」"));
  }
  stage.appendChild(fc);

  const bar = el("div", "row");
  bar.style.justifyContent = "center";
  bar.style.marginTop = "14px";
  const bSpeak = el("button", "btn ghost", "🔊 唸一次");
  bSpeak.addEventListener("click", () => TTS.speak(card.word, undefined, null));
  bar.appendChild(bSpeak);
  if (R.revealed && card.example) {
    const bSh = el("button", "btn ghost", "🎤 跟讀例句");
    bSh.addEventListener("click", () => openShadow(card.example));
    bar.appendChild(bSh);
  }
  stage.appendChild(bar);

  if (!R.revealed) {
    const show = el("button", "btn primary", "顯示答案");
    show.style.marginTop = "14px";
    show.style.width = "100%";
    show.addEventListener("click", () => { R.revealed = true; paintCard(); });
    stage.appendChild(show);
  } else {
    const grades = el("div", "grade-row");
    const ivl = V.isDue(card) ? V.previewIntervals(card) : null;
    const when = (d) => d === 0 ? "今天再來" : d === 1 ? "明天" : d < 60 ? `${d} 天後`
      : d < 365 ? `${Math.round(d / 30)} 個月後` : `${(d / 365).toFixed(1)} 年後`;
    [
      { q: 0, label: "忘記" },
      { q: 3, label: "困難" },
      { q: 4, label: "普通" },
      { q: 5, label: "簡單" },
    ].map(g => ({ ...g, hint: ivl ? when(ivl[g.q]) : "練習・不影響排程" })).forEach(g => {
      const b = el("button");
      b.innerHTML = `<b>${g.label}</b><small>${g.hint}</small>`;
      b.addEventListener("click", () => {
        V.grade(card.id, g.q, { mode: "flip", ms: Date.now() - (R.shownAt || Date.now()) });
        R.done++;
        R.idx++;
        R.revealed = false;
        paintCard();
        refreshPills();
      });
      grades.appendChild(b);
    });
    stage.appendChild(grades);
  }
}

// 空白鍵翻牌、1-4 評分
document.addEventListener("keydown", (e) => {
  // 只有翻卡模式要處理空白鍵與 1–4；其他題型各自處理自己的按鍵
  const reviewing = $("page-review").classList.contains("active") && R.flipActive && R.queue.length;
  if (!reviewing) return;
  if (e.target.matches("input, textarea, select")) return;
  if (document.querySelector("dialog[open]")) return;   // 跟讀視窗開著時不要誤觸評分
  if (e.code === "Space") { e.preventDefault(); if (!R.revealed) { R.revealed = true; paintCard(); } }
  if (R.revealed && /^[1-4]$/.test(e.key)) {
    const btns = document.querySelectorAll(".grade-row button");
    const b = btns[Number(e.key) - 1];
    if (b) b.click();
  }
});

/* =========================================================================
   紀錄
   ========================================================================= */

/** 儲存空間：存在哪裡、用了多少、還剩多少 */
async function renderStorage() {
  const box = $("storageInfo");
  if (!box) return;
  const u = await Store.usage();
  const mb = (b) => b == null ? "—" : b < 1024 * 1024 ? (b / 1024).toFixed(0) + " KB"
    : b < 1024 ** 3 ? (b / 1024 / 1024).toFixed(1) + " MB" : (b / 1024 ** 3).toFixed(1) + " GB";
  const ratio = u.used != null && u.quota ? Math.min(1, u.used / u.quota) : null;
  const idb = u.backend === "indexedDB";
  const counts = `單字 ${Store.vocab().length} 個、對話 ${Store.sessions().length} 場、查詢快取 ${Store.cacheSize()} 筆`;
  box.innerHTML = `
    <div class="si-head"><b>儲存空間</b><span class="muted">${idb ? "瀏覽器資料庫（IndexedDB）" : "localStorage（上限約 5MB）"}</span></div>
    ${ratio != null ? `<div class="si-bar" role="img" aria-label="已使用 ${Math.round(ratio * 100)}%"><span style="width:${Math.max(ratio * 100, 1)}%"></span></div>` : ""}
    <div class="si-text">已用 <b>${mb(u.used)}</b>${u.quota ? `，這台裝置還能用約 <b>${mb(u.quota - (u.used || 0))}</b>` : ""}。${counts}。</div>
    ${idb ? `<div class="si-text muted">${u.persisted ? "✓ 瀏覽器不會自動清除。" : "空間不足時瀏覽器可能清掉網站資料，安裝成 App 通常可避免。"}一般用好幾年都夠。</div>`
          : `<div class="si-text warn">這個瀏覽器無法使用資料庫，可能是無痕模式，只能存約 5MB。${ratio > 0.7 ? "<b>快滿了</b>，請先匯出備份。" : "建議定期匯出備份。"}</div>`}`;
}

/** 一個模型的顯示名稱 */
function modelName(provider, model) {
  const m = modelInfo(provider, model);
  return (m ? m.name : model) + (provider === "groq" ? "（Groq）" : "（Gemini）");
}

/** 已知的每日次數上限：Groq 回應標頭 > 整理過的官方數字 > 不知道 */
function dailyLimit(provider, model) {
  const h = Usage.limitOf(provider, model);
  if (h && h.rpd) return { rpd: h.rpd, remaining: h.remaining, from: "Groq 回報" };
  const m = modelInfo(provider, model);
  return m && m.rpd ? { rpd: m.rpd, from: "官方免費額度" } : null;
}

/** 「紀錄」頁的 AI 用量：今天每個模型用了多少、最近 7 天、備援切換幾次 */
function renderUsage() {
  const box = $("aiUsage");
  if (!box) return;
  const rows = Usage.today();
  const days = Usage.lastDays(7);
  const fmt = (n) => n >= 10000 ? (n / 1000).toFixed(0) + "K" : n >= 1000 ? (n / 1000).toFixed(1) + "K" : String(n);
  const maxReq = Math.max(1, ...rows.map(r => r.req));
  const list = rows.length ? rows.map(r => {
    const lim = dailyLimit(r.provider, r.model);
    const by = Object.entries(r.by || {}).map(([k, v]) => `${Usage.PURPOSE[k] || k} ${v}`).join("・");
    const pct = lim ? r.req / lim.rpd : null;
    return `<div class="au-row">
      <div class="au-name"><b>${esc(modelName(r.provider, r.model))}</b>
        ${r.backup ? `<span class="au-tag">備援接手 ${r.backup} 次</span>` : ""}</div>
      <div class="au-bar" data-tip="${esc(lim ? `今天 ${r.req} 次／每天上限 ${lim.rpd} 次（${lim.from}）` : `今天 ${r.req} 次（每日上限不明）`)}" tabindex="0">
        <span style="width:${Math.max(2, (lim ? Math.min(1, pct) : r.req / maxReq) * 100)}%" class="${pct > 0.8 ? "hot" : ""}"></span></div>
      <div class="au-meta">
        <span>${r.req} 次${lim ? ` / ${lim.rpd}` : ""}</span>
        <span>${fmt(r.tok)} token</span>
        ${r.fail ? `<span class="au-fail" title="${esc(r.lastFail || "")}">失敗 ${r.fail}${r.lastFail ? `（${esc(r.lastFail)}）` : ""}</span>` : ""}
        ${by ? `<span class="muted">${esc(by)}</span>` : ""}
        ${lim && lim.remaining != null ? `<span class="muted">剩 ${lim.remaining} 次</span>` : ""}
      </div></div>`;
  }).join("") : `<p class="muted note">今天還沒有用到 AI。</p>`;

  const dmax = Math.max(1, ...days.map(d => d.req));
  const week = days.some(d => d.req) ? `
    <div class="au-sub">最近 7 天的 AI 呼叫次數</div>
    <div class="vb au-week">${days.map(d => `
      <div class="vb-col" data-tip="${esc(`${d.label}：${d.req} 次、${fmt(d.tok)} token${d.fail ? `、失敗 ${d.fail} 次` : ""}${d.backup ? `、備援接手 ${d.backup} 次` : ""}`)}" tabindex="0">
        <span class="vb-val">${d.req || ""}</span>
        <span class="vb-bar" style="${d.req ? `height:${d.req / dmax * 100}%` : "height:0;min-height:0"}"></span>
        <span class="vb-label">${esc(d.label)}</span></div>`).join("")}</div>
    <details class="dv-table"><summary>看數字</summary><table><thead><tr><th>日期</th><th>次數</th><th>token</th><th>失敗</th><th>備援</th></tr></thead>
      <tbody>${days.map(d => `<tr><td>${d.key}</td><td>${d.req}</td><td>${d.tok}</td><td>${d.fail}</td><td>${d.backup}</td></tr>`).join("")}</tbody></table></details>` : "";

  box.innerHTML = `<p class="note" style="margin-top:0">只計算這個瀏覽器送出的請求。token 以供應商回報為準，沒有回報時用估計值。
    每日上限優先用 Groq 回報的數字，其次是官方免費額度。</p>
    <div class="au-list">${list}</div>${week}`;
  Insights.attachTips(box);
}

/* ---------- 紀錄頁的小分頁（總覽／單字／口說／資料） ---------- */
const STATS_SECS = ["overview", "vocab", "speak", "data"];
let statsSec = (() => { try { const v = localStorage.getItem("englishtalk.statsSec"); return STATS_SECS.includes(v) ? v : "overview"; } catch (e) { return "overview"; } })();
function showStatsSec(sec) {
  statsSec = STATS_SECS.includes(sec) ? sec : "overview";
  try { localStorage.setItem("englishtalk.statsSec", statsSec); } catch (e) {}
  $("page-stats").dataset.sec = statsSec;
  $("statsTabs").querySelectorAll("button").forEach(b => b.setAttribute("aria-selected", String(b.dataset.sec === statsSec)));
}
$("statsTabs").querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
  showStatsSec(b.dataset.sec);
  $("page-stats").querySelector(".scroll").scrollTop = 0;
}));

function renderStats() {
  renderStorage();
  renderSync();
  // 每日新聞的閱讀統計（讀過才顯示）
  const ns = newsStats();
  $("newsStatsCard").hidden = !ns.total;
  if (ns.total) $("newsStatsBody").innerHTML = `
    <div class="tiles compact">
      <div class="tile"><div class="t-label">連續閱讀</div><div class="t-value">${ns.streak}<span style="font-size:13px"> 天</span></div></div>
      <div class="tile"><div class="t-label">讀過</div><div class="t-value">${ns.total}<span style="font-size:13px"> 篇</span></div></div>
      <div class="tile"><div class="t-label">測驗答對率</div><div class="t-value">${ns.rate == null ? "—" : Math.round(ns.rate * 100) + "%"}</div></div>
      <div class="tile"><div class="t-label">做過測驗</div><div class="t-value">${ns.quizzes}<span style="font-size:13px"> 次</span></div></div>
    </div>`;
  renderUsage();
  const t = Stats.totals();
  const w = Stats.thisWeek();
  const s = Stats.streak();
  const c = V.counts();

  $("statTiles").innerHTML = `
    <div class="tile"><div class="t-label">連續練習</div><div class="t-value">${s}<span style="font-size:15px"> 天</span></div>
      <div class="t-sub">今天練習就 +1</div></div>
    <div class="tile"><div class="t-label">本週練習</div><div class="t-value">${Stats.fmtDuration(w.seconds)}</div>
      <div class="t-sub">開口 ${w.userWords} 個字</div></div>
    <div class="tile"><div class="t-label">累計練習</div><div class="t-value">${Stats.fmtDuration(t.seconds)}</div>
      <div class="t-sub">${t.days} 天、${t.sessions} 場對話</div></div>
    <div class="tile"><div class="t-label">說得出的單字</div><div class="t-value">${c.spoken}<span style="font-size:15px"> / ${c.total}</span></div>
      <div class="t-sub">本週在對話中用出 ${w.produced} 次</div></div>`;

  renderInsights();

  const hm = $("heatmap");
  hm.innerHTML = "";
  hm.appendChild(Stats.renderHeatmap(26));

  const dt = $("dailyTable");
  dt.innerHTML = "";
  dt.appendChild(Stats.renderHeatmapTable(14));
  showStatsSec(statsSec);

  const box = $("sessionList");
  box.innerHTML = "";
  const list = Store.sessions().slice().reverse().slice(0, 30);
  if (!list.length) {
    box.appendChild(makeEmpty("還沒有對話紀錄", "到「對話」聊幾句，結束後會存在這裡。"));
    return;
  }
  for (const sess of list) {
    const d = el("details", "session-item");
    const sum = el("summary");
    const dt2 = new Date(sess.start);
    sum.appendChild(el("span", "s-date", dt2.toLocaleString("zh-TW", {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
    })));
    sum.appendChild(el("span", "tag", sess.turns + " 回合"));
    sum.appendChild(el("span", "tag", sess.userWords + " 字"));
    const mins = Math.max(1, Math.round((sess.end - sess.start) / 60000));
    sum.appendChild(el("span", "tag", mins + " 分鐘"));
    d.appendChild(sum);

    const body = el("div", "s-body");
    for (const m of sess.messages) {
      const line = el("div", "s-line");
      line.appendChild(el("b", null, m.role === "user" ? "你" : "AI"));
      line.appendChild(document.createTextNode(m.content));
      if (m.role === "user" && m.fix && !m.fix.ok) Grammar.renderFix(line, m.content, m.fix);
      body.appendChild(line);
    }
    d.appendChild(body);
    box.appendChild(d);
  }
}

/* ---------- 個人分析 ---------- */

function renderInsights() {
  const data = Insights.compute();
  Insights.render($("insights"), data, async (act, btn) => {
    const go = (cards, mode) => {
      if (!cards.length) { toast("目前沒有可以練的字"); return; }
      showTab("review");
      startReviewRound(cards, mode);
    };
    const sample = (arr, n) => arr.slice().sort(() => Math.random() - .5).slice(0, n);
    if (act === "mixed") go(V.due("").slice(0, 15), "mixed");
    if (act === "produce-gap") go(sample(data.passiveGap, 15), "mixed");
    if (act === "leeches") go(data.leeches, "mixed");
    if (act === "spell") {
      const due = V.due("");
      go(due.length ? due : sample(Store.vocab().filter(v => v.zh), 15), "spell");
    }
    if (act === "freq") {
      Store.settings().vocabFrequency = 0.75;
      Store.save();
      toast("已把對話中的單字頻率調到「常常」");
    }
    if (act === "coach") {
      const s = Store.settings();
      if (!(s.provider === "groq" ? s.groqKey : s.geminiKey)) { toast("請先到設定填 API 金鑰"); return; }
      btn.disabled = true;
      btn.textContent = "產生中…";
      const body = $("insights").querySelector(".coach-body");
      try {
        const cached = !!Store.load().coach[Insights.weekKey()];
        const text = await Insights.coachReport(data, cached);
        body.textContent = text;
        btn.textContent = "重新產生";
      } catch (e) {
        body.textContent = "產生失敗：" + e.message;
        btn.textContent = "再試一次";
      } finally {
        btn.disabled = false;
      }
    }
  });
}

/* ---------- 備份 ---------- */

function download(text, filename, mime) {
  const blob = new Blob([text], { type: mime || "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

$("btnExportAll").addEventListener("click", () => {
  download(Store.exportJSON(), "englishtalk-backup-" + Store.todayKey() + ".json");
  toast("已匯出備份（不含金鑰）");
});

$("btnImportAll").addEventListener("click", () => $("importFile").click());

$("importFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const text = await f.text();
    const r = Store.importJSON(text, "merge");
    toast(`匯入完成：新增 ${r.vocab} 個單字、${r.sessions} 場對話`);
    refreshPills();
    renderStats();
  } catch (err) {
    toast("匯入失敗：" + err.message, 4000);
  }
  e.target.value = "";
});

$("btnWipe").addEventListener("click", async () => {
  const cloud = Sync.status.user ? "\n\n只清除這台裝置，雲端資料會保留，並登出雲端同步。" : "";
  if (!confirm("將刪除單字本、對話紀錄、統計和金鑰設定，無法復原。確定嗎？" + cloud)) return;
  // 先登出、忘掉同步紀錄：不然清空後的本機會被當成「全部刪掉」同步到雲端
  await Sync.forget();
  await Store.wipe();
  location.reload();
});

/* =========================================================================
   雲端同步（Firebase）
   ========================================================================= */

function agoText(t) {
  if (!t) return "";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 10) return "剛剛";
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  return new Date(t).toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const SYNC_TEXT = {
  idle: (st) => `✓ 已同步・${agoText(st.lastSync)}`,
  syncing: () => "同步中…",
  offline: () => "離線中，連上網路後會同步",
  error: (st) => `⚠ 同步失敗：${st.error}`,
  off: () => "",
};

/** 紀錄頁的雲端同步卡片＋右上角的小雲朵 */
function renderSync() {
  const st = Sync.status;
  $("syncCard").hidden = !st.configured;
  const badge = $("badgeSync");
  badge.hidden = !st.user;
  badge.className = "badge sync-badge" + (st.state === "error" ? " warn" : st.state === "idle" ? " on" : "");
  badge.textContent = st.state === "syncing" ? "☁︎ …" : st.state === "error" ? "☁︎ !" : st.state === "offline" ? "☁︎ ✕" : "☁︎";
  badge.title = "雲端同步：" + (SYNC_TEXT[st.state] || SYNC_TEXT.off)(st);
  $("statsLede").textContent = st.user
    ? "資料存在這台裝置，並同步到你 Google 帳號的雲端。"
    : "資料都存在這台裝置的瀏覽器裡，不會上傳。";
  if (!st.configured) return;

  const box = $("syncBox");
  if (!st.user) {
    box.innerHTML = `
      <p class="note" style="margin-top:0">用 Google 帳號登入後，單字本、複習進度、對話紀錄和設定會存到雲端。
        換裝置登入同一帳號就能接著用。不登入也能使用，資料只存在這台裝置。</p>
      <p class="note">雲端資料存在本站的 Firebase 專案。其他使用者讀不到你的資料，但網站管理者技術上看得到單字本與對話紀錄。
        API 金鑰不會以明文上傳，同步前會用你設的同步密碼加密。</p>
      <div class="row"><button class="btn primary" type="button" id="btnSyncIn" ${st.loading ? "disabled" : ""}>
        ${st.loading ? "載入中…" : "用 Google 登入"}</button></div>
      ${st.state === "error" ? `<p class="note sync-err">${esc(st.error)}</p>` : ""}`;
    $("btnSyncIn").addEventListener("click", syncSignIn);
    return;
  }
  const s = Store.settings();
  box.innerHTML = `
    <div class="sync-user">
      ${st.user.photo ? `<img src="${esc(st.user.photo)}" alt="" referrerpolicy="no-referrer">` : `<span class="sync-av">${esc((st.user.name || st.user.email || "?")[0])}</span>`}
      <div><b>${esc(st.user.name || st.user.email)}</b><small>${esc(st.user.name ? st.user.email : "")}</small></div>
    </div>
    <p class="note sync-state ${st.state}" style="margin:10px 0 0">${esc((SYNC_TEXT[st.state] || SYNC_TEXT.off)(st))}</p>
    ${vaultHTML(st.vault)}
    <p class="note" style="margin-top:12px">其他使用者讀不到你的資料。網站管理者技術上看得到單字本與對話紀錄，看不到加密的 API 金鑰。</p>
    <div class="row" style="margin-top:12px">
      <button class="btn" type="button" id="btnSyncNow" ${st.state === "syncing" ? "disabled" : ""}>立即同步</button>
      <div class="spacer"></div>
      <button class="btn ghost" type="button" id="btnSyncOut">登出</button>
    </div>`;
  $("btnSyncNow").addEventListener("click", () => Sync.syncNow());
  $("btnSyncOut").addEventListener("click", async () => {
    if (!confirm("登出雲端同步？這台裝置的資料會保留，下次登入時合併。")) return;
    await Sync.signOut();
    toast("已登出雲端同步");
  });
  box.querySelectorAll("[data-vault]").forEach(b => b.addEventListener("click", () => vaultAction(b.dataset.vault)));
}

/* ---------- API 金鑰同步（端對端加密） ---------- */

function vaultHTML(state) {
  if (state === "unsupported") {
    return `<div class="vault"><b>🔐 API 金鑰同步</b><p class="note">這個瀏覽器無法加密（需要 https），金鑰不會同步。</p></div>`;
  }
  if (state === "off") {
    return `<div class="vault"><b>🔐 API 金鑰同步：關閉</b>
      <p class="note">金鑰只存在這台裝置，換裝置要重新貼上。開啟後，金鑰會在瀏覽器裡用你的同步密碼加密再上傳，
        網站管理者也無法解開。新裝置輸入同一組密碼即可取回。</p>
      <button class="btn sm" type="button" data-vault="enable">設定同步密碼並開啟</button></div>`;
  }
  if (state === "locked") {
    return `<div class="vault locked"><b>🔒 雲端有加密的 API 金鑰</b>
      <p class="note">輸入在其他裝置設定的同步密碼，取回金鑰。</p>
      <div class="row"><button class="btn sm primary" type="button" data-vault="unlock">輸入同步密碼</button>
        <button class="btn sm ghost" type="button" data-vault="reset">忘記密碼？</button>
        <div class="spacer"></div><button class="btn sm ghost" type="button" data-vault="disable">關閉金鑰同步</button></div></div>`;
  }
  return `<div class="vault on"><b>🔐 API 金鑰同步：開啟（端對端加密）</b>
    <p class="note">金鑰以你的同步密碼加密後上傳，網站管理者無法解開。每台裝置都要輸入同一組密碼才能取回。</p>
    <div class="row"><button class="btn sm" type="button" data-vault="reset">更改同步密碼</button>
      <div class="spacer"></div><button class="btn sm ghost" type="button" data-vault="disable">關閉金鑰同步</button></div></div>`;
}

async function vaultAction(act) {
  if (act === "disable") {
    if (!confirm("關閉金鑰同步？雲端的加密金鑰會刪除，各裝置上的金鑰會保留。")) return;
    await Sync.disableKeySync();
    toast("已關閉金鑰同步");
    return;
  }
  if (act === "unlock") return openVaultDialog("unlock");
  if (act === "reset") {
    if (Sync.status.vault === "locked" && !confirm("重設後會用這台裝置的金鑰重新加密，取代雲端的舊資料。其他裝置要輸入新密碼。繼續嗎？")) return;
    return openVaultDialog("set", true);
  }
  return openVaultDialog("set");
}

let dlgVault = null;
function openVaultDialog(mode, isReset = false) {
  if (!dlgVault) {
    dlgVault = document.createElement("dialog");
    dlgVault.className = "modal vault-dlg";
    document.body.appendChild(dlgVault);
  }
  const set = mode === "set";
  const s = Store.settings();
  const noKey = set && !s.geminiKey && !s.groqKey;
  dlgVault.innerHTML = `
    <form method="dialog">
      <div class="m-head"><h2>${set ? (isReset ? "設定新的同步密碼" : "設定同步密碼") : "輸入同步密碼"}</h2>
        <p class="note" style="margin:0">${set
          ? "這組密碼只在你的瀏覽器裡加密 API 金鑰，不會上傳。<b>忘記密碼就無法解開</b>，只能重設，並在每台裝置重新輸入。"
          : "輸入你在其他裝置設定的同步密碼。"}</p></div>
      <div class="m-body">
        ${noKey ? `<p class="note sync-err">這台裝置還沒有 API 金鑰，加密後會是空的。請先到設定貼上金鑰。</p>` : ""}
        <label class="field" for="vPass">同步密碼</label>
        <input type="password" id="vPass" autocomplete="${set ? "new-password" : "current-password"}" minlength="8" required>
        ${set ? `<label class="field" for="vPass2">再輸入一次</label>
        <input type="password" id="vPass2" autocomplete="new-password" minlength="8" required>
        <div class="note">至少 8 個字元。建議別用 Google 密碼。</div>` : ""}
        <p class="note vault-msg" aria-live="polite"></p>
      </div>
      <div class="m-foot">
        <button class="btn ghost" type="button" data-x>取消</button>
        <button class="btn primary" type="submit">${set ? "加密並上傳" : "解鎖"}</button>
      </div>
    </form>`;
  const msg = dlgVault.querySelector(".vault-msg");
  dlgVault.querySelector("[data-x]").addEventListener("click", () => dlgVault.close());
  dlgVault.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p1 = dlgVault.querySelector("#vPass").value;
    const btn = dlgVault.querySelector('button[type="submit"]');
    if (p1.length < 8) { msg.textContent = "密碼至少要 8 個字元。"; return; }
    if (set && p1 !== dlgVault.querySelector("#vPass2").value) { msg.textContent = "兩次密碼不一致。"; return; }
    btn.disabled = true;
    msg.textContent = set ? "加密中…" : "解鎖中…";
    try {
      if (set) {
        await Sync.setKeyPassphrase(p1);
        dlgVault.close();
        toast(isReset ? "已用新密碼重新加密金鑰" : "已開啟金鑰同步（端對端加密）");
      } else if (await Sync.unlockKeys(p1)) {
        dlgVault.close();
        toast("已取回 API 金鑰");
      } else {
        msg.textContent = "密碼錯誤，請再試一次。";
      }
    } catch (err) {
      msg.textContent = "失敗：" + err.message;
    } finally {
      btn.disabled = false;
    }
  });
  dlgVault.showModal();
  dlgVault.querySelector("#vPass").focus();
}

// 新裝置同步完發現雲端有加密金鑰：在引導畫面就直接問密碼，其他時候提示一下
window.addEventListener("sync:locked", () => {
  if (document.getElementById("dlgOnboard")?.open) openVaultDialog("unlock");
  else toast("雲端有加密的 API 金鑰，到「紀錄 → 雲端同步」輸入同步密碼即可取回", 5000);
});

async function syncSignIn() {
  try {
    const ok = await Sync.signIn();
    if (ok) toast("已登入，正在同步…");
  } catch (e) {
    toast("登入失敗：" + e.message, 5000);
  }
}

window.addEventListener("sync:status", renderSync);
// 「已同步・幾分鐘前」每分鐘更新一次
setInterval(() => { if (Sync.status.user && $("page-stats").classList.contains("active")) renderSync(); }, 60000);
$("badgeSync").addEventListener("click", () => {
  showTab("stats");
  showStatsSec("data");
  $("syncCard").scrollIntoView({ behavior: "smooth", block: "center" });
});

// 從雲端拉到別台裝置的變動：重畫畫面
window.addEventListener("sync:pulled", (e) => {
  const r = e.detail;
  refreshPills();
  refreshBadges();
  if ($("page-vocab").classList.contains("active")) renderVocab();
  if ($("page-review").classList.contains("active") && !isQuizActive() && !speakReviewActive()) renderReviewHome();
  if ($("page-stats").classList.contains("active")) renderStats();
  const bits = [];
  if (r.pulledVocab) bits.push(`${r.pulledVocab} 個單字`);
  if (r.pulledSessions) bits.push(`${r.pulledSessions} 場對話`);
  if (r.settingsChanged.length) bits.push("設定");
  if (bits.length) toast(`已從雲端同步：${bits.join("、")}`);
  // 新裝置在引導畫面登入、而且同步到了金鑰 → 引導可以直接結束
  const s = Store.settings();
  if ((s.geminiKey || s.groqKey) && document.getElementById("dlgOnboard")?.open) {
    finishOnboarding();
    refreshBadges();
    toast("已從雲端取回資料和金鑰", 4000);
  }
});

/* =========================================================================
   設定
   ========================================================================= */

const dlg = $("dlgSettings");

/** 設定頁：備援會依什麼順序接手 */
function paintFallbackChain() {
  const s = Store.settings();
  const box = $("fallbackChain");
  if (!$("cfgFallback").checked) { box.textContent = "關閉時，主要 AI 出錯會顯示錯誤訊息。"; return; }
  const chain = LLM.candidates("chat").map(c => modelName(c.provider, c.model));
  const other = s.provider === "groq" ? "Gemini" : "Groq";
  const hasOther = s.provider === "groq" ? !!s.geminiKey : !!s.groqKey;
  box.innerHTML = `備援順序：${chain.map(esc).join(" → ")}。`
    + (hasOther ? "" : `<br>再加一組 <b>${other}</b> 免費金鑰，${s.provider === "groq" ? "Groq" : "Gemini"} 全部無法使用時也能接手。`)
    + `<br>改用備援時對話中會提示，主要 AI 恢復後自動切回。`;
}
$("cfgFallback").addEventListener("change", paintFallbackChain);

// 對話途中換到備援、或切回主要的 AI：在對話裡留一行提示，頂端標章也跟著變
window.addEventListener("llm:route", (e) => {
  const d = e.detail;
  sysMsg(d.backup
    ? `🔁 主要 AI 暫時無法使用（${d.why || "連不上"}），改由 ${d.name} 回答。`
    : `✅ 主要 AI 已恢復，切回 ${d.name}。`);
  refreshBadges();
});

/* ---------- 模型選擇器（下拉選單 + 優缺點說明卡） ---------- */
const pick = {};
for (const [prov, P] of [["gemini", "Gemini"], ["groq", "Groq"]]) {
  pick[prov + "Chat"] = mountPicker({ provider: prov, kind: "chat",
    select: $(`cfg${P}Model`), custom: $(`cfg${P}ModelCustom`), desc: $(`desc${P}Model`) });
  pick[prov + "Tool"] = mountPicker({ provider: prov, kind: "tool",
    select: $(`cfg${P}Tool`), custom: $(`cfg${P}ToolCustom`), desc: $(`desc${P}Tool`),
    chatValue: () => pick[prov + "Chat"].get() });
  // 對話模型換了，「跟對話用同一個」的說明卡也要跟著換
  $(`cfg${P}Model`).addEventListener("change", () => pick[prov + "Tool"].refresh());
  $(`cfg${P}ModelCustom`).addEventListener("input", () => pick[prov + "Tool"].refresh());
}

function openSettings() {
  const s = Store.settings();
  $("appVersion").textContent = "v" + APP_VERSION;
  $("testKeyNote").textContent = "";
  $("cfgProvider").value = s.provider;
  $("cfgGoal").innerHTML = Object.entries(GOALS).map(([k, g]) => `<option value="${k}">${g.icon} ${esc(g.label)} — ${esc(g.hint)}</option>`).join("");
  $("cfgGoal").value = s.goal || "daily";
  $("cfgFallback").checked = s.fallback !== false;
  paintFallbackChain();
  pick.geminiChat.set(s.geminiModel);
  pick.geminiTool.set(s.geminiToolModel || "auto");
  pick.groqChat.set(s.groqModel);
  pick.groqTool.set(s.groqToolModel || "auto");
  $("cfgTTSEngine").value = s.ttsEngine;
  $("cfgEdgeVoice").value = s.edgeVoice;
  $("cfgRate").value = String(s.rate);
  $("cfgLevel").value = s.level;
  $("cfgPersona").value = s.persona;
  $("cfgBarge").value = String(s.bargeSensitivity);
  $("cfgSilence").value = String(s.silenceMs);
  $("cfgVocabFreq").value = String(s.vocabFrequency);
  $("cfgPromoteHeard").checked = !!s.promoteHeard;
  $("cfgAutoFill").checked = s.autoFill !== false;
  $("cfgAnalyzeGaps").checked = !!s.analyzeGaps;
  $("cfgGrammar").value = s.grammarCheck || "live";
  $("cfgScheduler").value = s.scheduler || "fsrs";
  $("cfgRetention").value = String(s.retention || 0.9);
  $("cfgRetention").disabled = $("cfgScheduler").value !== "fsrs";
  $("cacheInfo").textContent = `已快取 ${Store.cacheSize()} 個單字的查詢結果，再查不用 API。`;
  $("cfgGeminiKey").value = "";
  $("cfgGroqKey").value = "";
  setKeyBadge($("stGemini"), !!s.geminiKey);
  setKeyBadge($("stGroq"), !!s.groqKey);
  syncProviderVisibility();
  syncTTSVisibility();
  fillVoiceSelects();
  dlg.showModal();
}

function setKeyBadge(node, on) {
  node.textContent = on ? "已設定" : "未設定";
  node.className = "badge" + (on ? " on" : "");
}

function syncProviderVisibility() {
  const p = $("cfgProvider").value;
  // 只顯示目前選的供應商（每個模型都有說明卡，兩組一起列會太長）；
  // 另一組的金鑰與模型都還保留著，切換供應商就會出現
  $("grpGemini").hidden = p !== "gemini";
  $("grpGroq").hidden = p !== "groq";
}

function syncTTSVisibility() {
  const e = $("cfgTTSEngine").value;
  $("grpBrowserVoice").hidden = e !== "browser";
  $("grpEdgeVoice").hidden = e !== "edge";
}

async function fillVoiceSelects() {
  const s = Store.settings();
  const edgeSel = $("cfgEdgeVoice");
  edgeSel.innerHTML = "";
  TTS.EDGE_VOICES.forEach(v => {
    const o = el("option", null, v.label);
    o.value = v.id;
    edgeSel.appendChild(o);
  });
  edgeSel.value = s.edgeVoice;

  const voices = await TTS.loadVoices();
  const bSel = $("cfgBrowserVoice");
  bSel.innerHTML = "";
  if (!voices.length) {
    bSel.appendChild(el("option", null, "（這個瀏覽器沒有英文語音）"));
  } else {
    voices.forEach(v => {
      const neural = /natural|online|google/i.test(v.name);
      const o = el("option", null, (neural ? "★ " : "") + v.name + "（" + v.lang + "）");
      o.value = v.name;
      bSel.appendChild(o);
    });
    bSel.value = s.browserVoice || voices[0].name;
  }
}

$("cfgProvider").addEventListener("change", syncProviderVisibility);
$("cfgTTSEngine").addEventListener("change", syncTTSVisibility);
$("btnSettings").addEventListener("click", openSettings);
$("btnCloseSettings").addEventListener("click", () => dlg.close());

$("btnSaveSettings").addEventListener("click", () => {
  const s = Store.settings();
  s.provider = $("cfgProvider").value;
  if ($("cfgGeminiKey").value.trim()) s.geminiKey = $("cfgGeminiKey").value.trim();
  if ($("cfgGroqKey").value.trim()) s.groqKey = $("cfgGroqKey").value.trim();
  s.fallback = $("cfgFallback").checked;
  // 換目標：角色是預設的（沒自己改過）才跟著換
  const newGoal = $("cfgGoal").value;
  const typedPersona = $("cfgPersona").value.trim();
  const presets = Object.values(GOALS).map(g => g.persona);
  if (newGoal !== (s.goal || "daily") && (!typedPersona || presets.includes(typedPersona))) {
    $("cfgPersona").value = GOALS[newGoal].persona;
  }
  s.goal = newGoal;
  s.geminiModel = pick.geminiChat.get() || s.geminiModel;
  s.groqModel = pick.groqChat.get() || s.groqModel;
  s.geminiToolModel = pick.geminiTool.get() || "auto";
  s.groqToolModel = pick.groqTool.get() || "auto";
  LLM.resetModelFallback();          // 換了模型就重新試一次，不沿用上次「不能用」的紀錄
  refreshBadges();
  s.ttsEngine = $("cfgTTSEngine").value;
  s.browserVoice = $("cfgBrowserVoice").value || "";
  s.edgeVoice = $("cfgEdgeVoice").value;
  s.rate = Number($("cfgRate").value);
  s.level = $("cfgLevel").value;
  s.persona = $("cfgPersona").value.trim() || s.persona;
  s.bargeSensitivity = Number($("cfgBarge").value);
  s.silenceMs = Number($("cfgSilence").value);
  s.vocabFrequency = Number($("cfgVocabFreq").value);
  s.promoteHeard = $("cfgPromoteHeard").checked;
  s.autoFill = $("cfgAutoFill").checked;
  s.analyzeGaps = $("cfgAnalyzeGaps").checked;
  s.grammarCheck = $("cfgGrammar").value;
  const schedChanged = s.scheduler !== $("cfgScheduler").value
    || Number(s.retention) !== Number($("cfgRetention").value);
  s.scheduler = $("cfgScheduler").value;
  s.retention = Number($("cfgRetention").value);
  Store.save(true);
  if (schedChanged) {
    const n = V.rescheduleAll();
    if (n) setTimeout(() => toast(`已重排 ${n} 個字的複習日`), 2700);
    refreshPills();
  }

  TTS.resetEdge();
  if (C.listener) C.listener.configure({
    silenceMs: s.silenceMs, bargeSensitivity: s.bargeSensitivity,
  });
  refreshBadges();
  dlg.close();
  toast("設定已儲存");
});

// 目標記憶率只對 FSRS 有意義
$("cfgScheduler").addEventListener("change", () => {
  $("cfgRetention").disabled = $("cfgScheduler").value !== "fsrs";
});

/* ---------- 模型清單 ---------- */

async function fetchModelsInto(provider) {
  const isGroq = provider === "groq";
  const note = $(isGroq ? "noteGroq" : "noteGemini");

  // 先把畫面上輸入的金鑰暫存起來，讓查詢可以立刻用新金鑰
  const s = Store.settings();
  const typed = $(isGroq ? "cfgGroqKey" : "cfgGeminiKey").value.trim();
  const backup = isGroq ? s.groqKey : s.geminiKey;
  if (typed) { if (isGroq) s.groqKey = typed; else s.geminiKey = typed; }

  note.textContent = "查詢中…";
  try {
    const models = await LLM.listModels(provider);
    pick[provider + "Chat"].addFetched(models);
    pick[provider + "Tool"].addFetched(models);
    note.textContent = `你的帳號可用 ${models.length} 個模型，清單外的已加到選單最下方。`;
  } catch (e) {
    note.textContent = "查詢失敗：" + e.message;
  } finally {
    if (typed) { if (isGroq) s.groqKey = backup; else s.geminiKey = backup; }
  }
}

/* ---------- 測試連線：貼完金鑰馬上知道能不能用，不用等到開始對話才發現 ---------- */

$("btnTestKey").addEventListener("click", async () => {
  const note = $("testKeyNote");
  const s = Store.settings();
  const provider = $("cfgProvider").value;
  const isGroq = provider === "groq";
  const typed = $(isGroq ? "cfgGroqKey" : "cfgGeminiKey").value.trim();
  const model = pick[provider + "Chat"].get();

  // 暫時套用畫面上的值來測，測完還原；真正存檔要按「儲存」
  const backup = { provider: s.provider, groqKey: s.groqKey, geminiKey: s.geminiKey,
                   groqModel: s.groqModel, geminiModel: s.geminiModel };
  s.provider = provider;
  if (typed) { if (isGroq) s.groqKey = typed; else s.geminiKey = typed; }
  if (model) { if (isGroq) s.groqModel = model; else s.geminiModel = model; }

  if (!(isGroq ? s.groqKey : s.geminiKey)) {
    Object.assign(s, backup);
    note.textContent = "請先貼上金鑰。";
    return;
  }
  const btn = $("btnTestKey");
  btn.disabled = true;
  note.textContent = "測試中…";
  try {
    const t0 = performance.now();
    await LLM.complete("Reply with the single word OK.", { maxTokens: 10, kind: "chat", noFailover: true });
    const ms = Math.round(performance.now() - t0);
    note.textContent = `✅ 連線成功，回應 ${ms} 毫秒。記得按「儲存」。`;
  } catch (e) {
    note.textContent = "❌ " + e.message;
  } finally {
    Object.assign(s, backup);
    btn.disabled = false;
  }
});

$("lnkOnboard").addEventListener("click", (e) => {
  e.preventDefault();
  $("dlgSettings").close();
  openOnboarding(0);
});
$("lnkWhatsNew").addEventListener("click", (e) => {
  e.preventDefault();
  dlg.close();
  openWhatsNew();
});

$("btnFetchGemini").addEventListener("click", () => fetchModelsInto("gemini"));
$("btnFetchGroq").addEventListener("click", () => fetchModelsInto("groq"));

/* =========================================================================
   啟動
   ========================================================================= */

(function init() {
  Store.load();
  try {
    const th = localStorage.getItem("englishtalk.theme");
    if (th && th !== "auto") document.documentElement.setAttribute("data-theme", th);
  } catch (e) {}

  refreshBadges();
  refreshPills();
  renderSync();
  setState("idle");

  if (!isSupported()) {
    sysMsg("這個瀏覽器不支援語音辨識，請改用 Chrome 或 Edge，或在下方打字練習。");
  }

  const s = Store.settings();
  const hasAnyKey = !!(s.geminiKey || s.groqKey);
  renderWelcome();

  // 新功能介紹：老使用者第一次打開新版本才會看到；全新使用者直接去設定金鑰
  initWhatsNew({ go: (tab) => (tab === "settings" ? openSettings() : tab === "onboard" ? openOnboarding(0) : showTab(tab)) });   // 「試試看」會切到對應的分頁或打開設定
  const returning = hasAnyKey || Store.vocab().length > 0 || Store.sessions().length > 0;
  initOnboarding({
    onFinish: () => {
      refreshBadges();
      const w = chatInner.querySelector(".welcome");
      if (w) { w.remove(); renderWelcome(); }
    },
    startChat: () => { showTab("chat"); removeWelcome(); startChat(); },
    openAdd: () => { showTab("vocab"); openAddDialog(); },
    openPacks: () => { showTab("vocab"); openPacks(); },
    cloud: Sync.configured(),
    signIn: syncSignIn,
  });
  const shown = maybeShowWhatsNew(returning);
  if (!shown && needsOnboarding()) setTimeout(() => openOnboarding(0), 300);

  // 每日新聞：有今天還沒讀的就在分頁上標「新」
  const refreshNewsPill = () => newsUnread().then(u => { $("pillNews").hidden = !u; });
  initNews({
    root: $("newsRoot"),
    toast,
    onVocabChanged: () => { refreshPills(); refreshNewsPill(); },
    // 讀完跟 AI 聊這則新聞：開一場新的對話
    chatAbout: (topic) => {
      if (C.running) { toast("請先結束目前的對話"); showTab("chat"); return; }
      C.history = [];
      Grammar.reset();
      chatInner.innerHTML = "";
      C.topic = topic;
      showTab("chat");
      sysMsg(`聊今天的新聞：${topic.title}`);
      startChat().then(() => {
        const sess = Stats.currentSession();
        if (sess && !sess.scenario) sess.scenario = "news:" + topic.title;
      });
    },
  });
  refreshNewsPill();

  // 有同字根的字可以合併時，一天提醒一次
  try {
    const mp = V.familyMerges().length;
    if (mp && localStorage.getItem("englishtalk.mergeHint") !== Store.todayKey()) {
      localStorage.setItem("englishtalk.mergeHint", Store.todayKey());
      setTimeout(() => toast(`有 ${mp} 組同字根的字可以合併：單字本 ⋯ → 合併同字根的字`, 5000), 2500);
    }
  } catch (e) {}

  // 打開 8 秒後（畫面穩定、使用者還沒開始講話時）背景補齊
  setTimeout(() => { if (document.visibilityState === "visible") autoFillDaily(); }, 8000);

  // 從桌面捷徑打開（?tab=review 之類）
  const tab = new URLSearchParams(location.search).get("tab");
  if (tab && document.getElementById("page-" + tab)) showTab(tab);

  // 可安裝成 App、離線也能開（只在安全來源註冊：https 或本機）
  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  TTS.loadVoices();
  window.addEventListener("store:error", () => {
    toast("瀏覽器儲存空間不足，資料無法儲存。請到「紀錄」匯出備份，再清理舊資料。", 6000);
  });
})();
