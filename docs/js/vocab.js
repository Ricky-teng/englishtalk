/**
 * vocab.js — 單字本與間隔重複複習
 *
 * 複習排程預設用 FSRS（Anki 現行演算法，見 fsrs.js），也可以在設定切回 SM-2。
 * 兩套狀態每次都同時更新，所以隨時切換都不會讓排程亂掉。
 * 每個單字帶 tag，所以可以照學校課程分組（例如 "B1U3"），複習時只挑那一組。
 *
 * 最關鍵的一點：到期的單字會被塞進對話的系統提示，AI 會在聊天中自然用出來。
 * 「看過 → 在對話裡遇到 → 自己講出來」這個循環，比單純刷卡有效得多。
 */

import { load, save, vocab, uid, todayKey, dayKeyOffset, bumpDaily,
         cacheGet, cacheSet, cacheDrop, roomy } from "./store.js";

// 作答紀錄最多留幾筆（個人分析用）：IndexedDB 空間大可以留很久，退回 localStorage 時少留一點
const logMax = () => (roomy() ? 50000 : 6000);
import { complete, parseJSON } from "./llm.js";
import * as FSRS from "./fsrs.js";

/* ---------- 建立 ---------- */

function blankCard(word, extra = {}) {
  return {
    id: uid(),
    word: word.trim(),
    phonetic: "",
    pos: "",
    zh: "",
    example: "",
    exampleZh: "",
    synonyms: [],     // 近義詞（英文）
    antonyms: [],     // 反義詞（英文）
    // 詞形與詞性變化；undefined 表示還沒查過，[] 表示查過但沒有
    // forms：同一個字的變化形 [{k:"past", w:"decided"}]
    // family：同字根、不同詞性的字 [{w:"decision", pos:"n.", zh:"決定"}]
    tags: [],
    created: Date.now(),
    // --- SM-2 欄位 ---
    ef: 2.5,          // 難易度係數
    interval: 0,      // 目前間隔（天）
    reps: 0,          // 連續答對次數
    lapses: 0,        // 忘記次數
    due: todayKey(),  // 下次複習日期
    lastReview: 0,
    smIvl: 0,         // SM-2 自己的間隔（切換演算法時用）
    // --- FSRS 欄位（第一次複習後才有）---
    // fs：穩定度（天），fd：難度 1–10
    // --- 產出紀錄（跟 SM-2 完全分開的第二條線）---
    // reps 代表「認得」（看卡片答得出來）；produced 代表「說得出來」（對話中自己用出來）。
    // 後者才是真正的學習目標，但它不影響複習排程，只做為另一項指標。
    produced: 0,      // 你在對話中主動說出這個字的次數
    lastProduced: 0,
    heard: 0,         // AI 在對話中用出這個字的次數
    ...extra,
  };
}

export function find(word) {
  const w = String(word || "").trim().toLowerCase();
  return vocab().find(v => v.word.toLowerCase() === w) || null;
}

/* ---------- 同字根不同詞性的字算同一個字（create／creative） ---------- */

// 比較兩個中文意思時不算數的常見字（的、性、化…）
const ZH_STOP = new Set([..."的地得了之性化者人物們一不是有在和與及或等可能會被使對於上下中為所以其"]);
/** 兩個中文意思是不是相關：有共同的詞，或有共同的「實字」（創造／有創意的 都有「創」） */
export function relatedZh(a, b) {
  if (!a || !b) return false;
  if (sameSense(a, b)) return true;
  const A = new Set([...String(a)].filter(ch => /[\u3400-\u9fff]/.test(ch) && !ZH_STOP.has(ch)));
  return [...String(b)].some(ch => A.has(ch));
}

/** 單字本裡哪一張卡的「同字根」清單有這個字、而且意思相關（加新字時用） */
function familyOwner(word, zh) {
  const w = String(word || "").trim().toLowerCase();
  for (const c of vocab()) {
    const f = (c.family || []).find(x => x && x.w && x.w.toLowerCase() === w);
    // 比的是「兩個字本身的意思」：creative（有創意的）跟 create（創造）相關；presentation（簡報）跟 present（出席的）不相關
    if (f && relatedZh(zh || f.zh, c.zh)) return c;
  }
  return null;
}

/** 把 drop 併進 keep：標籤合併、drop 變成 keep 的「同字根」，drop 那張卡刪掉 */
export function mergeCards(keep, drop) {
  if (!keep || !drop || keep === drop) return;
  keep.tags = [...new Set([...(keep.tags || []), ...(drop.tags || [])])];
  const fam = (keep.family || []).filter(x => x && x.w && x.w.toLowerCase() !== drop.word.toLowerCase());
  fam.unshift({ w: drop.word, pos: posShort(drop.pos) || "", zh: String(drop.zh || "").split(/[；;]/)[0].slice(0, 12) });
  keep.family = fam.slice(0, 6);
  keep.produced = Math.max(keep.produced || 0, drop.produced || 0);
  for (const f of ["example", "exampleZh", "phonetic"]) if (!keep[f] && drop[f]) keep[f] = drop[f];
  const list = vocab();
  const i = list.indexOf(drop);
  if (i >= 0) list.splice(i, 1);
  save();
}

/**
 * 找出單字本裡可以合併的同字根字：A 的同字根清單裡有 B，而且兩邊意思相關。
 * 留下複習進度比較多的那張（一樣多就留比較短的字，通常是字根）。意思不一樣的（例如詞性轉換後變成另一個意思）不列。
 * @returns {Array<{keep, drop}>}
 */
export function familyMerges() {
  const out = [], used = new Set();
  const byWord = new Map(vocab().map(v => [v.word.toLowerCase(), v]));
  for (const a of vocab()) {
    for (const f of a.family || []) {
      const b = f && f.w && byWord.get(f.w.toLowerCase());
      if (!b || b === a || used.has(a.id) || used.has(b.id)) continue;
      if (!relatedZh(b.zh || f.zh, a.zh)) continue;   // 兩個字本身的意思不相關（詞性轉換後變成另一個意思）：兩張都留
      const score = (c) => [(c.reps || 0) + (c.produced || 0), -c.word.length];
      const [sa, sb] = [score(a), score(b)];
      const keep = sa[0] !== sb[0] ? (sa[0] > sb[0] ? a : b) : (sa[1] >= sb[1] ? a : b);
      const drop = keep === a ? b : a;
      out.push({ keep, drop });
      used.add(a.id); used.add(b.id);
    }
  }
  return out;
}

/** 新增；已存在就回傳既有那張卡（不重複建立） */
export function add(word, extra = {}) {
  let exists = find(word);
  // 同字根、意思相關的字已經在單字本裡（加 creative 時已經有 create）：併進那張卡，不另外建
  if (!exists) {
    const owner = familyOwner(word, extra.zh);
    if (owner) {
      if (extra.tags) owner.tags = [...new Set([...(owner.tags || []), ...extra.tags])];
      save();
      return { card: owner, isNew: false, mergedInto: owner.word };
    }
    // 反過來：要加的字的同字根清單裡，有單字本已經有的字（加 create 時已經有 creative）
    for (const f of extra.family || []) {
      const c = f && f.w && find(f.w);
      if (c && relatedZh(c.zh, extra.zh || f.zh)) {
        const card = blankCard(word, extra);
        vocab().push(card);
        mergeCards(card, c);       // 新的字當主卡，舊卡的標籤與進度併進來
        card.reps = Math.max(card.reps || 0, c.reps || 0);
        for (const k of ["due", "interval", "lastReview", "ef", "fs", "fd", "lapses", "smIvl", "sk"]) if (c[k] != null) card[k] = c[k];
        save();
        return { card, isNew: false, mergedInto: card.word };
      }
    }
  }
  if (exists) {
    // 補上原本沒有的欄位（例如原本手動加的沒有中文）
    for (const [k, val] of Object.entries(extra)) {
      if (val && !exists[k]) exists[k] = val;
    }
    if (extra.tags) exists.tags = [...new Set([...(exists.tags || []), ...extra.tags])];
    save();
    return { card: exists, isNew: false };
  }
  const card = blankCard(word, extra);
  vocab().push(card);
  save();
  return { card, isNew: true };
}

export function remove(id) {
  const list = vocab();
  const i = list.findIndex(v => v.id === id);
  if (i >= 0) { list.splice(i, 1); save(); }
}

export function update(id, patch) {
  const card = vocab().find(v => v.id === id);
  if (!card) return null;
  Object.assign(card, patch);
  save();
  return card;
}

/* ---------- 查詢單字（用使用者自己的 LLM 金鑰） ---------- */

/** 詞形／詞性變化的規則（單字查詢、批次查詢、補查共用） */
const FORMS_RULES = `Rules for "forms" (inflections of THIS word, same part of speech):
- verb: past, pp (past participle), ing, s3 (third person singular)
- countable noun: plural (omit for uncountable nouns)
- adjective/adverb: comp, sup ONLY if it has -er/-est or irregular forms (never "more x")
- other parts of speech: empty array
- "k" must be one of: past, pp, ing, s3, plural, comp, sup

Rules for "family" (word family: other COMMON words from the same root with a DIFFERENT part of speech):
- at most 4, e.g. decide → decision (n.), decisive (adj.), decisively (adv.)
- "pos" is one of: n. v. adj. adv.
- only real, common words a learner would meet; never invent a word; empty array if none
- do not repeat the word itself or its inflections

Rules for "alt" (OTHER parts of speech of the EXACT SAME spelling, e.g. challenge n. → [{"pos":"v.","zh":"挑戰；質疑"}]):
- only uses a learner would meet in a learner's dictionary; skip rare ones; empty array if none (most words)
- never the same part of speech as above; "pos" is one of: n. v. adj. adv. prep. conj.; at most 3; "zh" 10 characters or fewer`;

const LOOKUP_PROMPT = (word, context) => `You are a bilingual dictionary for a Traditional \
Chinese speaker learning English. Look up the word "${word}".
${context ? `It appeared in this sentence: "${context}"\nExplain the sense used THERE.` : ""}

Return ONLY a JSON object, no markdown fence, with exactly these keys:
{
  "word": "the base/dictionary form of the word",
  "phonetic": "IPA in slashes, e.g. /prəˈnaʊns/",
  "pos": "part of speech in English, e.g. verb",
  "zh": "the meaning in Traditional Chinese, 15 characters or fewer",
  "example": "one short natural English example sentence using the word",
  "exampleZh": "Traditional Chinese translation of that example",
  "synonyms": [{"w": "an English near-synonym", "zh": "其繁體中文意思(10字內)"}],
  "antonyms": [{"w": "an English antonym", "zh": "其繁體中文意思(10字內)"}],
  "forms": [{"k": "past", "w": "decided"}],
  "family": [{"w": "decision", "pos": "n.", "zh": "決定"}],
  "alt": [{"pos": "n.", "zh": "染料"}]
}

Rules for synonyms and antonyms:
- Give AT MOST 3 synonyms and AT MOST 3 antonyms, ordered most useful first.
- They must match the SAME part of speech and the SAME sense as above.
- Prefer words a learner would actually meet, not rare or literary ones.
- If the word genuinely has no antonym (most nouns), return an empty array. Never invent one.

${FORMS_RULES}

Use Traditional Chinese characters only (not Simplified). Keep every field short.`;

/**
 * 查一個單字，回傳可直接存進單字本的物件。
 *
 * 查過的字會永久快取，所以同一個字一輩子只呼叫一次 API。
 * 代價是遇到多義字時，快取可能給的是別的語意 —— 彈窗提供「重查」可以強制更新。
 *
 * @param {boolean} force  true 表示忽略快取重新查詢
 */
export async function lookup(word, context = "", force = false) {
  const key = String(word || "").trim();
  if (!force) {
    // 1. 單字本裡已經有完整資料就直接用，連快取都不用碰
    const card = find(key);
    if (card && card.zh) {
      const hit = cacheGet(key);
      return {
        word: card.word, phonetic: card.phonetic, pos: card.pos, zh: card.zh,
        example: card.example, exampleZh: card.exampleZh,
        synonyms: card.synonyms || [], antonyms: card.antonyms || [],
        forms: card.forms || (hit && hit.forms), family: card.family || (hit && hit.family),
        alt: card.alt || (hit && hit.alt), senses: card.senses,
      };
    }
    // 2. 再看查詢快取
    const hit = cacheGet(key);
    if (hit && hit.zh) {
      return {
        word: hit.word, phonetic: hit.phonetic, pos: hit.pos, zh: hit.zh,
        example: hit.example, exampleZh: hit.exampleZh,
        synonyms: hit.synonyms || [], antonyms: hit.antonyms || [],
        forms: hit.forms, family: hit.family, alt: hit.alt,
      };
    }
  }

  const raw = await complete(LOOKUP_PROMPT(word, context), { json: true, maxTokens: 800 });
  const d = parseJSON(raw);
  const result = {
    word: (d.word || word).trim(),
    phonetic: (d.phonetic || "").trim(),
    pos: (d.pos || "").trim(),
    zh: (d.zh || "").trim(),
    example: (d.example || "").trim(),
    exampleZh: (d.exampleZh || "").trim(),
    synonyms: normRelated(d.synonyms),
    antonyms: normRelated(d.antonyms),
    forms: normForms(d.forms, d.word || word),
    family: normFamily(d.family, d.word || word),
    alt: normAlt(d.alt, d.pos),
  };
  cacheSet(result.word, result);
  if (result.word.toLowerCase() !== key.toLowerCase()) cacheSet(key, result);  // 變化形也記
  return result;
}

/** 讓使用者強制重查（多義字用錯語意時） */
export function forgetLookup(word) { cacheDrop(word); }

/**
 * 把模型回的近義／反義詞正規化成 [{w, zh}]。
 * 模型有時會回純字串陣列、有時回物件，兩種都要吃得下。
 */
export function normRelated(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr.slice(0, 3)) {
    if (typeof item === "string") {
      const w = item.trim();
      if (w) out.push({ w, zh: "" });
    } else if (item && typeof item === "object") {
      const w = String(item.w || item.word || "").trim();
      if (w) out.push({ w, zh: String(item.zh || item.meaning || "").trim() });
    }
  }
  return out;
}

/* ---------- 新增單字用的搜尋：中文或英文都可以，列出所有可能讓你挑 ---------- */

const hasCJK = (t) => /[㐀-鿿]/.test(t);

/**
 * 輸入中文 → 列出可以表達它的英文字（常用的在前，附用法差別）。
 * 輸入英文 → 列出這個字的各個意思／詞性（一個意思一筆）。
 * 結果以查詢字串為鍵永久快取，同樣的查詢不會再花 API。
 * @returns {Promise<{results:Array, cached:boolean, zh:boolean}>}
 */
export async function search(query, { force = false, level = "B1" } = {}) {
  const q = String(query || "").trim();
  if (!q) return { results: [], cached: false, zh: false };
  const zh = hasCJK(q);
  const key = "?" + q.toLowerCase();
  if (!force) {
    const hit = cacheGet(key);
    if (hit && Array.isArray(hit.results) && hit.results.length) return { results: hit.results, cached: true, zh };
  }

  const task = zh
    ? `The user typed Chinese: "${q}". List the English words or short phrases that express it, \
most common first. Include options with DIFFERENT nuance or usage (everyday vs formal, \
physical vs abstract, etc.) so the user can pick the one they mean. At most 6.`
    : `The user typed English: "${q}". List its DISTINCT meanings a learner would meet, most common \
first: one element per meaning or part of speech, all with the same "word". At most 4. \
If it is misspelled, use the intended word. If it has only one common meaning, return one element.`;

  const prompt = `You are a bilingual dictionary for a Traditional Chinese speaker (CEFR ${level}) \
who is adding words to a vocabulary book.
${task}

Return ONLY a JSON array, no markdown fence. Each element:
{"word":"dictionary form","phonetic":"/IPA/","pos":"verb","zh":"繁體中文意思(15字內)",\
"note":"繁體中文一句話：這個選項什麼時候用、跟其他選項差在哪(20字內)",\
"example":"one short natural English sentence for THIS meaning","exampleZh":"例句的繁體中文翻譯",\
"synonyms":[{"w":"near-synonym","zh":"中文"}],"antonyms":[{"w":"antonym","zh":"中文"}],\
"forms":[{"k":"past","w":"decided"}],"family":[{"w":"decision","pos":"n.","zh":"決定"}]}

At most 2 synonyms and 2 antonyms each (same sense; empty array if none, never invent).
${FORMS_RULES}
Traditional Chinese only (never Simplified). Keep every field short.`;

  const raw = await complete(prompt, { maxTokens: 3500, geminiJson: true });
  const arr = parseJSON(raw);
  if (!Array.isArray(arr)) throw new Error("模型沒有回傳清單");
  const results = arr.slice(0, 6).map(d => ({
    word: String(d.word || "").trim(),
    phonetic: String(d.phonetic || "").trim(),
    pos: String(d.pos || "").trim(),
    zh: String(d.zh || "").trim(),
    note: String(d.note || "").trim(),
    example: String(d.example || "").trim(),
    exampleZh: String(d.exampleZh || "").trim(),
    synonyms: normRelated(d.synonyms).slice(0, 2),
    antonyms: normRelated(d.antonyms).slice(0, 2),
    forms: normForms(d.forms, d.word),
    family: normFamily(d.family, d.word),
    alt: normAlt(d.alt, d.pos),
  })).filter(r => /^[A-Za-z]/.test(r.word) && r.zh);
  if (results.length) {
    cacheSet(key, { results });
    // 順便當作單字查詢的快取（只在還沒查過時），之後點這個字就不用再查
    for (const r of results) {
      if (!cacheGet(r.word)) { const { note, ...card } = r; cacheSet(r.word, card); }
    }
  }
  return { results, cached: false, zh };
}

/* ---------- 一個字、多個意思 ---------- */
// 同一個英文字只會有一張卡；不同意思存在 card.senses：[{pos, zh, example, exampleZh}]
// card.zh / card.pos 是所有意思合起來的版本（銀行；河岸），測驗、複習、匯出都照舊用它。

const zhKeys = (t) => String(t || "").replace(/[（(][^)）]*[)）]/g, "")
  .split(/[\s、，,；;／/]+/).map(x => x.trim()).filter(Boolean);

/** 兩個中文意思是不是同一個（有任何一個詞重疊就算；括號裡的補充說明不算） */
export function sameSense(a, b) {
  const A = new Set(zhKeys(a));
  return zhKeys(b).some(k => A.has(k));
}

/** 這張卡的所有意思；舊卡沒有 senses 就把 zh 當成唯一的意思 */
export function sensesOf(card) {
  if (!card) return [];
  if (Array.isArray(card.senses) && card.senses.length) return card.senses;
  return card.zh ? [{ pos: card.pos || "", zh: card.zh, example: card.example || "", exampleZh: card.exampleZh || "" }] : [];
}

/** 把多個意思合成卡片上的 zh / pos */
export function joinSenses(senses) {
  return {
    zh: senses.map(x => x.zh).filter(Boolean).join("；"),
    pos: [...new Set(senses.map(x => posShort(x.pos)).filter(Boolean))].join(" / "),
  };
}

/**
 * 查詢結果依英文字分組：bank（銀行）、bank（河岸）→ 一組 bank，底下兩個意思。
 * 詞形、詞性變化、音標取第一個意思的（同一個字本來就一樣）。
 */
export function groupResults(results) {
  const groups = [];
  for (const r of results || []) {
    const k = r.word.toLowerCase();
    let g = groups.find(x => x.word.toLowerCase() === k);
    if (!g) {
      g = { word: r.word, phonetic: r.phonetic, forms: r.forms, family: r.family, alt: r.alt,
            synonyms: r.synonyms, antonyms: r.antonyms, senses: [] };
      groups.push(g);
    }
    if (g.senses.some(x => sameSense(x.zh, r.zh) && posShort(x.pos) === posShort(r.pos))) continue;
    g.senses.push({ pos: r.pos, zh: r.zh, note: r.note || "", example: r.example, exampleZh: r.exampleZh,
                    synonyms: r.synonyms || [], antonyms: r.antonyms || [] });
  }
  return groups;
}

/**
 * 把一組（同一個字）裡勾選的意思加進單字本：沒有這個字就新增一張卡，有就把新意思併進去。
 * @returns {{card, added:number, isNew:boolean}}
 */
export function addSenses(group, picked, tags = []) {
  const clean = picked.map(({ note, synonyms, antonyms, ...x }) => x);
  const ex = find(group.word);
  if (!ex) {
    const first = picked[0] || {};
    const j = joinSenses(clean);
    const { card } = add(group.word, {
      phonetic: group.phonetic || "", pos: j.pos, zh: j.zh,
      example: first.example || "", exampleZh: first.exampleZh || "",
      synonyms: first.synonyms && first.synonyms.length ? first.synonyms : (group.synonyms || []),
      antonyms: first.antonyms && first.antonyms.length ? first.antonyms : (group.antonyms || []),
      ...(Array.isArray(group.family) ? { forms: group.forms || [], family: group.family } : {}),
      ...(Array.isArray(group.alt) ? { alt: group.alt } : {}),
      senses: clean.length > 1 ? clean : undefined,
      tags,
    });
    if (!card.senses) delete card.senses;
    return { card, added: clean.length, isNew: true };
  }
  const have = sensesOf(ex);
  const fresh = clean.filter(x => !have.some(h => sameSense(h.zh, x.zh)));
  const all = [...have, ...fresh];
  const j = joinSenses(all);
  ex.senses = all.length > 1 ? all : undefined;
  if (!ex.senses) delete ex.senses;
  ex.zh = j.zh;
  ex.pos = j.pos || ex.pos;
  if (!ex.example && all[0]) { ex.example = all[0].example || ""; ex.exampleZh = all[0].exampleZh || ""; }
  if (!ex.phonetic && group.phonetic) ex.phonetic = group.phonetic;
  if (!Array.isArray(ex.family) && Array.isArray(group.family)) { ex.forms = group.forms || []; ex.family = group.family; }
  ex.tags = [...new Set([...(ex.tags || []), ...tags])];
  save();
  return { card: ex, added: fresh.length, isNew: false };
}

/* ---------- 詞形與詞性變化 ---------- */

export const FORM_LABELS = { past: "過去式", pp: "過去分詞", ing: "現在分詞", s3: "第三人稱",
                             plural: "複數", comp: "比較級", sup: "最高級" };
const FORM_ORDER = Object.keys(FORM_LABELS);

/** 正規化成 [{k, w}]，照固定順序；跟原字一樣的（例如 cut 的過去式）也保留，那本身就是重點 */
export function normForms(arr, base = "") {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    const k = String(x && x.k || "").trim();
    const w = String(x && x.w || "").trim();
    if (!FORM_LABELS[k] || !/^[A-Za-z][A-Za-z' -]*$/.test(w) || /^more |^most /i.test(w)) continue;
    if (!out.some(o => o.k === k)) out.push({ k, w });
  }
  return out.sort((a, b) => FORM_ORDER.indexOf(a.k) - FORM_ORDER.indexOf(b.k));
}

const POS_SHORT = { noun: "n.", verb: "v.", adjective: "adj.", adverb: "adv.",
                    n: "n.", v: "v.", adj: "adj.", adv: "adv." };

/** 正規化成 [{w, pos, zh}]，最多 4 個，去掉原字本身 */
export function normFamily(arr, base = "") {
  if (!Array.isArray(arr)) return [];
  const b = String(base).toLowerCase();
  const out = [];
  for (const x of arr.slice(0, 6)) {
    const w = String(x && (x.w || x.word) || "").trim();
    if (!w || w.toLowerCase() === b || !/^[A-Za-z][A-Za-z' -]*$/.test(w)) continue;
    if (out.some(o => o.w.toLowerCase() === w.toLowerCase())) continue;
    const p = String(x.pos || "").toLowerCase().replace(/\.$/, "").trim();
    out.push({ w, pos: POS_SHORT[p] || (p ? p + "." : ""), zh: String(x.zh || "").trim().slice(0, 12) });
  }
  return out.slice(0, 4);
}

/**
 * 同一個拼法的其他詞性：[{pos:"v.", zh:"挑戰"}]，最多 3 個；跟主要詞性一樣的拿掉。
 * （dye 是 v. 也是 n.；跟 family 不同，family 是拼法不同的同字根字）
 */
export function normAlt(arr, mainPos = "") {
  if (!Array.isArray(arr)) return [];
  const main = new Set(String(mainPos || "").split(/[\/,，\s]+/).map(p => POS_SHORT[p.toLowerCase().replace(/\.$/, "")] || "").filter(Boolean));
  const out = [];
  for (const x of arr) {
    const p = String(x && x.pos || "").toLowerCase().replace(/\.$/, "").trim();
    const pos = POS_SHORT[p] || (["prep", "conj", "pron"].includes(p) ? p + "." : "");
    const zh = String(x && x.zh || "").trim().slice(0, 14);
    if (!pos || !zh || main.has(pos) || out.some(o => o.pos === pos)) continue;
    out.push({ pos, zh });
  }
  return out.slice(0, 3);
}

/**
 * 其他詞性接在同一行意思後面：「n. · 挑戰 ｜ v. 挑戰；質疑」
 * （HTML 字串；單字本、翻卡、查字彈窗共用）
 */
export function altInlineHTML(alt) {
  if (!Array.isArray(alt) || !alt.length) return "";
  const e = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return alt.map(a => `<span class="alt-inline"><span class="alt-sep">｜</span><span class="sense-pos">${e(a.pos)}</span>${e(a.zh)}</span>`).join("");
}

/** 詞性縮寫（顯示用）：verb → v. */
export function posShort(pos) {
  const p = String(pos || "").toLowerCase().replace(/\.$/, "").trim();
  return POS_SHORT[p] || pos || "";
}

/** 手動輸入「decision n. 決定, decisive adj. 果斷的」→ [{w,pos,zh}] */
export function textToFamily(text) {
  return String(text || "").split(/[,，;；\n]+/).map(part => {
    let zh = "";
    // 括號裡的當中文意思：decisive(果斷的)
    const t = part.replace(/[（(]([^)）]*)[)）]/g, (_, z) => { zh = z.trim(); return " "; });
    const words = [], rest = [];
    let pos = "";
    for (const tok of t.trim().split(/\s+/).filter(Boolean)) {
      const p = tok.toLowerCase().replace(/\.$/, "");
      if (!pos && words.length && ["n", "v", "adj", "adv"].includes(p)) { pos = p + "."; continue; }
      if (!pos && !rest.length && /^[A-Za-z'-]+$/.test(tok)) { words.push(tok); continue; }
      rest.push(tok);
    }
    if (!words.length) return null;
    return { w: words.join(" "), pos, zh: zh || rest.join(" ") };
  }).filter(Boolean).slice(0, 6);
}
export function familyToText(list) {
  return (list || []).map(x => [x.w, x.pos, x.zh].filter(Boolean).join(" ")).join(", ");
}

/**
 * 補查詞形與詞性變化（舊的快取或單字本沒有這兩個欄位時用）。
 * 一次最多 25 個字合成一個請求；查完寫回快取與單字本，同一個字只會補查一次。
 * @param {Array<string>} words
 * @returns {Promise<number>} 補到幾個字
 */
export async function fetchForms(words) {
  const list = [...new Set(words.map(w => String(w).trim()).filter(Boolean))].slice(0, 25);
  if (!list.length) return 0;
  const prompt = `For each English word below, give its inflections ("forms") and its word family \
("family") for a Traditional Chinese speaker learning English.
Words: ${list.map(w => `"${w}"`).join(", ")}

Return ONLY a JSON array, no markdown fence, one element per word, same order:
[{"word":"decide","forms":[{"k":"past","w":"decided"},{"k":"pp","w":"decided"},{"k":"ing","w":"deciding"},{"k":"s3","w":"decides"}],\
"family":[{"w":"decision","pos":"n.","zh":"決定"},{"w":"decisive","pos":"adj.","zh":"果斷的"}]}]

${FORMS_RULES}
"zh" is Traditional Chinese (never Simplified), 8 characters or fewer.`;
  const raw = await complete(prompt, { maxTokens: 300 + list.length * 160, geminiJson: true, priority: "bg" });
  const arr = parseJSON(raw);
  if (!Array.isArray(arr)) throw new Error("模型沒有回傳陣列");
  let n = 0;
  list.forEach((w, i) => {
    const d = arr.find(x => x && String(x.word || "").toLowerCase() === w.toLowerCase()) || arr[i];
    if (!d) return;
    const forms = normForms(d.forms, w), family = normFamily(d.family, w);
    storeForms(w, forms, family);
    n++;
  });
  save();
  return n;
}

/** 寫回快取與單字本（單字本裡你自己填過的詞性變化不覆蓋） */
function storeForms(word, forms, family) {
  const hit = cacheGet(word);
  if (hit) { hit.forms = forms; hit.family = family; }
  else cacheSet(word, { word, forms, family });
  const card = find(word);
  if (card) {
    if (!Array.isArray(card.forms)) card.forms = forms;
    if (!Array.isArray(card.family) || !card.family.length) card.family = family;
  }
}

/* ---------- 補齊：例句、音標、詞性變化 ---------- */

const isPhrase = (c) => /\s/.test(String(c.word || "").trim()) || c.pos === "phr.";

/** 這張卡還缺什麼（單字包加進來的字通常沒有例句和音標） */
function needs(c) {
  const out = [];
  if (!c.example) out.push("example");
  if (!c.phonetic && !isPhrase(c)) out.push("phonetic");
  if (!Array.isArray(c.forms) || !Array.isArray(c.family) || (!isPhrase(c) && !Array.isArray(c.alt))) out.push("forms");
  // 近義詞、反義詞：兩個都空而且還沒查過（relChecked）才補；查過確實沒有的就不再查
  if (!c.relChecked && !(c.synonyms && c.synonyms.length) && !(c.antonyms && c.antonyms.length)) out.push("rel");
  return out;
}

/** 單字本裡還有欄位沒補齊的卡（例句、例句翻譯、音標、詞性變化、近義詞／反義詞） */
export function missingDetails() {
  return vocab().filter(c => needs(c).length);
}

export const DETAIL_BATCH = 12;   // 一次請求幾個字：含例句輸出比較長，12 個剛好不會超過 Groq 免費版的每分鐘額度

/**
 * 一次幫一批卡補齊空白欄位。只填空的，你自己寫過或 AI 查過的不會被蓋掉。
 * 用卡片上的中文解釋當語境，例句才會是同一個意思。
 * @param {Array<Object>} cards  單字卡（最多 DETAIL_BATCH 張）
 * @returns {Promise<number>} 補到幾張卡
 */
export async function fetchDetails(cards) {
  const list = cards.filter(Boolean).slice(0, DETAIL_BATCH);
  if (!list.length) return 0;
  const lines = list.map((c, i) => `${i + 1}. "${c.word}"${c.pos ? ` (${c.pos})` : ""}${c.zh ? ` — meaning: ${c.zh}` : ""}`).join("\n");
  const prompt = `For each English word or phrase below, fill in learner-dictionary details for a Traditional Chinese speaker \
(CEFR B1–B2). Use the given Chinese meaning to choose the right sense.
${lines}

Return ONLY a JSON array, no markdown fence, one element per item, same order:
[{"word":"decide","phonetic":"/dɪˈsaɪd/","example":"She decided to study abroad next year.","exampleZh":"她決定明年出國念書。",\
"forms":[{"k":"past","w":"decided"},{"k":"pp","w":"decided"},{"k":"ing","w":"deciding"},{"k":"s3","w":"decides"}],\
"family":[{"w":"decision","pos":"n.","zh":"決定"}],"alt":[],\
"synonyms":[{"w":"determine","zh":"決定"}],"antonyms":[{"w":"hesitate","zh":"猶豫"}]}]

Rules:
- "phonetic": American IPA between slashes; "" for multi-word phrases
- "example": ONE natural, everyday sentence (8–16 words) that uses the word in THIS meaning; it MUST contain the word itself or one of its inflected forms (for phrases with sb./sth./one's, fill them in naturally)
- "exampleZh": natural Traditional Chinese translation of the example
- for multi-word phrases: "forms", "family" and "alt" are []
- "synonyms" / "antonyms": at most 3 each, SAME part of speech and SAME sense as the given meaning, words a learner would actually meet;
  "zh" is their Traditional Chinese meaning (10 characters or fewer); empty array if there is no good one (most nouns have no antonym — never invent one)
${FORMS_RULES}
"zh" is Traditional Chinese (never Simplified), 8 characters or fewer.`;
  const raw = await complete(prompt, { maxTokens: 300 + list.length * 340, geminiJson: true, priority: "bg" });
  const arr = parseJSON(raw);
  if (!Array.isArray(arr)) throw new Error("模型沒有回傳陣列");
  let n = 0;
  list.forEach((c, i) => {
    const d = arr.find(x => x && String(x.word || "").toLowerCase() === c.word.toLowerCase()) || arr[i];
    if (!d) return;
    let changed = false;
    const ex = String(d.example || "").trim(), exZh = String(d.exampleZh || "").trim();
    if (!c.example && ex) { c.example = ex; if (!c.exampleZh && exZh) c.exampleZh = exZh; changed = true; }
    const ipa = String(d.phonetic || "").trim();
    if (!c.phonetic && ipa && !isPhrase(c)) { c.phonetic = ipa; changed = true; }
    if (!Array.isArray(c.forms) || !Array.isArray(c.family)) {
      const forms = isPhrase(c) ? [] : normForms(d.forms, c.word);
      const family = isPhrase(c) ? [] : normFamily(d.family, c.word);
      storeForms(c.word, forms, family);
      changed = true;
    }
    if (!Array.isArray(c.alt)) { c.alt = isPhrase(c) ? [] : normAlt(d.alt, c.pos); changed = true; }
    // 近義詞、反義詞：只補空的，你自己填過的不動
    if (!c.relChecked) {
      if (!(c.synonyms && c.synonyms.length)) c.synonyms = normRelated(d.synonyms).filter(x => x.w.toLowerCase() !== c.word.toLowerCase());
      if (!(c.antonyms && c.antonyms.length)) c.antonyms = normRelated(d.antonyms).filter(x => x.w.toLowerCase() !== c.word.toLowerCase());
      c.relChecked = true;
      changed = true;
    }
    if (changed) n++;
  });
  save();
  return n;
}

/** 單字本裡還沒有詞性變化資料的字 */
export function missingForms() {
  return vocab().filter(v => !Array.isArray(v.family) || !Array.isArray(v.forms)).map(v => v.word);
}

/**
 * 批次查詢（貼一整課單字表用）。
 * 已經在快取或單字本裡的字會先被扣掉，只有真正沒查過的才送出去。
 * @returns {Object} { byWord: {小寫單字: 資料}, asked: 實際呼叫了幾個字 }
 */
export async function lookupBatchCached(words) {
  const byWord = {};
  const need = [];
  for (const w of words) {
    const k = w.trim().toLowerCase();
    if (!k || byWord[k]) continue;
    const card = find(k);
    if (card && card.zh) { byWord[k] = card; continue; }
    const hit = cacheGet(k);
    if (hit && hit.zh) { byWord[k] = hit; continue; }
    need.push(w);
  }
  if (!need.length) return { byWord, asked: 0 };

  // Groq 免費方案每分鐘 token 很少，一次 20 個字會超過單次上限 → 分小批送
  const size = load().settings.provider === "groq" ? 6 : 20;
  const arr = [];
  for (let i = 0; i < need.length; i += size) arr.push(...await lookupBatch(need.slice(i, i + size)));
  need.forEach((w, i) => {
    const d = arr[i];
    if (!d) return;
    const norm = {
      word: (d.word || w).trim(),
      phonetic: (d.phonetic || "").trim(),
      pos: (d.pos || "").trim(),
      zh: (d.zh || "").trim(),
      example: (d.example || "").trim(),
      exampleZh: (d.exampleZh || "").trim(),
      synonyms: normRelated(d.synonyms),
      antonyms: normRelated(d.antonyms),
      forms: normForms(d.forms, d.word || w),
      family: normFamily(d.family, d.word || w),
      alt: normAlt(d.alt, d.pos),
    };
    byWord[w.trim().toLowerCase()] = norm;
    cacheSet(w, norm);
  });
  return { byWord, asked: need.length };
}

/** 批次查詢（貼一整課單字表用），一次最多 20 個，避免超過回應長度 */
export async function lookupBatch(words) {
  const list = words.slice(0, 20);
  const prompt = `You are a bilingual dictionary for a Traditional Chinese speaker learning \
English. Look up each of these words: ${list.map(w => `"${w}"`).join(", ")}.

Return ONLY a JSON array, no markdown fence. Each element:
{"word":"base form","phonetic":"/IPA/","pos":"verb","zh":"繁體中文意思(15字以內)",\
"example":"one short English sentence","exampleZh":"該例句的繁體中文翻譯",\
"synonyms":[{"w":"near-synonym","zh":"中文"}],"antonyms":[{"w":"antonym","zh":"中文"}],\
"forms":[{"k":"past","w":"decided"}],"family":[{"w":"decision","pos":"n.","zh":"決定"}]}

At most 2 synonyms and 2 antonyms each, same part of speech and sense; empty array if none \
exists (never invent an antonym). Return exactly ${list.length} elements, in the same order. \
Traditional Chinese only.

${FORMS_RULES}`;
  const raw = await complete(prompt, { maxTokens: 6000, geminiJson: true });
  const arr = parseJSON(raw);
  if (!Array.isArray(arr)) throw new Error("模型沒有回傳陣列");
  return arr;
}

/**
 * 解析貼上的單字表，每行一筆，並保留使用者自己打的中文。
 * 支援：
 *   negotiate
 *   negotiate 談判
 *   negotiate,談判
 *   negotiate<tab>談判
 *   negotiate (v.) 談判、協商
 * 回傳 [{word, zh}]，zh 可能是空字串。
 */
const POS_WORDS = "n|v|vi|vt|adj|adv|prep|conj|pron|int|art|aux";

/** 去掉常見的詞性標記與音標，留下真正的中文意思 */
function cleanMeaning(s) {
  return String(s || "")
    .replace(/^[\s,;:\t，、．.\-–—|]+/, "")
    .replace(new RegExp(`^\\((?:${POS_WORDS})\\.?\\)\\s*`, "i"), "")  // (v.) (adj.)
    .replace(new RegExp(`^(?:${POS_WORDS})\\.\\s*`, "i"), "")         // v. adj.
    .replace(/^\[[^\]]*\]\s*/, "")                                    // [ˈ…] 音標
    .replace(/^\/[^/]*\/\s*/, "")                                     // /ˈ…/ 音標
    .trim();
}

export function parseWordLines(text) {
  const out = [];
  const seen = new Set();

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // 先用明確的分隔符切開（tab、逗號、分號、兩個以上空白），
    // 這樣 "reluctant<tab>adj. 不情願的" 不會把 adj 誤當成片語的一部分。
    // 有 Tab 就只切第一個 Tab：後面整段都是中文，裡面的「；」「，」要原樣保留
    const tab = line.indexOf("\t");
    const parts = tab > 0 ? [line.slice(0, tab), line.slice(tab + 1)]
                          : line.split(/\s*[,;，；]\s*|\s{2,}/);
    let head = parts[0].trim();
    let rest = (tab > 0 ? parts[1] : parts.slice(1).join(" ")).trim();

    // 沒有分隔符時（例如 "negotiate 談判"），從英文結束的位置切
    if (!rest) {
      const m = head.match(/^[A-Za-z][A-Za-z'’-]*(?:[ ][A-Za-z'’-]+){0,2}/);
      if (!m) continue;
      rest = head.slice(m[0].length);
      head = m[0];
    }

    // head 可能還帶著詞性，例如 "negotiate v."
    head = head
      .replace(new RegExp(`\\s+(?:${POS_WORDS})\\.?$`, "i"), "")
      .replace(/[.,;:]+$/, "")
      .trim();

    // 確認 head 真的是英文
    // 片語可以帶 sth. / sb. 和括號，例如 take sth. seriously、turn out (to be)
    if (!/^[A-Za-z][A-Za-z'’.()\- ]*$/.test(head)) continue;
    const word = head.replace(/\s+/g, " ").trim();
    const key = word.toLowerCase();
    if (key.length < 2 || seen.has(key)) continue;

    seen.add(key);
    out.push({ word, zh: cleanMeaning(rest) });
  }
  return out;
}

/** 只要單字清單（相容舊呼叫） */
export function parseWordList(text) {
  return parseWordLines(text).map(r => r.word.toLowerCase());
}

/* ---------- SM-2 間隔重複 ---------- */

/** 今天該複習的卡（到期日 <= 今天），新卡優先 */
export function due(tag = "") {
  const today = todayKey();
  return vocab()
    .filter(v => (!tag || (v.tags || []).includes(tag)) && v.due <= today)
    .sort((a, b) => {
      if (a.reps !== b.reps) return a.reps - b.reps;   // 新卡先
      return a.due < b.due ? -1 : 1;                   // 逾期久的先
    });
}

/* =========================================================================
   能力進度：一個字要「認得、想得起、拼得出」三項都通過，再加上複習間隔 21 天以上，才算 OK。
   每項記的是「最近一次相關題型的結果」：答對＝通過（1），之後又答錯＝退回（0），沒考過＝沒有這個欄位。
   「說得出」是加分項目，不影響 OK。
   ========================================================================= */

export const SKILLS = [
  { id: "see",    icon: "👀", name: "認得",   modes: ["flip", "mcEn"],            tip: "翻卡或看英選中答對" },
  { id: "recall", icon: "💭", name: "想得起", modes: ["mcZh", "spell"],           tip: "看中選英或拼字答對" },
  { id: "write",  icon: "✍️", name: "拼得出", modes: ["spell", "listen", "cloze"], tip: "拼字、聽寫或例句填空答對" },
  { id: "say",    icon: "🗣️", name: "說得出", modes: ["speak"], optional: true,   tip: "用說的複習答對，或在對話中說出（加分，不影響 OK）" },
];
export const REQUIRED_SKILLS = SKILLS.filter(x => !x.optional).map(x => x.id);
export const MASTER_DAYS = 21;

/** 依這次作答更新能力（同一個題型可能同時算兩項，例如拼字） */
function applySkill(card, mode, ok) {
  for (const sk of SKILLS) {
    if (!sk.modes.includes(mode)) continue;
    card.sk = card.sk || {};
    card.sk[sk.id] = ok ? 1 : 0;
  }
}

/** 三項必要能力過了幾項 */
export function skillsDone(card) {
  const sk = (card && card.sk) || {};
  return REQUIRED_SKILLS.filter(id => sk[id] === 1).length;
}

/**
 * 單字旁邊的進度標記：👀💭✍️ 三格（亮＝通過、紅框＝答錯退回、淡＝還沒考過）＋「2/3」或「OK」。
 * 「說得出」通過時多一個 🗣️。
 */
export function skillBadgeHTML(card) {
  const sk = (card && card.sk) || {};
  const done = skillsDone(card);
  const ok = isMastered(card);
  const cells = SKILLS.filter(x => !x.optional).map(x => {
    const st = sk[x.id] === 1 ? "on" : sk[x.id] === 0 ? "bad" : "";
    return `<i class="${st}" title="${x.name}：${st === "on" ? "通過" : st === "bad" ? "最近一次答錯" : "還沒考過"}（${x.tip}）">${x.icon}</i>`;
  }).join("");
  const say = sk.say === 1 ? `<i class="on say" title="說得出：通過（加分）">🗣️</i>` : "";
  let label, why;
  if (ok) { label = "OK"; why = "三項都通過，且複習間隔達 21 天"; }
  else if (done === REQUIRED_SKILLS.length) {
    label = "3/3"; why = `三項都通過，複習間隔達 ${MASTER_DAYS} 天就是 OK（目前 ${card.interval || 0} 天）`;
  } else { label = `${done}/3`; why = "認得、想得起、拼得出都通過才算 OK"; }
  return `<span class="skp${ok ? " ok" : ""}" title="${why}">${cells}${say}<b>${label}</b></span>`;
}

/** OK = 三項都通過，而且複習間隔 21 天以上 */
export function isMastered(card) {
  return !!card && skillsDone(card) === REQUIRED_SKILLS.length && (card.interval || 0) >= MASTER_DAYS;
}

/**
 * 舊資料補上能力進度：照作答紀錄的時間順序重播一次（只補還沒有 sk 欄位的卡）。
 * 作答紀錄有上限，很久以前的可能已經被清掉，那些字就從現在開始累積。
 */
export function backfillSkills() {
  const need = vocab().filter(v => !v.sk);
  if (!need.length) return 0;
  const byWord = new Map(need.map(v => [v.word.toLowerCase(), v]));
  for (const v of need) v.sk = {};
  const log = load().reviewLog || [];
  for (const r of log) {
    const c = byWord.get(String(r.w || "").toLowerCase());
    if (c) applySkill(c, r.m || "flip", (r.q || 0) >= 3);
  }
  for (const v of need) if ((v.produced || 0) > 0) v.sk.say = 1;
  save();
  return need.length;
}

export function counts(tag = "") {
  const all = tag ? vocab().filter(v => (v.tags || []).includes(tag)) : vocab();
  const today = todayKey();
  return {
    total: all.length,
    due: all.filter(v => v.due <= today).length,
    fresh: all.filter(v => v.reps === 0).length,
    learning: all.filter(v => v.reps > 0 && !isMastered(v)).length,
    mastered: all.filter(isMastered).length,
    // 「說得出來」是另一條線：在對話中自己用出來過的字
    spoken: all.filter(v => (v.produced || 0) > 0).length,
    spokenOften: all.filter(v => (v.produced || 0) >= 3).length,
  };
}

/**
 * 記錄一次複習結果。
 * @param {string} id
 * @param {number} quality 0=忘記 3=困難 4=普通 5=簡單
 */
/**
 * 記錄一次複習結果。
 * @param {string} id
 * @param {number} quality 0=忘記 3=困難 4=普通 5=簡單
 * @param {Object} meta    {mode: 題型, ms: 作答花了幾毫秒}，個人分析用
 */
/**
 * 0–5 的品質分數 → FSRS 的四級評分。
 * 只有翻卡的「簡單」才算「簡單」：測驗答對只代表「普通」，
 * 不然每個拼對的字都會被一口氣排到兩週後。
 */
function toRating(quality, mode) {
  if (quality < 3) return FSRS.AGAIN;
  if (quality === 3) return FSRS.HARD;
  if (quality >= 5 && mode === "flip") return FSRS.EASY;
  return FSRS.GOOD;
}

function useFSRS() { return (load().settings.scheduler || "fsrs") === "fsrs"; }
function retention() { return Number(load().settings.retention) || 0.9; }

/** 翻卡畫面四個按鈕各會排到幾天後：{0:天數, 3:..., 4:..., 5:...} */
export function previewIntervals(card) {
  if (useFSRS()) {
    FSRS.migrate(card);
    const p = FSRS.preview(card, retention());
    return { 0: 0, 3: p[2], 4: p[3], 5: p[4] };
  }
  const ivl = card.smIvl ?? card.interval ?? 0, reps = card.reps || 0, ef = card.ef || 2.5;
  const next = (q) => {
    if (q < 3) return 0;
    if (reps === 0) return 1;
    if (reps === 1) return 6;
    const ef2 = Math.max(1.3, ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
    return Math.round((ivl || 1) * ef2);
  };
  return { 0: 0, 3: next(3), 4: next(4), 5: next(5) };
}

/** 這張卡今天該不該複習（新卡、到期、今天答錯要再看的都算） */
export function isDue(card) { return !!card && (!card.due || card.due <= todayKey()); }

/**
 * 今天到期的都複習完之後，繼續練習用的字：從範圍內的所有單字隨機抽 n 個。
 * 練習不會改變複習排程（見 grade）。
 */
export function practicePool(tag = "", n = 20) {
  const all = vocab().filter(v => (!tag || (v.tags || []).includes(tag)) && !isDue(v));
  for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }
  return all.slice(0, n);
}

export function grade(id, quality, meta = {}) {
  const card = vocab().find(v => v.id === id);
  if (!card) return null;
  const repsBefore = card.reps || 0;
  const mode = meta.mode || "flip";
  // 能力進度：練習（還沒到期）也算，答對過關、答錯退回
  applySkill(card, mode, quality >= 3);

  // 還沒到期的字 = 練習：只記錄作答（給分析用），不動排程。
  // 間隔重複的效果來自「快忘的時候才複習」；提早複習再按「普通」會把間隔拉長，等於騙過演算法。
  if (!isDue(card)) {
    const log = load().reviewLog;
    log.push({ t: Date.now(), w: card.word, m: mode, q: quality, ms: Math.round(meta.ms || 0), r: repsBefore, p: 1 });
    if (log.length > logMax()) log.splice(0, log.length - logMax());
    save();
    bumpDaily({ reviews: 1 });
    return card;
  }

  // --- SM-2（一直在背景更新，切回 SM-2 時才不會從頭來） ---
  let smIvl = card.smIvl ?? card.interval ?? 0;
  if (quality < 3) {
    smIvl = 0;
  } else {
    const n = repsBefore + 1;
    smIvl = n === 1 ? 1 : n === 2 ? 6 : Math.round((smIvl || 1) * (card.ef || 2.5));
  }
  const q = quality;
  card.ef = Math.max(1.3, (card.ef || 2.5) + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  card.smIvl = smIvl;

  // --- FSRS ---
  FSRS.migrate(card);
  const f = FSRS.schedule(card, toRating(quality, mode), retention());
  card.fs = f.s;
  card.fd = f.d;

  // 共用欄位：reps / lapses 兩套演算法意義相同
  if (quality < 3) {
    card.reps = 0;
    card.lapses = (card.lapses || 0) + 1;
  } else {
    card.reps = repsBefore + 1;
  }

  // 由目前選用的演算法決定下次日期；interval 0 表示今天稍後再出現一次
  card.interval = useFSRS() ? f.interval : smIvl;
  card.due = card.interval ? dayKeyOffset(card.interval) : todayKey();
  card.lastReview = Date.now();

  // 作答紀錄：分析「哪種題型比較弱」「保持率」「哪個時段練最多」都靠這個
  const log = load().reviewLog;
  log.push({ t: Date.now(), w: card.word, m: meta.mode || "flip", q,
             ms: Math.round(meta.ms || 0), r: repsBefore });
  if (log.length > logMax()) log.splice(0, log.length - logMax());

  save();
  bumpDaily({ reviews: 1 });
  return card;
}

/**
 * 切換演算法或目標記憶率後，依新規則重排所有複習過的卡。
 * 以「上次複習那天」為起點重新算，不是從今天起算，所以不會讓大家一起往後延。
 */
export function rescheduleAll() {
  const fsrs = useFSRS(), r = retention();
  let n = 0;
  for (const c of vocab()) {
    if (!c.lastReview || !(c.reps > 0)) continue;   // 新卡與今天剛忘記的不動
    FSRS.migrate(c);
    const ivl = fsrs ? Math.max(1, Math.round(FSRS.intervalFor(c.fs, r)))
                     : Math.max(1, c.smIvl ?? c.interval ?? 1);
    const due = dayKeyOffset(ivl, new Date(c.lastReview));
    if (due !== c.due || ivl !== c.interval) { c.interval = ivl; c.due = due; n++; }
  }
  save(true);
  return n;
}

/** 此刻還記得的機率（FSRS 推算；沒複習過的回傳 null） */
export function recallNow(card) {
  if (card.fs > 0) return FSRS.currentR(card);
  const c = { ...card };            // 舊卡還沒轉換過：用推估值算，但不改動原卡
  FSRS.migrate(c);
  return FSRS.currentR(c);
}

/* =========================================================================
   產出偵測：你在對話中「自己說出來」才是真正的學習事件
   ========================================================================= */

/**
 * 極輕量的英文詞幹化，只為了讓 negotiate / negotiated / negotiating 對得起來。
 * 不追求語言學正確，追求的是「同一個字的各種變化都算數」。
 */
// 片語裡常見的不規則動詞：took / taken 都算 take
const IRREGULAR = {
  took: "take", taken: "take", went: "go", gone: "go", came: "come", got: "get", gotten: "get",
  made: "make", stood: "stand", held: "hold", ran: "run", hung: "hang", brought: "bring", kept: "keep",
  gave: "give", given: "give", found: "find", saw: "see", seen: "see", did: "do", done: "do",
  had: "have", has: "have", left: "leave", thought: "think", told: "tell", said: "say", felt: "feel",
  began: "begin", begun: "begin", wrote: "write", written: "write", spoke: "speak", spoken: "speak",
  ate: "eat", eaten: "eat", drove: "drive", driven: "drive", grew: "grow", grown: "grow",
  knew: "know", known: "know", threw: "throw", thrown: "throw", wore: "wear", worn: "wear",
  sought: "seek", caught: "catch", taught: "teach", bought: "buy", fell: "fall", fallen: "fall",
};

function stem(w) {
  w = w.toLowerCase();
  if (IRREGULAR[w]) w = IRREGULAR[w];
  if (w.length <= 3) return w;
  const undouble = (s) => (/([^aeiou])\1$/.test(s) ? s.slice(0, -1) : s);

  if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "y";     // studies → study
  else if (w.endsWith("ied") && w.length > 4) w = w.slice(0, -3) + "y"; // carried → carry
  else if (w.endsWith("ing") && w.length > 5) w = undouble(w.slice(0, -3));
  else if (w.endsWith("ed") && w.length > 4) w = undouble(w.slice(0, -2));
  else if (w.endsWith("es") && w.length > 4) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);

  // 再去掉字尾的 e，讓 negotiate 跟 negotiat（來自 negotiating）對得上
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** 對外提供詞幹化，跟讀比對也用同一套規則，兩邊判斷才會一致 */
export function stemWord(w) { return stem(String(w || "")); }

/**
 * 判斷一段話裡有沒有用到某個特定的字（支援詞形變化與片語）。
 * 用說的複習靠這個判斷答對沒，所以不需要呼叫 API。
 */
// 片語裡的「代稱」：take sth. seriously、let sb. down、on one's own
const PLACEHOLDER = /^(sb|sth|someone|somebody|something|one's|oneself|one|sb's|sth's)$/;
const BE = new Set(["be", "am", "is", "are", "was", "were", "been", "being",
                    "i'm", "you're", "we're", "they're", "he's", "she's", "it's", "that's"]);
// 不規則動詞反查：take → took、taken
const IRREG_FORMS = {};
for (const [past, base] of Object.entries(IRREGULAR)) (IRREG_FORMS[base] = IRREG_FORMS[base] || []).push(past);

/**
 * 一個字所有常見的變化形（從原形往外推，而不是把文字裡的字砍成詞幹）。
 * 砍詞幹的做法會讓 theme 跟 them、plane 跟 plan 被當成同一個字；
 * 從原形產生變化形就不會：plane 只會比到 plane / planes / planed / planing。
 */
const formCache = new Map();
function formsOf(base) {
  const w = String(base || "").toLowerCase();
  if (formCache.has(w)) return formCache.get(w);
  const f = new Set([w, w + "s", w + "es", w + "ed", w + "ing", w + "'s"]);
  if (w.endsWith("e")) { f.add(w + "d"); f.add(w.slice(0, -1) + "ing"); f.add(w + "r"); f.add(w + "st"); }
  if (/[^aeiou]y$/.test(w)) { const r = w.slice(0, -1); f.add(r + "ies"); f.add(r + "ied"); f.add(r + "ier"); f.add(r + "iest"); }
  if (/ie$/.test(w)) f.add(w.slice(0, -2) + "ying");                         // lie → lying
  if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(w) || /[^aeiou][aeiou][bdgmnprt]$/.test(w)) {
    const d = w + w.slice(-1);                                               // stop → stopped / stopping
    f.add(d + "ed"); f.add(d + "ing"); f.add(d + "er"); f.add(d + "est");
  }
  if (/(s|x|z|ch|sh)$/.test(w)) f.add(w + "es");
  if (/f$/.test(w)) f.add(w.slice(0, -1) + "ves");                           // leaf → leaves
  if (/fe$/.test(w)) f.add(w.slice(0, -2) + "ves");                          // knife → knives
  f.add(w + "er"); f.add(w + "est"); f.add(w + "ly");
  for (const x of IRREG_FORMS[w] || []) f.add(x);
  formCache.set(w, f);
  return f;
}

/** 文字裡的這個字，是不是 base 的某個變化形（例句挖空、片語比對共用） */
export function isFormOf(token, base) {
  return formsOf(base).has(String(token || "").toLowerCase().replace(/’/g, "'"));
}

/** 文字切成小寫的字（保留撇號：don't、one's） */
function tokensOf(text) {
  return String(text || "").toLowerCase().replace(/’/g, "'")
    .replace(/[^a-z0-9'\s-]/g, " ").split(/\s+/)
    .map(t => t.replace(/^['-]+|['-]+$/g, "")).filter(Boolean);
}

/**
 * 單字本裡的字或片語，拆成比對用的零件：
 * - 括號裡是可有可無的部分：turn out (to be) → turn out
 * - ... 或 sb./sth./one's 是「任何 1–3 個字」
 * - 開頭的 be 可以是任何 be 動詞
 */
const partCache = new Map();
function partsOf(word) {
  if (partCache.has(word)) return partCache.get(word);
  const raw = String(word).toLowerCase().replace(/’/g, "'")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\.\.\.|…/g, " sth ")
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/).filter(Boolean);
  const parts = raw.map((t, i) => PLACEHOLDER.test(t) ? { any: true }
    : (t === "be" && i === 0 && raw.length > 1) ? { be: true } : { w: t });
  partCache.set(word, parts);
  return parts;
}

function matchAt(toks, ti, parts, pi) {
  if (pi === parts.length) return true;
  if (ti >= toks.length) return false;
  const p = parts[pi];
  if (p.any) {                                   // 代稱：吃掉 1–3 個字
    for (let k = 1; k <= 3 && ti + k <= toks.length; k++) if (matchAt(toks, ti + k, parts, pi + 1)) return true;
    return false;
  }
  if (p.be) return BE.has(toks[ti]) && matchAt(toks, ti + 1, parts, pi + 1);
  return formsOf(p.w).has(toks[ti]) && matchAt(toks, ti + 1, parts, pi + 1);
}

function usesParts(toks, parts) {
  if (!parts.length) return false;
  for (let i = 0; i < toks.length; i++) if (matchAt(toks, i, parts, 0)) return true;
  return false;
}

export function textUsesWord(text, word) {
  return usesParts(tokensOf(text), partsOf(word));
}

/**
 * 找出這段文字裡出現了哪些單字本的字（支援詞形變化與片語）。
 * @returns {Array} 命中的卡片
 */
export function matchWords(text) {
  const toks = tokensOf(text);
  if (!toks.length) return [];
  return vocab().filter(v => usesParts(toks, partsOf(v.word)));
}

/** 記錄「你說出來了」。同一回合同一個字只算一次。 */
export function markProduced(cards) {
  if (!cards || !cards.length) return [];
  const now = Date.now();
  for (const c of cards) {
    c.produced = (c.produced || 0) + 1;
    c.lastProduced = now;
    c.sk = c.sk || {};
    c.sk.say = 1;          // 對話中自己說出來：「說得出」通過
  }
  save();
  return cards;
}

/** 記錄「AI 用出來了」，純粹當作曝光次數，不影響任何排程。 */
export function markHeard(cards) {
  if (!cards || !cards.length) return;
  for (const c of cards) c.heard = (c.heard || 0) + 1;
  save();
}

/* =========================================================================
   聽得懂但講不出來：AI 用了、你卻沒接的字
   ========================================================================= */

/**
 * 把「這場對話裡 AI 用過、但你一次都沒用出來」的字提前到明天複習。
 * 純前端邏輯，不呼叫任何 API。
 *
 * 這個訊號比卡片複習準得多：你聽到了、聽懂了、也有機會用，卻沒用 ——
 * 代表它停留在被動詞彙，正是最該被推一把的那批。
 *
 * @param {string[]} heardWords    這場對話 AI 用過的字
 * @param {string[]} producedWords 這場對話你自己說出來的字
 * @returns {Array} 被提前的卡片
 */
export function promoteHeardNotProduced(heardWords, producedWords) {
  const said = new Set((producedWords || []).map(w => w.toLowerCase()));
  const tomorrow = dayKeyOffset(1);
  const moved = [];

  for (const w of new Set((heardWords || []).map(x => x.toLowerCase()))) {
    if (said.has(w)) continue;
    const card = find(w);
    if (!card) continue;
    if (card.due <= tomorrow) continue;      // 本來就快到期了，不用動
    card.due = tomorrow;
    card.passive = (card.passive || 0) + 1;  // 記錄「聽過但沒用出來」的次數
    moved.push(card);
  }
  if (moved.length) save();
  return moved;
}

/* =========================================================================
   想講但講不出來：從逐字稿裡挖出你缺的字
   ========================================================================= */

/**
 * 讓模型看整份逐字稿，找出你用很繞的說法表達的地方，建議對應的單字。
 * 一整場對話只呼叫一次 API。
 *
 * @param {Array} messages [{role, content}]
 * @param {string} level   CEFR 程度，決定建議的字難不難
 * @returns {Array} [{said, suggest, zh, better}]
 */
export async function findGaps(messages, level = "B1") {
  const lines = (messages || [])
    .filter(m => m.content && (m.role === "user" || m.role === "assistant"))
    .slice(-30)
    .map(m => (m.role === "user" ? "LEARNER: " : "PARTNER: ") + m.content)
    .join("\n");
  if (!lines) return [];

  const prompt = `Below is a transcript of a spoken English conversation. LEARNER is a Traditional Chinese speaker at roughly CEFR ${level}. PARTNER is a fluent speaker.

Find up to 4 moments where the LEARNER clearly struggled to say something: a long roundabout description, a vague filler word (thing, stuff, do, very good), visible groping ("how do you say", "um", repetition), or an awkward/incorrect word choice — where ONE specific English word or short phrase would have been the natural thing to say.

Return ONLY a JSON array, no markdown fence:
[{"said":"the learner's own words, quoted, at most 12 words","suggest":"the single English word or short phrase they needed","zh":"該字的繁體中文意思，15字以內","better":"one short sentence showing how the learner could have said it"}]

Rules:
- Look ONLY at LEARNER turns. Never base a suggestion on what PARTNER said.
- The suggested word must be usable by a ${level} learner. No rare or literary words.
- Do not suggest a word the learner already used correctly somewhere in the transcript.
- Speech-recognition noise is not a mistake. Ignore garbled or cut-off words.
- If the learner expressed everything fine, return an empty array []. Do not invent problems.
- Traditional Chinese only (not Simplified).

TRANSCRIPT:
${lines}`;

  const raw = await complete(prompt, { maxTokens: 1200, geminiJson: true });
  const arr = parseJSON(raw);
  if (!Array.isArray(arr)) return [];
  return arr
    .map(x => ({
      said: String(x.said || "").trim(),
      suggest: String(x.suggest || "").trim(),
      zh: String(x.zh || "").trim(),
      better: String(x.better || "").trim(),
    }))
    .filter(x => x.suggest && /^[A-Za-z]/.test(x.suggest))
    .slice(0, 4);
}

/* ---------- 給對話用：提供候選字池，由 AI 自己挑話題搭得上的 ---------- */

/**
 * 回傳候選字池（到期與新字優先）。
 * 不指定「一定要用哪個」，而是讓模型從池子裡挑跟當下話題搭得起來的，
 * 避免為了塞單字把對話講得很生硬。
 */
export function wordsForChat(limit = 8) {
  const today = todayKey();
  const all = vocab();
  if (!all.length) return [];

  const score = (v) => {
    let s = 0;
    if (v.due <= today) s += 100;                       // 到期的最優先
    if (v.reps === 0) s += 40;                          // 沒複習過的新字次之
    if (!v.produced) s += 30;                           // 還沒說出口過的更該練
    s += Math.min(40, (v.passive || 0) * 20);           // 聽過卻沒接話的最該再遇到一次
    s -= Math.min(20, (v.produced || 0) * 5);           // 已經很會用的往後排
    return s + Math.random() * 25;                      // 加點隨機，免得每次同一批
  };

  return all.slice().sort((a, b) => score(b) - score(a))
    .slice(0, limit).map(v => v.word);
}

/* ---------- 標籤 ---------- */

export function allTags() {
  const set = new Set();
  vocab().forEach(v => (v.tags || []).forEach(t => set.add(t)));
  return [...set].sort();
}

/* ---------- CSV 匯出（給 Anki / Excel 用） ---------- */

export function toCSV() {
  const esc = (s) => '"' + String(s == null ? "" : s).replace(/"/g, '""') + '"';
  const head = ["word", "phonetic", "pos", "zh", "example", "exampleZh",
                "synonyms", "antonyms", "tags", "due", "interval", "produced"];
  const rel = (a) => (a || []).map(x => x.w + (x.zh ? "(" + x.zh + ")" : "")).join("; ");
  const rows = vocab().map(v => [
    v.word, v.phonetic, v.pos, v.zh, v.example, v.exampleZh,
    rel(v.synonyms), rel(v.antonyms),
    (v.tags || []).join(" "), v.due, v.interval, v.produced || 0,
  ].map(esc).join(","));
  return "﻿" + head.join(",") + "\n" + rows.join("\n");   // BOM 讓 Excel 認得 UTF-8
}
