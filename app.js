// オベロス(COTEN 音声チェック) — 龍之介の最終チェック用アプリ
// 構成: Firebase(ログイン・Firestore) + Googleドライブ(音源) + 端末内保存(IndexedDB) + Service Worker(オフライン)
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, collection, doc, getDoc, addDoc, updateDoc, deleteDoc, getDocs, onSnapshot, query, orderBy, writeBatch } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = initializeFirestore(fb, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
const provider = new GoogleAuthProvider();
provider.addScope("https://www.googleapis.com/auth/drive.readonly");
provider.addScope("https://www.googleapis.com/auth/drive.file"); // 自分で作ったフォルダ・ファイルにだけ書ける(指示の写しを置くのに使う)
provider.setCustomParameters({ hd: "coten.co.jp", prompt: "select_account" });

/* ---------- 小道具 ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
const parseT = t => { const p = String(t).trim().replace(/[：]/g, ":").split(":").map(Number); if (!p.length || p.some(isNaN)) return null; return p.reduce((a, b) => a * 60 + b, 0); };
const norm = s => String(s || "").replace(/[\s、。,.!?！？「」『』…・〜~ー-]/g, "").toLowerCase();
const banner = t => { const b = $("#banner"); b.textContent = t || ""; b.classList.toggle("show", !!t); };
const SPEAKERS = ["深井", "ヤンヤン", "樋口"];

/* ---------- 端末内保存(音源) ---------- */
const idb = new Promise((res, rej) => { const r = indexedDB.open("onsei-check", 1); r.onupgradeneeded = () => r.result.createObjectStore("audio"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbGet = async k => { const d = await idb; return new Promise(r => { const q = d.transaction("audio").objectStore("audio").get(k); q.onsuccess = () => r(q.result); q.onerror = () => r(null); }); };
const idbPut = async (k, v) => { const d = await idb; return new Promise((r, j) => { const t = d.transaction("audio", "readwrite"); t.objectStore("audio").put(v, k); t.oncomplete = r; t.onerror = () => j(t.error); }); };
const idbAll = async () => { const d = await idb; return new Promise(r => { const out = []; const q = d.transaction("audio").objectStore("audio").openCursor(); q.onsuccess = () => { const c = q.result; if (c) { out.push({ k: c.key, size: c.value?.size || 0 }); c.continue(); } else r(out); }; q.onerror = () => r(out); }); };
let savedKeys = new Set();
const refreshSaved = async () => { try { savedKeys = new Set((await idbAll()).map(x => x.k)); } catch (e) {} if (view.name === "home" && me) renderHome(); };
const idbDel = async k => { const d = await idb; return new Promise(r => { const t = d.transaction("audio", "readwrite"); t.objectStore("audio").delete(k); t.oncomplete = r; }); };

/* ---------- ドライブ ---------- */
const TOKEN_KEY = "onsei-drive-token";
/* iPhone Duoの見開き(横に広く縦が低い、指で使う画面)では、音源チェックの画面を詰めて字幕を広く見せる(龍之介 2027-01-01)。
   並びは1列のまま。見た目は style.css の html.duo。URLに ?duo=1 を付けると、どの端末でもこの見た目になる(確かめる用) */
{ const mq = matchMedia("(pointer: coarse) and (orientation: landscape) and (min-width: 700px) and (max-height: 860px)"), force = /[?&]duo=1\b/.test(location.search);
  const set = () => document.documentElement.classList.toggle("duo", force || mq.matches); set(); try { mq.addEventListener("change", set); } catch (e) {} }
let driveToken = null;
try { const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || "null"); if (t && t.exp > Date.now()) driveToken = t.v; } catch (e) {}
function setToken(v) { driveToken = v; try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ v, exp: Date.now() + 50 * 60 * 1000 })); } catch (e) {} try { titlesSoon(); inboxSoon(); fubiSoon(); } catch (e) {} }
async function connectDrive() { const r = await signInWithPopup(auth, provider); const c = GoogleAuthProvider.credentialFromResult(r); if (c && c.accessToken) setToken(c.accessToken); return driveToken; }
const driveIdOf = u => { const m = String(u || "").match(/\/d\/([A-Za-z0-9_-]{20,})/) || String(u || "").match(/[?&]id=([A-Za-z0-9_-]{20,})/); return m ? m[1] : (/^[A-Za-z0-9_-]{25,}$/.test(String(u || "").trim()) ? String(u).trim() : null); };
async function driveDownload(fileId, onProg) {
  if (!driveToken) await connectDrive();
  let r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + driveToken } });
  if (r.status === 401) { await connectDrive(); r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + driveToken } }); }
  if (!r.ok) throw new Error(r.status === 404 ? "ドライブにファイルが見つからない(リンクと閲覧権限を確かめて)" : "ドライブから読めなかった(" + r.status + ")");
  const total = +r.headers.get("content-length") || 0, reader = r.body.getReader(), parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProg && onProg(got, total); }
  return new Blob(parts, { type: r.headers.get("content-type") || "audio/mpeg" });
}

/* ---------- 文字起こしの読み込み(Whisper JSON / SRT / VTT) ---------- */
function parseTranscript(text, name) {
  text = String(text).replace(/^﻿/, "");
  if (/\.json$/i.test(name) || /^\s*[{[]/.test(text)) {
    const j = JSON.parse(text);
    if (Array.isArray(j.transcription)) return j.transcription.map(s => ({ s: (s.offsets?.from ?? 0) / 1000, e: (s.offsets?.to ?? 0) / 1000, t: String(s.text || "").trim(), w: Array.isArray(s.tokens) ? s.tokens.filter(k => k.text && !/^\[_/.test(k.text)).map(k => [(k.offsets?.from ?? 0) / 1000, (k.offsets?.to ?? 0) / 1000, k.text]) : undefined })).filter(s => s.t);
    const segs = j.segments || j.segs || (Array.isArray(j) ? j : null);
    if (segs) return segs.map(s => ({ s: +s.start || +s.s || 0, e: +s.end || +s.e || 0, t: String(s.text || s.t || "").trim(), w: Array.isArray(s.words) ? s.words.map(w => [+w.start, +w.end, w.word || w.text]) : undefined })).filter(s => s.t);
    throw new Error("JSONの形式を読めなかった");
  }
  if (/\.tsv$/i.test(name) || /^start\s+end\s+text/i.test(text)) { // 「coten radio 文字起こし」のTSV(ミリ秒)
    const segs = text.replace(/\r/g, "").split("\n").slice(1).map(l => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ s: +m[1] / 1000, e: +m[2] / 1000, t: m[3].trim() })).filter(x => x.t && x.t !== "。");
    if (segs.length) return segs;
  }
  if (/^\s*\[\d{1,2}:\d{2}(?::\d{2})?\]/m.test(text)) { // 社内の文字起こしツール(りょうじさん作)の出力: 「[00:12:34] 話者A: 本文」
    const rows = [];
    for (const l of text.replace(/\r/g, "").split("\n")) {
      const m = l.match(/^\s*\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]\s*(?:([^:：\s]{1,10})[:：]\s*)?(.*)$/); if (!m) continue;
      const t = m[5].trim(); if (t) rows.push({ s: m[3] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2], t, spk: m[4] || "" });
    }
    if (rows.length) return uttLines(rows);
  }
  const out = []; const blocks = text.replace(/\r/g, "").split(/\n\n+/);
  for (const b of blocks) {
    const m = b.match(/(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{3})/);
    if (!m) continue;
    const ts = (h, mi, se, ms) => (+(h || "0:").replace(":", "")) * 3600 + (+mi) * 60 + (+se) + (+ms) / 1000;
    const t = b.split("\n").filter(l => !/-->/.test(l) && !/^\d+$/.test(l.trim()) && !/^WEBVTT/.test(l)).join(" ").trim();
    if (t) out.push({ s: ts(m[1], m[2], m[3], m[4]), e: ts(m[5], m[6], m[7], m[8]), t });
  }
  if (!out.length) throw new Error("文字起こしの形式を読めなかった(Whisperのjson・srt・vttに対応)");
  return out;
}
// 発言ごとの文字起こしを、字幕の行にする。長い発言は文の終わり(。？！)で分け、まだ長ければ読点で分ける。行の中の時刻は文字数で按分する
function uttLines(rows) {
  const out = [], r2 = v => Math.round(v * 100) / 100;
  rows.forEach((r, i) => {
    const C = [...r.t], n = C.length, nx = rows.slice(i + 1).find(x => x.s > r.s), gap = nx ? nx.s - r.s : 0; // 同じ秒に始まる発言が続くことがあるので、次に時刻が進む発言までを使う
    const D = Math.max(0.6, Math.min(gap || 1e9, n * 0.28 + 1)); // 次の発言まで。ただし、だまっている時間まで含めない
    let parts = n > 42 ? r.t.split(/(?<=[。？！?!])/).filter(x => x.trim()) : [r.t];
    parts = parts.flatMap(p => { if ([...p].length <= 60) return [p]; const o = []; let buf = ""; for (const q of p.split(/(?<=、|けども|けど|ので|から|んで|たら|ですが|ますが|っていう|として|ように)/)) { if (buf && ([...buf].length >= 14 || [...q].length > 40) && [...buf].length + [...q].length > 40) { o.push(buf); buf = ""; } buf += q; } if (buf) o.push(buf); return o; });
    let a = 0;
    for (const p of parts) { const k = [...p].length; out.push({ s: r2(r.s + D * a / n), e: r2(r.s + D * (a + k) / n), t: p.trim(), ...(r.spk ? { spk: r.spk } : {}), u: 1 }); a += k; }
  });
  return out.map((x, i) => [x, i]).sort((a, b) => a[0].s - b[0].s || a[1] - b[1]).map(x => x[0]); // 時刻の順に並べる(もとの並びが前後していることがある)
}
async function saveTranscript(epId, segs, field) {
  const CH = 150, n = Math.ceil(segs.length / CH), col = field === "rev" ? "revTranscript" : "transcript";
  const old = await getDocs(collection(db, "episodes", epId, col));
  const b = writeBatch(db);
  old.forEach(d => b.delete(d.ref));
  for (let i = 0; i < n; i++) b.set(doc(db, "episodes", epId, col, String(i).padStart(4, "0")), { segs: segs.slice(i * CH, (i + 1) * CH) });
  b.update(doc(db, "episodes", epId), { [field === "rev" ? "revChunks" : "chunks"]: n, [field === "rev" ? "revAt" : "txAt"]: Date.now(), duration: Math.max(segs.at(-1)?.e || 0, 0) });
  await b.commit();
}
async function loadTranscript(epId, field) {
  const s = await getDocs(query(collection(db, "episodes", epId, field === "rev" ? "revTranscript" : "transcript"), orderBy("__name__")));
  const raw = s.docs.flatMap(d => d.data().segs || []);
  const e = episodes.find(x => x.id === epId) || (ep && ep.id === epId ? ep : null);
  return field !== "rev" && e && e.txFixed ? raw.map(x => ({ ...x, t: fixText(x.t) })) : fixTx(raw);
}

/* ---------- 字幕の手直し(表示するときに毎回かける。元のデータは変えない) ---------- */
// 1) 聞き間違いの言い換え: 決まった直し + みんなで使う辞書(設定で足せる)
const DICT0 = [
  [/古典\s*ラジオ|古なラジオ|古天ラジオ|コテンラジオ|古典RADIO/g, "COTEN RADIO"],
  [/株式会社(?:古典|御殿|古天|コテン|個展|固定)/g, "株式会社COTEN"],
  [/(?:古典|御殿|個展)(?=の(?:深井|ヤンヤン|樋口|楊|皆|みな|メンバー|社員|番組|ラジオ))/g, "COTEN"],
  [/樋口(?:清則|清典|聖則|清徳|聖徳)/g, "樋口聖典"], [/口清典/g, "樋口聖典"],
  [/深井(?:龍之助|竜之介|竜之助|隆之介|隆之助)/g, "深井龍之介"],
  [/用意師|用い師|楊英志|楊叡之/g, "楊睿之"],
  [/株式会社ブック/g, "株式会社BOOK"],
];
let userDict = [], userDictText = "";
function setUserDict(text) {
  userDictText = String(text || "");
  userDict = userDictText.replace(/\r/g, "").split("\n").map(l => l.split(/\s*(?:→|=>|->|\t)\s*/)).filter(p => p.length === 2 && p[0].trim()).map(p => [p[0].trim(), p[1].trim()]);
}
const fixText = t => { let x = String(t); for (const [re, to] of DICT0) x = x.replace(re, to); for (const [a, b] of userDict) x = x.split(a).join(b); return x; };
// 2) 区切り直し: 8秒ごとに言葉の途中で切れている字幕を、文の終わりで切り直す(時刻は文字数で按分)
const SEG_END = /(?:ですよね|ですね|ですよ|ですか|ですけども|ですけど|です|ますよね|ますね|ますよ|ますか|ます|でしたね|でした|ましたね|ました|けれども|じゃないですか|と思います|ましょう|[。？！?!])$/;
const SEG_SOFT = /(?:から|ので|けど|けども|ですが|ますが|んで|たら|ですし|ますし|、)$/;
const SEG_MID = /(?:を|として|に対して|という|ために|とか)$/;
function reseg(segs) {
  if (!segs.length || segs.some(s => (s.w && s.w.length) || s.u)) return segs; // 単語ごとの時刻があるもの・発言ごとに区切ってあるものは、そのまま
  const ch = [];
  for (const s of segs) { const t = String(s.t || ""); const L = t.length || 1; for (let i = 0; i < t.length; i++) ch.push([t[i], s.s + (s.e - s.s) * i / L, s.s + (s.e - s.s) * (i + 1) / L]); ch.push(null); }
  const out = []; let buf = "", st = 0, en = 0;
  const flush = () => { const t = buf.trim(); if (t && !/^[。、\s]+$/.test(t)) out.push({ s: st, e: en, t }); buf = ""; };
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (c === null) { const nx = ch[i + 1]; if (buf && nx && nx[1] - en > 1.2) flush(); continue; } // 1.2秒より長い間があれば切る
    if (!buf) st = c[1]; buf += c[0]; en = c[2];
    let j = i + 1; while (ch[j] === null) j++; const nx = ch[j] ? ch[j][0] : "";
    const len = buf.trim().length;
    const cont = "ねよかけがしたすっのんとても。、？！?!".includes(nx);
    if (len >= 5 && SEG_END.test(buf) && !cont) flush();
    else if (len >= 34 && SEG_SOFT.test(buf) && !cont) flush();
    else if (len >= 44 && SEG_MID.test(buf) && !cont) flush();
    else if (len >= 80) flush();
  }
  flush();
  return out;
}
const fixTx = segs => reseg(segs).map(s => ({ ...s, t: fixText(s.t) }));

/* ---------- AIで字幕を全部直す(Claude) ---------- */
const AI_KEY = "onsei-anthropic-key", AI_MODEL = "claude-sonnet-5-5";
const aiKey = () => { try { return localStorage.getItem(AI_KEY) || ""; } catch (e) { return ""; } };
const docIdOf = u => { const m = String(u || "").match(/\/document\/d\/([A-Za-z0-9_-]{20,})/); return m ? m[1] : null; };
const AI_SYS = `あなたは日本語のポッドキャスト「COTEN RADIO」の文字起こしを校正する。自動音声認識の聞き間違いだけを直す。

ルール
1. 話した言葉を変えない。言い換え・要約・削除・追加をしない。「はい」「えー」「あの」などの相づち、言い淀み、言い直しも、そのまま残す。この文字起こしは、編集で削る箇所を指定するために使うので、実際に話された言葉がそのまま残っている必要がある。
2. 直すのは、人名・地名・書名・組織名・専門用語の誤変換、同音異義語の取り違え、明らかな聞き間違い、単語の途中が欠けたもの。台本と前後の文脈から確信できるものだけを直す。確信がなければ直さない。
3. 表記は台本に合わせる。台本にない固有名詞は、一般的な表記にする。
4. 句読点は足さない。行の数と順番は変えない。行をまたいで文字を移さない。

出力
直した行だけを、1行に1件のJSONで出す: {"i":行番号,"t":"直した後の文"}
直す行が1つもなければ NONE とだけ出す。説明やほかの文は書かない。`;
async function aiCall(key, ctx, lines, sys = AI_SYS, lead = "次の行を校正して。各行は「行番号<TAB>文」。\n\n") {
  const body = { model: AI_MODEL, max_tokens: 8000, system: sys, messages: [{ role: "user", content: [...(ctx ? [{ type: "text", text: ctx, cache_control: { type: "ephemeral" } }] : []), { type: "text", text: lead + lines }] }] };
  for (let tries = 0; ; tries++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }, body: JSON.stringify(body) });
    if ((r.status === 429 || r.status === 529) && tries < 2) { await new Promise(z => setTimeout(z, 8000 * (tries + 1))); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const m = j?.error?.message || ""; throw new Error(r.status === 401 ? (/CORS/.test(m) ? "このキーの組織は、ブラウザからの利用が止められている" : `キーが通らなかった。設定で、キーの形(はじめの文字と文字数)を確かめて。Anthropicからの返事: ${m.slice(0, 120) || "401"}`) : r.status === 403 ? `このキーでは使えない(権限がない)。Anthropicからの返事: ${m.slice(0, 120)}` : r.status === 404 ? `AIの種類(${AI_MODEL})が、このキーでは使えない。Anthropicからの返事: ${m.slice(0, 120)}` : r.status === 400 && /credit|billing/i.test(m) ? "Anthropicの残高が足りない" : `AIから返事がなかった(${r.status}) ${m.slice(0, 80)}`); }
    return (j.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
  }
}
async function aiFixTranscript(src, scriptText, onProg, e = ep) {
  const key = aiKey(); if (!key) throw new Error("先に「設定」でAnthropicのキーを入れて");
  const N = 80, changes = []; let skipped = 0, done = 0;
  const ctx = `シリーズ: ${e.series || ""}\n回: ${e.no || ""} ${e.title || ""}\n出演: 深井龍之介、楊睿之(ヤンヤン)、樋口聖典\n` + (userDictText.trim() ? `\n決まっている言い換え:\n${userDictText.trim()}\n` : "") + (scriptText ? `\n===== 台本(正しい表記の拠りどころ) =====\n${scriptSlice(scriptText, src)}\n===== 台本ここまで =====\n` : "\n(台本はない。文脈だけで判断する)\n");
  const starts = []; for (let a = 0; a < src.length; a += N) starts.push(a);
  const one = async a => {
    const pre = src.slice(Math.max(0, a - 3), a).map(x => x.t).join(" ");
    const lines = (pre ? `(直前の流れ。直さない: ${pre})\n` : "") + src.slice(a, a + N).map((x, k) => `${a + k}\t${x.t}`).join("\n");
    const out = await aiCall(key, ctx, lines);
    for (const l of out.split("\n")) {
      const m = l.trim().match(/^\{.*\}$/); if (!m) continue;
      let o; try { o = JSON.parse(m[0]); } catch (x) { continue; }
      const i = +o.i, t = String(o.t ?? "").trim(); if (!(i >= a && i < a + N) || !src[i] || !t || t === src[i].t) continue;
      const d = Math.abs(t.length - src[i].t.length); if (d > 6 && d > src[i].t.length * 0.4) { skipped++; continue; } // 長さが大きく変わる直しは、言い換えの恐れがあるので採らない
      changes.push({ i, from: src[i].t, to: t });
    }
    done = Math.min(src.length, done + N); onProg(done, src.length);
  };
  onProg(0, src.length);
  if (starts.length) await one(starts.shift()); // 1つ目を先に通して、台本の読み込みを使い回せるようにする
  const pool = Array.from({ length: Math.min(3, starts.length) }, async () => { while (starts.length) await one(starts.shift()); });
  await Promise.all(pool);
  return { changes: changes.sort((x, y) => x.i - y.i), skipped };
}
/* AIで行を区切り直す: 意味のまとまりごとに短い行にして、行ごとに時刻を付ける。文字は変えない(変わっていたら採らない) */
const SEG_SYS = `あなたは日本語のポッドキャスト「COTEN RADIO」の字幕を、読みやすい行に区切り直す。

ルール
1. 文字は1文字も変えない。足さない。消さない。句読点も足さない。変えてよいのは改行の位置だけ。
2. 意味のまとまりで改行する。1行は、ひと息で読める長さにする(目安は12〜28文字。長くても36文字)。
3. 改行する場所: 文の終わり(〜です、〜ます、〜ですね、〜んですよ、〜だよね など)。話し手が変わる所。相づち(はい、うん、なるほど、へえー など)の前後。「〜けど」「〜ので」「〜から」「〜って」「〜で」のあと。
4. 単語、固有名詞、数字と単位の途中では切らない。助詞や語尾だけを次の行の頭に残さない。
5. 入力の行の切れ目は、機械が時間で切っただけのものなので、従わなくてよい。前後の行をつなげてから区切り直す。

出力
区切り直した本文だけを、1行ずつ出す。行番号、説明、記号は付けない。`;
const stripWS = t => String(t || "").replace(/\s+/g, "");
const SEG_PUNCT = "、。，．,.!?！？";
// AIの行を、もとの本文と1文字ずつ照らす。足された句読点・消された句読点は許す。ほかに違いがあれば null(採らない)
function alignLines(inp, cand) {
  const I = [...stripWS(inp)]; let p = 0; const out = [];
  for (const l of cand) {
    let keep = ""; const a = p;
    for (const c of l) {
      if (/\s/.test(c)) { keep += c; continue; }
      while (p < I.length && I[p] !== c && SEG_PUNCT.includes(I[p])) p++;
      if (p < I.length && I[p] === c) { keep += c; p++; }
      else if (SEG_PUNCT.includes(c)) continue;
      else return null;
    }
    keep = keep.trim(); if (stripWS(keep)) out.push({ t: keep, a, b: p });
  }
  while (p < I.length && SEG_PUNCT.includes(I[p])) p++;
  return p === I.length && out.length ? out : null;
}
// 行ごとの時刻: もとの行の中を文字数で按分する(単語ごとの時刻があれば、それを使う)
function retime(part, lines) {
  const pos = [];
  for (const x of part) {
    const W = Array.isArray(x.w) && x.w.length && stripWS(x.w.map(w => w[2]).join("")) === stripWS(x.t) ? x.w.map(w => [w[0], w[1], stripWS(w[2])]) : [[x.s, x.e, stripWS(x.t)]];
    for (const [ws, we, wt] of W) { const C = [...wt], L = C.length || 1; C.forEach((_, k) => pos.push([ws + (we - ws) * k / L, ws + (we - ws) * (k + 1) / L])); }
  }
  const r2 = v => Math.round(v * 100) / 100;
  return lines.filter(l => l.b > l.a && pos[l.a] && pos[l.b - 1]).map(l => ({ s: r2(pos[l.a][0]), e: r2(pos[l.b - 1][1]), t: l.t }));
}
async function aiSegTranscript(src, onProg) {
  const key = aiKey(); if (!key) throw new Error("先に「設定」でAnthropicのキーを入れて");
  const good = t => /[。？?！!]$/.test(t) || SEG_END.test(t), batches = [];
  for (let i = 0; i < src.length;) { // 1回に送るのは1400字ぐらい。なるべく文の終わりで区切って送る
    let j = i, n = 0; while (j < src.length && n < 1400) { n += src[j].t.length; j++; }
    let k = j; while (k < src.length && k - j < 12 && !good(src[k - 1].t)) k++;
    if (k >= src.length || good(src[k - 1].t)) j = k;
    batches.push([i, j]); i = j;
  }
  const res = new Array(batches.length); let failed = 0, done = 0, next = 0;
  const one = async bi => {
    const [i, j] = batches[bi], part = src.slice(i, j), inp = part.map(x => x.t).join("\n"); let lines = null;
    for (let tr = 0; tr < 2 && !lines; tr++) {
      const txt = await aiCall(key, "", inp, SEG_SYS, tr ? "さっきの出力は、文字が変わっていた。文字は1文字も変えず、改行の位置だけを変えて、もう一度出して。\n\n" : "次の字幕を区切り直して。\n\n");
      lines = alignLines(inp, txt.split("\n").map(x => x.trim()).filter(Boolean));
    }
    const out = lines ? retime(part, lines) : null;
    if (out && out.length) res[bi] = out; else { res[bi] = part.map(x => ({ s: x.s, e: x.e, t: x.t })); failed += j - i; } // 採れなかった所は、もとの行のまま
    done += j - i; onProg(done, src.length);
  };
  onProg(0, src.length);
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, async () => { while (next < batches.length) await one(next++); }));
  return { segs: res.flat(), failed };
}
// 区切り直した行を保存する(最初の1回は、元の字幕を txOrig に控える)
async function applyTxSeg(id, list, failed, eHint) {
  const e = episodes.find(x => x.id === id) || (ep && ep.id === id ? ep : null) || eHint; if (!e) throw new Error("エピソードが見つからない");
  if (!e.txFixed) { const raw = await rawSegs(id, "transcript"); if (raw.length) await writeSegs(id, "txOrig", raw); }
  await writeSegs(id, "transcript", list);
  await updateDoc(doc(db, "episodes", id), { txFixed: true, txSeg: true, txSegAt: Date.now(), txSegFail: failed || 0, chunks: Math.ceil(list.length / 150) });
  if (ep && ep.id === id) { ep = { ...ep, txFixed: true, txSeg: true, txSegFail: failed || 0 }; showSegs(id, list); }
}
// 開いている回の字幕を新しい行に入れ替える。コメントを書いている最中は、書き終わってから入れ替える
let segLater = null;
function showSegs(id, list) {
  if (!ep || ep.id !== id) return;
  if (cmt) { segLater = { id, list }; return; }
  segLater = null; segs = list.map(x => ({ ...x, t: fixText(x.t) })); fbPlaceKey = "";
  if (!$("#selPanel").hidden) { rangePick = null; $("#selPanel").hidden = true; selInfo = null; }
  if (view.name === "ep" && !(tab === "tx" && document.getSelection()?.toString())) renderEp();
}
async function writeSegs(epId, col, list) {
  const CH = 150, old = await getDocs(collection(db, "episodes", epId, col)); let b = writeBatch(db);
  old.forEach(d => b.delete(d.ref));
  for (let i = 0; i < Math.ceil(list.length / CH); i++) b.set(doc(db, "episodes", epId, col, String(i).padStart(4, "0")), { segs: list.slice(i * CH, (i + 1) * CH) });
  await b.commit();
}
async function rawSegs(epId, col) { const s = await getDocs(query(collection(db, "episodes", epId, col), orderBy("__name__"))); return s.docs.flatMap(d => d.data().segs || []); }
// 直しを保存する(どのエピソードにも使える)。最初の1回は元の字幕を txOrig に控える
async function applyTxFix(id, changes, eHint) {
  const e = episodes.find(x => x.id === id) || (ep && ep.id === id ? ep : null) || eHint; if (!e) throw new Error("エピソードが見つからない");
  const raw = await rawSegs(id, "transcript"); if (!raw.length) throw new Error("字幕がまだない");
  if (!e.txFixed) await writeSegs(id, "txOrig", raw);
  const next = (e.txFixed ? raw : reseg(raw)).map(x => ({ s: x.s, e: x.e, t: fixText(x.t), ...(x.spk ? { spk: x.spk } : {}) })); let n = 0;
  changes.forEach(c => { const cur = next[c.i]; if (cur && c.to && (c.from == null || cur.t === c.from) && cur.t !== c.to) { cur.t = String(c.to); n++; } });
  await writeSegs(id, "transcript", next);
  await updateDoc(doc(db, "episodes", id), { txFixed: true, txFixedAt: Date.now(), txFixedBy: me.email, chunks: Math.ceil(next.length / 150) });
  if (ep && ep.id === id) { ep = { ...ep, txFixed: true }; segs = next; }
  return n;
}
async function aiApply(changes) { return applyTxFix(ep.id, changes); }
async function revertTx(id) {
  const orig = await rawSegs(id, "txOrig"); if (!orig.length) throw new Error("元の字幕の控えがない");
  await writeSegs(id, "transcript", orig);
  await updateDoc(doc(db, "episodes", id), { txFixed: false, txSeg: false, txNoAuto: true, chunks: Math.ceil(orig.length / 150) }); // 戻したものは、もう自動では直さない
  if (ep && ep.id === id) { ep = { ...ep, txFixed: false, txSeg: false }; segs = fixTx(orig); fbPlaceKey = ""; }
}
async function aiRevert() { return revertTx(ep.id); }
// 台本を自分で探す。台本のGoogleドキュメントは、ドライブの「01_本編」「03_特別編」などに「20260914_ピーター・ティールラジオ台本」のような名前(収録日_題)で置かれている
const SCRIPT_FOLDERS = ["192ZNWmvawU4m4NaqVEUDN9wg-m0ZK4dn", "14LQbL_xiHuamWOnVV4wS6HzhWYbW6YpN"]; // 01_本編 / 03_特別編
const SCRIPT_NG = /タイトル|概要欄|MTG|メモ|transcript|文字起こし|書き起こし|振り返り|参考文献|資料|コピー|テンプレ|勉強会|共有用|整理|インタビュー|読み合わせ|問いについて|議事録|チェック|カンペ|告知/i;
const docUrl = id => `https://docs.google.com/document/d/${id}/edit`;
const seriesParts = nm => String(nm || "").normalize("NFKC").split(/[と&＆・･\s_]+/).map(normName).filter(p => p.length >= 2);
// 候補の中から、このシリーズの台本らしいものを1つ選ぶ(名前がシリーズ名と合い、かつ 台本の置き場にある・収録日で始まる・「台本」と付く のどれか)
function pickScript(seriesName, docs) {
  const nm = String(seriesName || "").replace(/^ショート\s*/, ""), key = normName(nm); if (!key) return null;
  const parts = seriesParts(nm); let best = null;
  for (const d of docs || []) {
    const raw = String(d.name || ""); if (SCRIPT_NG.test(raw)) continue;
    const dn = normName(raw); let sc = 0;
    if (key.length >= 3 && dn.includes(key)) sc = 10;
    else { const hit = parts.filter(p => p.length >= 3 && dn.includes(p)); if (!hit.length || hit.length < parts.length / 2) continue; sc = 6 * hit.length / parts.length; }
    const inF = (d.parents || []).some(p => SCRIPT_FOLDERS.includes(p)), dated = /^\d{6,8}[_\-]/.test(raw), named = /台本/.test(raw);
    if (!inF && !dated && !named) continue;
    sc += (inF ? 5 : 0) + (dated ? 3 : 0) + (named ? 4 : 0);
    if (!best || sc > best.sc || (sc === best.sc && String(d.modifiedTime || "") > String(best.d.modifiedTime || ""))) best = { sc, d };
  }
  return best ? best.d : null;
}
let scriptFolderDocs = null; const scriptCache = {};
async function findScript(seriesName) {
  const nm = String(seriesName || "").replace(/^ショート\s*/, ""), key = normName(nm); if (!key) return null;
  if (key in scriptCache) return scriptCache[key];
  const terms = new Set(); // ドライブの名前検索は区切りに弱いので、名前の一部でも引く(「ピーターティール」→「ピーター」「ティール」)
  nm.normalize("NFKC").split(/[と&＆\s_]+/).forEach(p => { p = p.trim(); if (p.length >= 2) terms.add(p); });
  seriesParts(nm).forEach(p => { terms.add(p); if (p.length >= 6) { terms.add(p.slice(0, 4)); terms.add(p.slice(-4)); } });
  const DOC = "mimeType='application/vnd.google-apps.document' and trashed=false", qs = t => t.replace(/\\/g, "\\\\").replace(/'/g, "\\'"), F = "id,name,modifiedTime,parents";
  const byName = driveList(`${DOC} and (${[...terms].slice(0, 8).map(t => `name contains '${qs(t)}'`).join(" or ")})`, F);
  const inFolder = scriptFolderDocs ? Promise.resolve(scriptFolderDocs) : driveList(`${DOC} and (${SCRIPT_FOLDERS.map(f => `'${f}' in parents`).join(" or ")})`, F).then(l => (scriptFolderDocs = l));
  const got = await Promise.allSettled([byName, inFolder]);
  if (got.every(g => g.status === "rejected")) throw got[0].reason; // どちらも読めなかったときは「見つからない」と決めつけない
  const seen = new Set(), all = got.flatMap(g => g.status === "fulfilled" ? g.value : []).filter(d => !seen.has(d.id) && seen.add(d.id));
  return (scriptCache[key] = pickScript(nm, all));
}
// 台本が長いとき(何話分もある)は、この回の字幕といちばん言葉が重なる所を切り出す
function scriptSlice(text, src, max = 90000) {
  text = String(text || ""); if (text.length <= max) return text;
  const RE = /[ァ-ヶー]{3,}|[一-龠々]{2,}|[A-Za-z]{4,}/g, words = new Set((src.map(x => x.t).join("\n").match(RE) || []));
  const B = 5000, n = Math.ceil(text.length / B), sc = new Array(n).fill(0);
  for (let i = 0; i < n; i++) { const seen = new Set(); for (const w of text.slice(i * B, (i + 1) * B).match(RE) || []) if (words.has(w) && !seen.has(w)) { seen.add(w); sc[i]++; } }
  const W = Math.floor(max / B); let sum = 0, best = -1, at = 0;
  for (let i = 0; i < n; i++) { sum += sc[i]; if (i >= W) sum -= sc[i - W]; if (i >= W - 1 && sum > best) { best = sum; at = i - W + 1; } }
  return text.slice(at * B, at * B + max);
}
// この回の台本の文面を取る。リンクが決まっていなければ探して、見つけたら回に覚えさせる。quiet=裏で動くとき(ログインの窓は出さない)
async function scriptTextFor(e, quiet) {
  let url = e.scriptUrl || seriesScript(e.series), did = docIdOf(url), name = e.scriptUrl ? e.scriptName || "" : "", found = false;
  if (!did) {
    if (quiet && !driveToken) return { text: "", url: "", name: "" };
    const d = await findScript(e.series); if (!d) return { text: "", url: "", name: "", none: true };
    did = d.id; url = docUrl(d.id); name = d.name; found = true;
  }
  if (quiet && !driveToken) return { text: "", url, name };
  const text = await (await gdrive(`files/${did}/export?mimeType=text/plain`)).text();
  if (e.id && e.scriptUrl !== url) updateDoc(doc(db, "episodes", e.id), found ? { scriptUrl: url, scriptName: name, scriptAuto: true } : { scriptUrl: url }).catch(() => {});
  return { text, url, name, found };
}
// いま入っている版の音源そのものから起こした字幕を探して入れる。社内の文字起こしツールは「音源の名前_補正後.txt」で書き出すので、名前で探せる
const fubiChecked = new Set();
async function ensureFubiTx(e, force) {
  if (!e || !e.id || !e.srcName || !driveToken || !navigator.onLine) return null;
  const base = String(e.srcName).replace(/\.[a-z0-9]+$/i, ""), k = e.id + "|" + base; if (!force && fubiChecked.has(k)) return null; fubiChecked.add(k);
  // クラウドの見張り(ウルナンム)がAIで直した字幕「<音源名>_AI補正.txt」があれば、それを優先する(直し済みなので、この端末では直さない)
  const q = base.replace(/\\/g, "\\\\").replace(/'/g, "\\'"), newest = fs => fs.sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0];
  const fx = newest(await driveList(`name = '${q}_AI補正.txt' and trashed=false`, "id,name,modifiedTime"));
  const f = fx || newest(await driveList(`name = '${q}_補正後.txt' and trashed=false`, "id,name,modifiedTime")); if (!f || e.txSrc === f.id) return null;
  const list = parseTranscript(await (await gdrive(`files/${f.id}?alt=media&supportsAllDrives=true`)).text(), f.name); if (list.length < 5) return null;
  await saveTranscript(e.id, list);
  const upd = { txSrc: f.id, txSrcName: f.name, txFixed: !!fx, txFixedBy: fx ? "cloud" : "", txSeg: true, txSegFail: 0, txNoAuto: false, txStale: false }; // 発言ごとに区切ってあるので、区切り直しは要らない
  await updateDoc(doc(db, "episodes", e.id), upd);
  return { ...upd, chunks: Math.ceil(list.length / 150), list };
}
// 字幕の自動処理の入口: まず上の字幕を探し、そのあとAIの直しを並べる
async function autoTx(id, eHint) {
  let e = episodes.find(x => x.id === id) || eHint; if (!e) return;
  if (e.srcName) for (let k = 0; k < 30 && !driveToken; k++) await new Promise(z => setTimeout(z, 500)); // 開いた直後は、音源の読み込みでドライブにつながるのを少し待つ
  try {
    const sw = await ensureFubiTx(e);
    if (sw) {
      const { list, ...flags } = sw; e = { ...(episodes.find(x => x.id === id) || e), ...flags };
      if (ep && ep.id === id) { ep = { ...ep, ...flags }; if (cmt) segLater = { id, list }; else { segs = fixTx(list); fbPlaceKey = ""; if (!$("#selPanel").hidden) { rangePick = null; $("#selPanel").hidden = true; selInfo = null; } if (view.name === "ep") renderEp(); } }
      toast(flags.txFixedBy === "cloud" ? "AIで直し済みの字幕に入れ替えた" : "この版の音源から起こした字幕に入れ替えた", null, null, 6000);
    }
  } catch (x) {}
  if (e.chunks && (!e.txFixed || !e.txSeg)) queueAutoFix(id, e);
}
// 字幕が入ったら、確認なしでAIに直させる(キーが入っている端末だけ)。1本ずつ順番に、裏で進める
const aiBusy = new Set(); let aiQ = Promise.resolve(), aiQn = 0, aiQd = 0, aiHalt = "";
const deviceId = (() => { try { let d = sessionStorage.getItem("onsei-dev"); if (!d) { d = Math.random().toString(36).slice(2, 10); sessionStorage.setItem("onsei-dev", d); } return d; } catch (e) { return "x"; } })();
const seriesScript = sr => { const o = episodes.find(x => x.series === sr && x.scriptUrl); if (o) return o.scriptUrl; try { return localStorage.getItem("onsei-script-" + normName(sr)) || ""; } catch (e) { return ""; } };
function aiNote(t) { const el = $("#aiNote"); el.textContent = t; el.hidden = !t; }
function queueAutoFix(id, eHint) {
  if (!aiKey() || aiBusy.has(id) || !navigator.onLine) return;
  const e0 = episodes.find(x => x.id === id) || eHint; if (!e0 || e0.txNoAuto || (e0.txFixed && e0.txSeg)) return;
  aiBusy.add(id); aiQn++; aiHalt = "";
  aiQ = aiQ.then(async () => {
    const e = episodes.find(x => x.id === id) || eHint;
    try {
      if (aiHalt || !e || e.txNoAuto || (e.txFixed && e.txSeg)) return;
      if (e.txFixing && Date.now() - e.txFixing < 10 * 60 * 1000 && e.txFixingBy !== deviceId) return; // ほかの端末が直している最中
      await updateDoc(doc(db, "episodes", id), { txFixing: Date.now(), txFixingBy: deviceId });
      const label = `${e.series || ""} ${e.no || ""}`.trim(), pct = (a, n) => Math.round(a / Math.max(1, n) * 100);
      if (!e.txFixed) { // 1) 言葉の聞き間違いを直す
        const raw = await rawSegs(id, "transcript"); if (!raw.length) return;
        for (let k = 0; k < 30 && !driveToken; k++) await new Promise(z => setTimeout(z, 500)); // 台本を読むにはドライブにつながっている必要がある。開いた直後は、音源の読み込みでつながるのを少し待つ
        let script = ""; try { script = (await scriptTextFor(e, true)).text; } catch (x) {}
        const r = await aiFixTranscript(fixTx(raw), script, (a, n) => aiNote(`AIが字幕を直している(${aiQd + 1}/${aiQn}本目) ${label} ${pct(a, n)}%`), e);
        await applyTxFix(id, r.changes, e);
        await updateDoc(doc(db, "episodes", id), { txFixN: r.changes.length, txFixing: Date.now() }).catch(() => {});
      }
      if (!(episodes.find(x => x.id === id) || e).txSeg) { // 2) 行を、意味の切れ目で区切り直す(発言ごとに区切ってある字幕は、そのまま)
        const cur = await rawSegs(id, "transcript"); if (!cur.length) return;
        const g = await aiSegTranscript(cur, (a, n) => aiNote(`AIが字幕の行を区切り直している(${aiQd + 1}/${aiQn}本目) ${label} ${pct(a, n)}%`));
        await applyTxSeg(id, g.segs, g.failed, { ...e, txFixed: true });
      }
      await updateDoc(doc(db, "episodes", id), { txFixing: 0 }).catch(() => {});
      if (ep && ep.id === id && view.name === "ep" && !cmt && !(tab === "tx" && document.getSelection()?.toString())) renderEp();
    } catch (x) { aiHalt = x.message || String(x); updateDoc(doc(db, "episodes", id), { txFixing: 0 }).catch(() => {}); }
    finally {
      aiBusy.delete(id); aiQd++;
      if (aiQd >= aiQn) { const n = aiQn; aiQn = aiQd = 0; if (aiHalt) { aiNote("AIの字幕直しが止まった: " + aiHalt); setTimeout(() => { if (!aiQn) aiNote(""); }, 12000); } else { aiNote(""); toast(`AIが字幕を直して、行を区切り直した(${n}本)`); } }
    }
  });
}

// ウルナンムのチャットから字幕を直すための入口(ログイン済みの画面でだけ動く)
window.onsei = {
  list: () => episodes.map(e => ({ id: e.id, series: e.series, no: e.no, title: e.title, tx: !!e.chunks, fixed: !!e.txFixed, script: e.scriptUrl || "" })),
  lines: async id => { const e = episodes.find(x => x.id === id); const raw = await rawSegs(id, "transcript"); return (e && e.txFixed ? raw : reseg(raw)).map(x => fixText(x.t)); },
  fix: async (id, changes) => { const n = await applyTxFix(id, changes); if (view.name === "ep") renderEp(); return n; },
  revert: async id => { await revertTx(id); if (view.name === "ep") renderEp(); return true; },
  dict: () => userDictText,
  setDict: async text => { const b = writeBatch(db); b.set(doc(db, "config", "txdict"), { rules: text, by: me?.email || "", at: Date.now() }); await b.commit(); setUserDict(text); if (view.name === "ep" && ep) { segs = await loadTranscript(ep.id); renderEp(); } return userDict.length; },
  docText: async docId => (await (await gdrive(`files/${docId}/export?mimeType=text/plain`)).text()),
};
let aiOpen = false, aiState = { busy: false, msg: "", changes: null, skipped: 0 };
let scFind = { ep: "", busy: false, msg: "" };
// 台本の欄の下に出す一言(どの台本を使うか・探している最中か・見つからなかったか)
function scNoteHtml() {
  const sc = ep.scriptUrl || seriesScript(ep.series);
  if (scFind.ep === ep.id && scFind.msg) return esc(scFind.msg);
  if (sc) return ep.scriptUrl && ep.scriptName ? `使う台本: <a target="_blank" rel="noopener" href="${esc(sc)}">${esc(ep.scriptName)}</a>${ep.scriptAuto ? "(自動で見つけた)" : ""}` : "";
  return driveToken ? "" : '台本は自動で探す。<button type="button" class="sm" id="aiFind">いま探す</button>';
}
async function kickFind() {
  if (!ep || scFind.busy) return; const id = ep.id, e0 = ep;
  const note = () => { const n = $("#aiScNote"); if (n && ep && ep.id === id) n.innerHTML = scNoteHtml(); };
  scFind = { ep: id, busy: true, msg: "台本を探している…" }; note();
  try {
    const d = await findScript(e0.series);
    if (d) { const up = { scriptUrl: docUrl(d.id), scriptName: d.name, scriptAuto: true }; await updateDoc(doc(db, "episodes", id), up).catch(() => {}); if (ep && ep.id === id) { ep = { ...ep, ...up }; const i = $("#aiScript"); if (i && !i.value.trim()) i.value = up.scriptUrl; } scFind = { ep: id, busy: false, msg: "" }; }
    else scFind = { ep: id, busy: false, msg: "台本は見つからなかった。リンクを貼るか、空のままでも直せる。" };
  } catch (x) { scFind = { ep: id, busy: false, msg: "台本を探せなかった: " + (x.message || x) }; }
  note();
}
function aiPanel() {
  const st = aiState, hasKey = !!aiKey(); const sc = ep.scriptUrl || seriesScript(ep.series);
  if (st.changes) {
    return `<div class="card aip"><b>AIの直し: ${st.changes.length}か所</b>${st.skipped ? ` <span class="meta">言い換えの恐れがある${st.skipped}件は採らなかった</span>` : ""}
     <p class="sub">下が直す前と後。よければ保存する。保存すると、全員の画面でこの字幕になる(元の字幕は控えてあり、戻せる)。</p>
     <div class="diffs">${st.changes.length ? st.changes.map(c => `<div class="diff"><span class="time" data-seek="${segs[c.i]?.s || 0}">${fmt(segs[c.i]?.s)}</span><div><div class="df">${esc(c.from)}</div><div class="dt">${esc(c.to)}</div></div></div>`).join("") : '<p class="empty">直す所は見つからなかった。</p>'}</div>
     <div class="row" style="margin-top:10px">${st.changes.length ? '<button type="button" class="pri" id="aiSave">この内容で保存</button>' : ""}<button type="button" class="ghost" id="aiCancel">やめる</button><span class="meta" id="aiMsg">${esc(st.msg)}</span></div></div>`;
  }
  return `<div class="card aip"><b>AIで字幕を全部直す</b>
    <p class="sub">字幕は、取り込んだときや初めて開いたときに、AIが自動で直す(確認なし)。台本も、ドライブから自動で探して使う。ここは、もう一度直したいときや、元に戻したいときに使う。こちらは保存の前に一覧を見せる。</p>
    ${hasKey ? "" : '<p class="sub" style="color:var(--red);font-weight:700">先に、右上の「設定」→「AIで字幕を直すためのキー」に、Anthropicのキーを入れて。</p>'}
    <label style="margin-top:8px">台本 <span class="hint">ドライブから自動で探す。違っていたら、正しい台本のリンクに貼り替える</span><input id="aiScript" placeholder="https://docs.google.com/document/d/…" value="${esc(sc)}"></label>
    <p class="meta" id="aiScNote" style="margin:4px 0 0">${scNoteHtml()}</p>
    <div class="row" style="margin-top:10px"><button type="button" class="pri" id="aiGo" ${hasKey && !st.busy ? "" : "disabled"}>この回の字幕を直す</button><button type="button" class="sm" id="aiSegBtn" ${hasKey && !st.busy ? "" : "disabled"}>行を区切り直す</button>${ep.txFixed ? '<button type="button" class="sm" id="aiUndo">AIで直す前の字幕に戻す</button>' : ""}<button type="button" class="ghost" id="aiClose">閉じる</button></div>
    <p class="meta" id="aiMsg">${esc(st.msg)}</p>
    ${ep.txSrcName ? `<p class="meta">字幕のもと: ${esc(ep.txSrcName)}(この版の音源から起こしたもの)</p>` : ""}
    <p class="meta">行の区切り: ${ep.txSrc ? "発言ごと(長い発言は文の終わりで分けてある) ✓" : ep.txSeg ? "AIが意味の切れ目で区切り直した ✓" + (ep.txSegFail ? `(${ep.txSegFail}行ぶんは区切り直せず、もとの行のまま)` : "") : "まだ(この回を開いておくと、裏で自動で区切り直す)"}</p></div>`;
}
function bindAi() {
  const msg = t => { aiState.msg = t; const m = $("#aiMsg"); if (m) m.textContent = t; };
  const on = (id, f) => { const el = $(id); if (el) el.onclick = f; };
  on("#aiClose", () => { aiOpen = false; aiState = { busy: false, msg: "", changes: null, skipped: 0 }; renderEp(); });
  on("#aiCancel", () => { aiState = { busy: false, msg: "", changes: null, skipped: 0 }; renderEp(); });
  on("#aiFind", kickFind);
  if (!aiState.changes && !docIdOf(ep.scriptUrl || seriesScript(ep.series)) && driveToken && !scFind.busy && scFind.ep !== ep.id) kickFind(); // 台本が決まっていなければ、開いたときに探しておく
  on("#aiGo", async () => {
    let url = $("#aiScript").value.trim(), found = ""; aiState.busy = true; $("#aiGo").disabled = true;
    try {
      let script = "";
      if (!url) { msg("台本を探している…"); try { const d = await findScript(ep.series); if (d) { url = docUrl(d.id); found = d.name; } } catch (x) {} }
      if (url) {
        const did = docIdOf(url); if (!did) throw new Error("台本は、Googleドキュメントのリンクを貼って");
        msg("台本を読んでいる…"); script = await (await gdrive(`files/${did}/export?mimeType=text/plain`)).text();
        try { localStorage.setItem("onsei-script-" + normName(ep.series), url); } catch (x) {}
        if (ep.scriptUrl !== url) { const up = found ? { scriptUrl: url, scriptName: found, scriptAuto: true } : { scriptUrl: url, scriptName: "", scriptAuto: false }; updateDoc(doc(db, "episodes", ep.id), up).catch(() => {}); ep = { ...ep, ...up }; }
      }
      const r = await aiFixTranscript(segs, script, (a, n) => msg(`AIが読んでいる… ${a}/${n}行`));
      aiState = { busy: false, msg: "", changes: r.changes.sort((x, y) => x.i - y.i), skipped: r.skipped }; renderEp();
    } catch (x) { aiState.busy = false; msg(x.message || String(x)); const g = $("#aiGo"); if (g) g.disabled = false; }
  });
  on("#aiSegBtn", async () => {
    const id = ep.id, e0 = ep; aiState.busy = true; $("#aiSegBtn").disabled = true;
    try { const cur = e0.txFixed ? await rawSegs(id, "transcript") : fixTx(await rawSegs(id, "transcript")); const g = await aiSegTranscript(cur, (a, n) => msg(`AIが行を区切り直している… ${a}/${n}行`)); aiState.busy = false; aiState.msg = g.failed ? `区切り直した(${g.failed}行ぶんは、もとの行のまま)` : "区切り直した"; await applyTxSeg(id, g.segs, g.failed, e0); if (ep && ep.id === id) renderEp(); }
    catch (x) { aiState.busy = false; msg(x.message || String(x)); const g = $("#aiSegBtn"); if (g) g.disabled = false; }
  });
  on("#aiSave", async () => { const b = $("#aiSave"); b.disabled = true; msg("保存中…"); try { const n = aiState.changes.length; await aiApply(aiState.changes); aiOpen = false; aiState = { busy: false, msg: "", changes: null, skipped: 0 }; renderEp(); toast(`字幕を${n}か所直した`); } catch (x) { b.disabled = false; msg("保存できなかった: " + (x.message || x)); } });
  on("#aiUndo", async () => { msg("戻している…"); try { await aiRevert(); aiState.msg = "AIで直す前の字幕に戻した"; renderEp(); } catch (x) { msg(x.message || String(x)); } });
  document.querySelectorAll(".aip [data-seek]").forEach(el => el.onclick = () => { seek(+el.dataset.seek - 1); audio.play().catch(() => {}); });
}

/* ---------- 状態 ---------- */
let me = null, episodes = [], view = { name: "home" }, ep = null, segs = [], items = [], unsubItems = null, unsubEps = null, tab = "tx", curSeg = -1;
let fltKind = new Set(), fltDec = new Set(), fltWho = new Set();
const audio = $("#audio");

/* ---------- 起動とログイン ---------- */
function setNet() { const n = $("#net"); n.textContent = navigator.onLine ? "" : "オフライン"; n.classList.toggle("off", !navigator.onLine); }
addEventListener("online", setNet); addEventListener("offline", setNet); setNet();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

onAuthStateChanged(auth, u => {
  if (u && !/@coten\.co\.jp$/i.test(u.email || "")) { signOut(auth); banner("COTENのアカウント(@coten.co.jp)でログインして。"); return; }
  me = u; if (u) banner(""); // 一度閉じたログイン画面の「ログインできなかった」が、成功したあとも残らないように
  $("#who").innerHTML = u ? `${esc(u.displayName || u.email)} <button class="sm ghost" id="out">ログアウト</button>` : "";
  if (u) { $("#out").onclick = () => { sessionStorage.removeItem(TOKEN_KEY); $("#setDlg").close(); signOut(auth); }; startData(); route(); refreshSaved(); }
  else { if (unsubEps) unsubEps(); renderLogin(); }
});
function renderLogin() {
  $("#player").hidden = true;
  $("#app").innerHTML = `<h1>オベロス</h1><p class="sub">COTEN RADIOの音声チェック用アプリ。音源を聞きながら、文字起こしの上で直す箇所を選んで指示を作るアプリ。COTENのGoogleアカウントでログインする。</p><button class="pri" id="login">Googleでログイン</button>`;
  $("#login").onclick = async () => { try { await connectDrive(); } catch (e) { banner("ログインできなかった(" + (e.code || e.message) + ")"); } };
}
function startData() {
  if (unsubEps) return;
  getDoc(doc(db, "progress", me.email)).then(d => { if (d.exists()) { posCloud = d.data() || {}; if (view.name === "home") renderHome(); } }).catch(() => {});
  getDoc(doc(db, "config", "txdict")).then(d => { if (d.exists()) { setUserDict(d.data().rules); if (view.name === "ep" && ep) loadTranscript(ep.id).then(x => { segs = x; renderEp(); }).catch(() => {}); } }).catch(() => {});
  unsubEps = onSnapshot(query(collection(db, "episodes"), orderBy("createdAt", "desc")), s => { episodes = s.docs.map(d => ({ id: d.id, ...d.data() })); if (view.name === "home") renderHome(); }, e => banner("データを読めなかった(" + e.code + ")"));
}
addEventListener("hashchange", route);
function route() {
  if (!me) return;
  const h = location.hash.replace(/^#/, "");
  if (h.startsWith("ep-")) openEpisode(h.slice(3)); else if (h === "new") renderNew(); else { view = { name: "home" }; closeEpisode(); renderHome(); }
}

/* ---------- ホーム ---------- */
let editMode = false, pick = new Set(), delArmed = false;
async function deleteEpisode(id) {
  const e = episodes.find(x => x.id === id);
  for (const col of ["transcript", "revTranscript", "items"]) {
    const sn = await getDocs(collection(db, "episodes", id, col)); let b = writeBatch(db), n = 0;
    for (const d of sn.docs) { b.delete(d.ref); if (++n % 400 === 0) { await b.commit(); b = writeBatch(db); } }
    await b.commit();
  }
  await deleteDoc(doc(db, "episodes", id));
  // 端末に保存した音源も消す(ほかのエピソードが同じ音源を使っていなければ)
  if (e && e.driveFileId && !episodes.some(x => x.id !== id && !pick.has(x.id) && x.driveFileId === e.driveFileId)) { try { await idbDel(e.driveFileId); savedKeys.delete(e.driveFileId); } catch (x) {} }
}
// 一覧に出す各回の状態
function epStatus(e) { const h = heardOf(e.id); if (e.done) return ["確認済み", "ok"]; if (e.postedAt) return ["投稿済み", "who-ai"]; if ((e.mineN || 0) > 0) return [`指示あり ${e.mineN}`, "org"]; if (h && h.max > 5) return ["聞いている途中", "warn"]; return ["未着手", ""]; }
const statusSum = eps => { const c = {}; eps.forEach(e => { const k = epStatus(e)[0].replace(/\s\d+$/, ""); c[k] = (c[k] || 0) + 1; }); return ["確認済み", "投稿済み", "指示あり", "聞いている途中", "未着手"].filter(k => c[k]).map(k => `${k} ${c[k]}`).join("　"); };
function renderHome() {
  $("#player").hidden = true;
  if (driveToken) { try { titlesSoon(); inboxSoon(); fubiSoon(); } catch (e) {} } // ドライブにつながっていれば、自動で見に行く(題名・取り込み口は数分に1回まで、FUBIの置き場は1日1回)
  if (!episodes.length) editMode = false;
  [...pick].forEach(id => { if (!episodes.some(e => e.id === id)) pick.delete(id); });
  const by = {}; episodes.forEach(e => (by[e.series || "(シリーズなし)"] ??= []).push(e));
  const row = e => { const st = epStatus(e), h = heardOf(e.id), heard = h && h.max > 5 ? (h.max >= h.d - 10 ? "聞き終わった" : Math.round(h.max / h.d * 100) + "%まで聞いた") : "";
    const inner = `<span class="no">${esc(e.no || "")}</span><span class="epm"><span class="ept">${esc(e.title || "(タイトルなし)")}</span><span class="meta">${[e.duration ? fmt(e.duration) : "", heard, e.backlogKey ? "Backlog " + esc(String(e.backlogKey).replace(/^.*-/, "#")) : ""].filter(Boolean).join("　")}</span><span class="flags"><span class="tag st ${st[1]}">${esc(st[0])}</span>${e.fbPending ? `<span class="tag">未判断の指摘 ${e.fbPending}</span>` : ""}${e.chunks ? "" : '<span class="tag warn">文字起こしなし</span>'}${e.ver ? `<span class="tag">第${e.ver}版</span>` : ""}${e.titleProv ? '<span class="tag org">題名は案</span>' : ""}${savedKeys.has(e.driveFileId) ? '<span class="tag">端末に保存済み</span>' : ""}</span></span>`;
    return editMode ? `<label class="ep pickrow"><input type="checkbox" data-pick="${esc(e.id)}" ${pick.has(e.id) ? "checked" : ""}>${inner}</label>` : `<a class="ep" href="#ep-${esc(e.id)}">${inner}<span class="chev" aria-hidden="true">›</span></a>`; };
  $("#app").innerHTML = `<div class="row" style="justify-content:space-between"><h1>エピソード</h1><span class="row">${episodes.length ? `<button type="button" class="ghost" id="editBtn">${editMode ? "やめる" : "選んで削除"}</button>` : ""}${editMode ? "" : '<a class="btn pri" href="#new">＋ 追加</a>'}</span></div>` +
    (!editMode && !driveToken && navigator.onLine ? `<p class="meta ttlrow">ドライブにまだつながっていない。<button type="button" class="sm" id="driveGo">つないで、FUBIの新しい音源と字幕を確認する</button></p>` : "") +
    (!editMode && episodes.some(e => e.titleProv || !e.title) ? `<p class="meta ttlrow">題名がまだ案か空の回がある。<button type="button" class="sm" id="ttlBtn">最新の題名を取り込む</button></p>` : "") +
    (editMode ? `<p class="meta">消したいエピソードにチェックを入れる。消えるのは、このアプリの中の登録・文字起こし・指摘・指示と、端末に保存した音源。ドライブにある元の音源ファイルは消えない。</p><div class="row"><button type="button" class="sm" id="pickAll">${episodes.every(e => pick.has(e.id)) ? "全部外す" : `全部選ぶ(${episodes.length}本)`}</button></div>` : "") +
    (episodes.length ? Object.entries(by).map(([s, eps]) => `<section class="series"><div class="row" style="justify-content:space-between"><h2>${esc(s)}</h2>${editMode ? `<button type="button" class="sm ghost" data-all="${esc(s)}">このシリーズを全部選ぶ</button>` : ""}</div><div class="meta sersum">${statusSum(eps)}</div>${eps.sort((a, b) => String(a.no).localeCompare(String(b.no), "ja", { numeric: true })).map(row).join("")}</section>`).join("") : `<p class="empty">まだエピソードがない。「＋ 追加」から作って。</p>`) +
    (!editMode && episodes.length ? `<p class="meta inboxrow"><button type="button" class="sm" id="inboxBtn">ウルナンムが用意した指摘を取り込む</button> <button type="button" class="sm" id="fubiBtn">FUBIの新しい音源をいま確認する</button><br><span class="hint">ウルナンム(Claudeのチャット)に頼んだ指摘を、ドライブから読んで各回に入れる。橋本さんの指摘や、AIチェックの指摘など。何度押しても二重には入らない。FUBIの新しい音源は自動で確認している(${fubiHot() ? "いまは届きそうな時期なので、1時間に1回" : "いまは1日1回。届きそうな時期になると1時間に1回"})。</span></p>` : "") +
    (editMode ? `<div class="delbar"><button type="button" class="danger" id="delGo" ${pick.size ? "" : "disabled"}>${delArmed ? `本当に ${pick.size} 本を削除する(元に戻せない)` : `選んだ ${pick.size} 本を削除`}</button><span class="meta" id="delMsg"></span></div>` : "");
  const eb = $("#editBtn"); if (eb) eb.onclick = () => { editMode = !editMode; pick.clear(); delArmed = false; renderHome(); };
  const dg = $("#driveGo"); if (dg) dg.onclick = async () => { dg.disabled = true; dg.textContent = "つないでいる…"; try { await connectDrive(); } catch (x) { toast("ドライブにつなげなかった: " + (x.message || x)); } if (view.name === "home") renderHome(); };
  const fbn = $("#fubiBtn"); if (fbn) fbn.onclick = async () => { fbn.disabled = true; fbn.textContent = "ドライブを見ている…"; try { const r = await watchFubi(true); fubiMark(r); toast(fubiMsg(r) || "新しい音源はなかった", null, null, 8000); } catch (x) { toast("確認できなかった: " + (x.message || x), null, null, 8000); } if (view.name === "home") renderHome(); };
  const ib = $("#inboxBtn"); if (ib) ib.onclick = async () => { ib.disabled = true; ib.textContent = "ドライブを見ている…"; try { const r = await checkInbox(true); toast(r.n ? `指摘を${r.n}件取り込んだ(${r.eps}本)` : "新しく取り込むものはなかった", null, null, 8000); } catch (x) { toast("取り込めなかった: " + (x.message || x), null, null, 8000); } if (view.name === "home") renderHome(); };
  const tb = $("#ttlBtn"); if (tb) tb.onclick = async () => { tb.disabled = true; tb.textContent = "取り込み中…"; try { const n = await refreshTitles(true); toast(n ? `題名を${n}本更新した` : "新しい題名はなかった"); } catch (x) { toast("題名を取り込めなかった: " + (x.message || x)); } if (view.name === "home") renderHome(); };
  if (!editMode) return;
  document.querySelectorAll("[data-pick]").forEach(cb => cb.onchange = () => { cb.checked ? pick.add(cb.dataset.pick) : pick.delete(cb.dataset.pick); delArmed = false; renderHome(); });
  document.querySelectorAll("[data-all]").forEach(b => b.onclick = () => { const ids = (by[b.dataset.all] || []).map(e => e.id); const all = ids.every(i => pick.has(i)); ids.forEach(i => all ? pick.delete(i) : pick.add(i)); delArmed = false; renderHome(); });
  $("#pickAll").onclick = () => { const all = episodes.every(e => pick.has(e.id)); pick.clear(); if (!all) episodes.forEach(e => pick.add(e.id)); delArmed = false; renderHome(); };
  $("#delGo").onclick = async () => {
    if (!delArmed) { delArmed = true; renderHome(); return; }
    const ids = [...pick]; const g = $("#delGo"); g.disabled = true; let n = 0;
    try { for (const id of ids) { $("#delMsg").textContent = `${++n}/${ids.length} 本目を削除中…`; await deleteEpisode(id); pick.delete(id); } toast(`${ids.length}本を削除した`); }
    catch (x) { banner("削除の途中で止まった: " + (x.message || x)); setTimeout(() => banner(""), 5000); }
    delArmed = false; editMode = false; pick.clear(); renderHome();
  };
}
/* ---------- 追加: フォルダからまとめて取り込む ---------- */
const TX_FOLDER = "1lweRhqEZpEZXpmHC15KpL7v1EPjn6rr-"; // 共有ドライブ「coten radio 文字起こし」(放送済みの回のTSV)
const folderIdOf = u => { const m = String(u || "").match(/\/folders\/([A-Za-z0-9_-]{20,})/) || String(u || "").match(/[?&]id=([A-Za-z0-9_-]{20,})/); return m ? m[1] : (/^[A-Za-z0-9_-]{25,}$/.test(String(u || "").trim()) ? String(u).trim() : null); };
async function gdrive(path) {
  if (!driveToken) await connectDrive();
  const go = () => fetch("https://www.googleapis.com/drive/v3/" + path, { headers: { Authorization: "Bearer " + driveToken } });
  let r = await go(); if (r.status === 401) { await connectDrive(); r = await go(); }
  if (!r.ok) throw new Error(r.status === 404 ? "ドライブで見つからない(リンクと閲覧権限を確かめて)" : "ドライブから読めなかった(" + r.status + ")");
  return r;
}
async function driveList(q, fields) {
  const out = []; let tok = "";
  do { const j = await (await gdrive(`files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent("nextPageToken,files(" + fields + ")")}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${tok ? "&pageToken=" + encodeURIComponent(tok) : ""}`)).json(); out.push(...(j.files || [])); tok = j.nextPageToken || ""; } while (tok && out.length < 5000);
  return out;
}
const AUDIO_RE = /\.(mp3|m4a|wav|aac|flac|ogg|mp4)$/i;
// FUBIのファイル名の決まり: 「s51_06_ピーターティール-01.mp3」= 通し番号_回_シリーズ名-版
function parseAudioName(name) {
  const base = String(name).replace(/\.[a-z0-9]+$/i, "");
  const m = base.match(/^(.*?)(?:^|_)((?:s|ショート|番外編?|特別編?)\s*\d+)_(\d{1,3})_(.+?)(?:-(\d{1,2}))?$/i);
  if (m) return { prefix: m[1].replace(/_+$/, ""), code: m[2], n: +m[3], no: "#" + (+m[3]), series: (/^ショート/.test(m[2]) ? "ショート " : "") + m[4], name: m[4], ver: m[5] ? +m[5] : 0 };
  const k = base.match(/^(.+?)[_\s-]*#?(\d{1,3})(?:-(\d{1,2}))?$/);
  if (k) return { prefix: "", code: "", n: +k[2], no: "#" + (+k[2]), series: k[1].replace(/[_\s-]+$/, ""), name: k[1], ver: k[3] ? +k[3] : 0 };
  return { prefix: "", code: "", n: 0, no: "", series: base, name: base, ver: 0 };
}
const normName = s => String(s || "").normalize("NFKC").replace(/[\s・･_\-―—]/g, "").toLowerCase();
// 放送版の文字起こし(TSV)の題名「【特別編】題名【COTEN RADIO ピーター・ティール編5】.tsv」から、題名と回を取る
function parseTxName(name) {
  const base = String(name).replace(/\.tsv$/i, ""); const m = base.match(/【[^【】]*?COTEN[\s_]*RADIO[^【】]*?\s*([^【】\s][^【】]*?)編\s*(\d+)\s*】\s*$/i);
  if (!m) return null;
  return { series: m[1].replace(/^ショート\s*/, ""), n: +m[2], title: base.replace(/【[^【】]*】\s*$/, "").replace(/^\s*[【＜<][^】＞>]*[】＞>]\s*/, "").trim() };
}
let txIndex = null;
async function loadTxIndex() {
  if (txIndex) return txIndex;
  try { txIndex = (await driveList(`'${TX_FOLDER}' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'`, "id,name,mimeType")).filter(f => /\.tsv$/i.test(f.name)).map(f => ({ id: f.id, ...(parseTxName(f.name) || {}) })).filter(f => f.series); }
  catch (e) { txIndex = []; }
  return txIndex;
}
const findTx = (idx, c) => idx.find(t => t.n === c.n && (normName(t.series) === normName(c.name) || normName(t.series).includes(normName(c.name)) || normName(c.name).includes(normName(t.series))));
// Backlogの課題キー(この端末にAPIキーが入っているときだけ)
async function blFindKeys(seriesName) {
  const key = blKey(); if (!key) return [];
  try {
    const p = await (await fetch(`${BL}/projects/CR_EDITING_UPLOADING?apiKey=${encodeURIComponent(key)}`)).json(); if (!p.id) return [];
    const r = await fetch(`${BL}/issues?apiKey=${encodeURIComponent(key)}&projectId[]=${p.id}&keyword=${encodeURIComponent(seriesName)}&count=100&sort=created&order=desc`);
    const j = await r.json(); return Array.isArray(j) ? j.map(i => ({ key: i.issueKey, summary: i.summary || "" })) : [];
  } catch (e) { return []; }
}
const pickBl = (list, c) => { const re = new RegExp("(^|[^0-9])0*" + c.n + "([^0-9]|$)"); const hit = list.find(i => normName(i.summary).includes(normName(c.name)) && re.test(i.summary.replace(/CR_EDITING_UPLOADING-\d+/g, ""))); return hit ? hit.key : ""; };

// 放送前の回の題名: 政光さんのドキュメント「〇〇 タイトル＆概要欄」から取る(★=決定、◎=案)
function parseTitleDoc(text) {
  const out = {}; let cur = null;
  for (const raw of String(text).replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n")) {
    const l = raw.trim(); if (!l) continue;
    if (/^概要欄/.test(l)) break;
    const n = l.match(/^[#＃]?\s*(\d{1,2})\s*$/); if (n) { cur = +n[1]; continue; }
    if (/^番外編/.test(l)) { cur = null; continue; }
    const m = l.match(/^([★◎])\s*(.+)$/); if (!m || cur === null) continue;
    const o = out[cur] ??= { star: "", first: "" };
    if (m[1] === "★") o.star ||= m[2].trim(); else o.first ||= m[2].trim();
  }
  return out;
}
let titleDocs = null; const titleCache = {};
async function titlesFor(seriesName) {
  const key = normName(seriesName); if (titleCache[key]) return titleCache[key];
  try {
    titleDocs ??= await driveList("name contains 'タイトル' and mimeType='application/vnd.google-apps.document' and trashed=false", "id,name,modifiedTime");
    // 「アベドとユヌス」と「ユヌスとアベド」のように順番が違っても拾えるよう、名前を「と」で分けて照らす
    const parts = String(seriesName).normalize("NFKC").split(/[と&＆・\s_]+/).map(normName).filter(p => p.length >= 2);
    const hit = titleDocs.filter(d => { const dn = normName(d.name); return dn.includes(key) || (parts.length && parts.every(p => dn.includes(p))); }).sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0];
    if (!hit) return (titleCache[key] = {});
    const t = await (await gdrive(`files/${hit.id}/export?mimeType=text/plain`)).text();
    return (titleCache[key] = parseTitleDoc(t));
  } catch (e) { return {}; }
}

// 登録済みの回の題名を、政光さんのドキュメントの今の内容に合わせる(★が付いたら決定の題名に、案が変わったら新しい案に)
let titlesAt = 0;
async function refreshTitles(force) {
  if (!navigator.onLine || !episodes.length || (!driveToken && !force)) return 0;
  const strip = x => String(x || "").replace(/^ショート\s*/, "");
  const want = episodes.filter(e => e.series && (e.titleProv || !e.title) && /\d/.test(e.no || "")); if (!want.length) return 0;
  titlesAt = Date.now(); titleDocs = null; let n = 0;
  for (const nm of [...new Set(want.map(e => strip(e.series)))].slice(0, 8)) {
    delete titleCache[normName(nm)]; const td = await titlesFor(nm);
    for (const e of want.filter(x => strip(x.series) === nm)) {
      const t2 = td[parseInt(String(e.no).replace(/[^\d]/g, ""), 10)]; if (!t2) continue;
      const title = t2.star || t2.first, prov = !t2.star; if (!title || (title === e.title && prov === !!e.titleProv)) continue;
      await updateDoc(doc(db, "episodes", e.id), { title, titleProv: prov }); n++;
    }
  }
  return n;
}
// ドライブにつながったついでに、題名も見直す(10分に1回まで。ログイン画面は出さない)
function titlesSoon() { if (Date.now() - titlesAt < 10 * 60 * 1000) return; titlesAt = Date.now(); setTimeout(() => refreshTitles(false).then(n => { if (n) toast(`題名を${n}本更新した`); }).catch(() => {}), 1500); }

/* ---------- ウルナンム(チャット)からの取り込み ----------
   ウルナンムは、アプリの中のデータを直接は書けない。そこで、龍之介のドライブの決まったフォルダ「オベロス_取り込み」に
   指摘などをファイルで置き、アプリがドライブにつながったときに読んで取り込む。取り込み済みは config/inbox に覚える */
const INBOX = "1OQOh90UxyMQWl36af9n5RBJgGNo-3CHl";
let inboxAt = 0;
async function checkInbox(force) {
  if (!navigator.onLine || !me || !episodes.length || (!driveToken && !force)) return { n: 0, eps: 0 };
  inboxAt = Date.now();
  const files = (await driveList(`'${INBOX}' in parents and trashed=false`, "id,name,modifiedTime")).filter(f => /\.json$/i.test(f.name)).sort((a, b) => String(a.modifiedTime).localeCompare(String(b.modifiedTime)));
  if (!files.length) return { n: 0, eps: 0 };
  const st = await getDoc(doc(db, "config", "inbox")).catch(() => null); const done = st && st.exists() ? (st.data().done || {}) : {};
  const numOf = x => parseInt(String(x).replace(/[^\d]/g, ""), 10); let n = 0, eps = 0;
  for (const f of files) {
    if (files.length && Object.keys(done).some(k => k.startsWith(f.id + "_")) && done[f.id + "_all"]) continue;
    let j; try { j = await (await gdrive(`files/${f.id}?alt=media&supportsAllDrives=true`)).json(); } catch (e) { continue; }
    if (!j || j.type !== "onsei-inbox" || !Array.isArray(j.episodes)) continue;
    let left = 0;
    for (let k = 0; k < j.episodes.length; k++) {
      const key = `${f.id}_${k}`; if (done[key]) continue;
      const d = j.episodes[k];
      const e = episodes.find(x => d.backlogKey && x.backlogKey === d.backlogKey) || episodes.find(x => normName(String(x.series || "").replace(/^ショート\s*/, "")) === normName(d.series) && numOf(x.no) === numOf(d.no));
      if (!e) { left++; continue; } // まだ登録されていない回は、登録されたあとで取り込む
      const old = await getDocs(collection(db, "episodes", e.id, "items")); const b = writeBatch(db); let cnt = 0;
      for (const fb of d.feedback || []) {
        const kind = ["hashimoto", "ai", "other"].includes(fb.kind) ? fb.kind : "other";
        old.forEach(x => { const v = x.data(); if (v.kind === kind && v.src === "inbox") b.delete(x.ref); });
        parseBacklog(fb.text || "", kind).slice(0, 200).forEach(a => { b.set(doc(collection(db, "episodes", e.id, "items")), { ...a, decision: null, reply: "", by: fb.by || "", src: "inbox", srcFile: f.id, createdAt: Date.now() }); cnt++; });
      }
      if (d.backlogKey && !e.backlogKey) b.update(doc(db, "episodes", e.id), { backlogKey: d.backlogKey });
      b.set(doc(db, "config", "inbox"), { done: { [key]: Date.now() } }, { merge: true });
      await b.commit(); done[key] = Date.now(); n += cnt; eps++;
    }
    if (!left) { const b = writeBatch(db); b.set(doc(db, "config", "inbox"), { done: { [f.id + "_all"]: Date.now() } }, { merge: true }); await b.commit().catch(() => {}); }
  }
  return { n, eps };
}
function inboxSoon() { if (Date.now() - inboxAt < 5 * 60 * 1000) return; inboxAt = Date.now(); setTimeout(() => checkInbox(false).then(r => { if (r.n) toast(`ウルナンムからの指摘を${r.n}件取り込んだ(${r.eps}本)`, null, null, 8000); }).catch(() => {}), 2500); }

let cand = [], candMsg = "";
// FUBIが編集済みの音源を置く場所を、自動で見に行く。共有ドライブの「10_本編」の下に、シリーズごとのフォルダ(例: s52_アベドとユヌス)があり、最新の版がその直下、古い版は中の old に入る
const FUBI_ROOT = "1yZiUIi9JElcr_zuag4TUdbEq8pmvrJLW";
let fubiAt = 0, fubiBusy = false;
async function watchFubi(force) {
  if (fubiBusy || !navigator.onLine || !me || (!driveToken && !force)) return { n: 0, rp: 0 };
  fubiBusy = true; fubiAt = Date.now();
  try {
    const since = new Date(Date.now() - 30 * 864e5).toISOString(); // この30日に動きのあったシリーズだけ見る
    const folders = (await driveList(`'${FUBI_ROOT}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false and modifiedTime > '${since}'`, "id,name,modifiedTime")).filter(f => /^s\d+_/i.test(f.name));
    const hot = folders.some(f => Date.now() - (Date.parse(f.modifiedTime || "") || 0) < 14 * 864e5); // この2週間にシリーズのフォルダに動きがあった(作られた・音源が置かれた)＝まだ届きそうな時期
    const rows = [];
    for (const fo of folders.slice(0, 6)) {
      const list = await driveList(`'${fo.id}' in parents and trashed=false`, "id,name,mimeType,size,modifiedTime,createdTime");
      list.forEach(f => { if (f.mimeType !== "application/vnd.google-apps.folder" && (AUDIO_RE.test(f.name) || /^audio\//.test(f.mimeType))) rows.push({ ...parseAudioName(f.name), fileName: f.name, driveFileId: f.id, size: +f.size || 0, mtime: f.modifiedTime || "", ctime: Date.parse(f.createdTime || f.modifiedTime || "") || 0 }); });
    }
    if (!rows.length) return { n: 0, rp: 0, hot };
    const keep = cand, now = Date.now(); // 取り込みの画面で候補を見ている最中かもしれないので、あとで戻す
    try {
      await finishCand(rows, await loadTxIndex());
      // 自動で入れるのは2つだけ: まだ登録のない回(この3週間に置かれたもの)／登録済みの回の、登録したあとに置かれた新しい版
      cand.forEach(c => { const cur = c.replaces ? episodes.find(e => e.id === c.replaces) : null; c.on = c.on && !c.done && c.n > 0 && (cur ? c.ctime > (cur.verAt || cur.createdAt || 0) : now - c.ctime < 21 * 864e5); });
      const n = cand.filter(c => c.on).length, rp = cand.filter(c => c.on && c.replaces).length;
      if (n) await importCand(() => {});
      return { n, rp, hot };
    } finally { cand = keep; }
  } finally { fubiBusy = false; }
}
// 自動で見に行く間隔: 音源が届きそうな時期は1時間に1回、それ以外は1日1回(端末ごと)
// 届きそうな時期 = FUBIのシリーズのフォルダにこの2週間で動きがあった／指示を投稿したのに、まだ新しい版が来ていない回がある
const FUBI_AT = "onsei-fubi-at", FUBI_HOT = "onsei-fubi-hot", dayOf = t => new Date(t).toLocaleDateString("sv");
const fubiMsg = r => r.n ? `FUBIのフォルダから${r.n}本を取り込んだ` + (r.rp ? `(うち新しい版への差し替え${r.rp}本)` : "") : "";
const fubiWaiting = () => { const now = Date.now(); return episodes.some(e => e.postedAt && !e.done && (e.verAt || 0) < e.postedAt && now - e.postedAt < 21 * 864e5); };
const fubiHot = () => { let h = false; try { h = localStorage.getItem(FUBI_HOT) === "1"; } catch (e) {} return h || fubiWaiting(); };
function fubiMark(r) { if (!r || r.hot === undefined) return; try { localStorage.setItem(FUBI_AT, String(Date.now())); localStorage.setItem(FUBI_HOT, r.hot ? "1" : "0"); } catch (e) {} }
function fubiSoon() {
  let last = 0; try { last = +localStorage.getItem(FUBI_AT) || 0; } catch (e) {}
  const now = Date.now(), due = fubiHot() ? now - last >= 60 * 60 * 1000 : dayOf(last) !== dayOf(now);
  if (!due || fubiBusy || now - fubiAt < 5 * 60 * 1000) return; fubiAt = now;
  setTimeout(() => watchFubi(false).then(r => { fubiMark(r); if (r.n) { toast(fubiMsg(r), null, null, 9000); if (view.name === "home") renderHome(); } }).catch(() => {}), 3500);
}
setInterval(() => { if (driveToken && me && !document.hidden) { try { fubiSoon(); } catch (e) {} } }, 10 * 60 * 1000); // 開いたままのときも、間隔が来たら見に行く

async function scanFolder(link) {
  const fid = folderIdOf(link); if (!fid) throw new Error("フォルダのリンクを貼って(https://drive.google.com/drive/folders/…)");
  const files = []; const queue = [fid]; let seen = 0;
  while (queue.length && seen < 60) { const id = queue.shift(); seen++; const list = await driveList(`'${id}' in parents and trashed=false`, "id,name,mimeType,size,modifiedTime"); list.forEach(f => { if (f.mimeType === "application/vnd.google-apps.folder") queue.push(f.id); else if (AUDIO_RE.test(f.name) || /^audio\//.test(f.mimeType)) files.push(f); }); }
  if (!files.length) throw new Error("このフォルダに音声ファイルが見つからなかった");
  try { localStorage.setItem("onsei-last-folder", link); } catch (e) {}
  const idx = await loadTxIndex();
  const rows = files.map(f => ({ ...parseAudioName(f.name), fileName: f.name, driveFileId: f.id, size: +f.size || 0, mtime: f.modifiedTime || "" }));
  await finishCand(rows, idx);
}
async function finishCand(rows, idx) {
  // 同じ回に版がいくつもあれば、いちばん新しい版だけ選んでおく
  const best = {}; rows.forEach(r => { const k = normName(r.name) + "#" + r.n; if (!r.prefix && (!best[k] || r.ver > best[k].ver || (r.ver === best[k].ver && r.mtime > best[k].mtime))) best[k] = r; });
  const seenId = new Set(); const names = [...new Set(rows.map(r => r.name))]; const bl = {};
  for (const n of names.slice(0, 6)) bl[n] = await blFindKeys(n);
  const td = {}; if (navigator.onLine) for (const n of names.slice(0, 6)) td[n] = await titlesFor(n);
  cand = rows.filter(r => !seenId.has(r.driveFileId) && seenId.add(r.driveFileId)).map(r => {
    const k = normName(r.name) + "#" + r.n; const tx = r.n ? findTx(idx, r) : null; const done = episodes.some(e => e.driveFileId === r.driveFileId);
    const t2 = !tx && r.n && td[r.name] ? td[r.name][r.n] : null;
    // 同じシリーズ・同じ回がもう登録されていれば、新しく作らずに「差し替え」にする
    const cur = !done && r.n ? episodes.find(e => normName(e.series) === normName(r.series) && e.no === r.no) : null;
    const curVer = cur ? (cur.ver || parseAudioName(cur.srcName || "").ver || 0) : 0, newer = !!cur && curVer > 0 && r.ver > curVer;
    return { ...r, tx, title: tx ? tx.title : t2 ? (t2.star || t2.first) : "", titleProv: !tx && !!t2 && !t2.star && !!t2.first, backlogKey: r.n ? pickBl(bl[r.name] || [], r) : "", done, replaces: cur ? cur.id : "", curVer, newer, on: !done && best[k] === r && (!cur || newer) };
  }).sort((a, b) => a.series.localeCompare(b.series, "ja") || a.n - b.n || b.ver - a.ver);
}
async function importCand(onProg) {
  const list = cand.filter(c => c.on && !c.done); let i = 0;
  for (const c of list) {
    onProg(`${++i}/${list.length} 本目を登録中…`);
    const fileId = c.file ? "local-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) : c.driveFileId;
    if (c.file) await idbPut(fileId, c.file);
    const cur = c.replaces ? episodes.find(e => e.id === c.replaces) : null;
    if (cur) { // 音源だけ新しい版に差し替える。指示・指摘・コメントはそのまま残す
      const upd = { driveFileId: fileId, driveUrl: c.file ? "" : `https://drive.google.com/file/d/${c.driveFileId}/view`, localOnly: !!c.file, ver: c.ver || 0, srcName: c.fileName, verAt: Date.now(), done: false, prevVers: [...(cur.prevVers || []), { ver: cur.ver || 0, driveFileId: cur.driveFileId || "", srcName: cur.srcName || "", at: Date.now() }].slice(-8) };
      if ((!cur.title || cur.titleProv) && c.title) { upd.title = c.title; upd.titleProv = !!c.titleProv; }
      if (!cur.backlogKey && c.backlogKey) upd.backlogKey = c.backlogKey;
      let gotTx = false;
      if (c.tx) { try { const t = await (await gdrive(`files/${c.tx.id}?alt=media&supportsAllDrives=true`)).text(); await saveTranscript(cur.id, parseTranscript(t, "x.tsv")); gotTx = true; } catch (e) {} }
      if (gotTx) { upd.txFixed = false; upd.txNoAuto = false; upd.txStale = false; } else if (cur.chunks) upd.txStale = true;
      await updateDoc(doc(db, "episodes", cur.id), upd);
      try { if (cur.driveFileId && cur.driveFileId !== fileId) { await idbDel(cur.driveFileId); savedKeys.delete(cur.driveFileId); } } catch (e) {}
      autoTx(cur.id, { ...cur, ...upd, chunks: gotTx ? 1 : cur.chunks });
      c.done = true; c.on = false; continue;
    }
    const r = await addDoc(collection(db, "episodes"), { series: c.series, no: c.no, title: c.title || "", driveFileId: fileId, driveUrl: c.file ? "" : `https://drive.google.com/file/d/${c.driveFileId}/view`, localOnly: !!c.file, backlogKey: c.backlogKey || "", ver: c.ver || 0, titleProv: !!c.titleProv, srcName: c.fileName, createdAt: Date.now() + i, createdBy: me.email, chunks: 0 });
    if (c.tx) { try { const t = await (await gdrive(`files/${c.tx.id}?alt=media&supportsAllDrives=true`)).text(); await saveTranscript(r.id, parseTranscript(t, "x.tsv")); } catch (e) {} }
    autoTx(r.id, { id: r.id, series: c.series, no: c.no, title: c.title || "", srcName: c.fileName, chunks: c.tx ? 1 : 0 });
    c.done = true; c.on = false;
  }
  return list.length;
}
const candGoLabel = () => { const on = cand.filter(c => c.on && !c.done), rp = on.filter(c => c.replaces).length; return rp ? `選んだ ${on.length} 本を登録(うち差し替え ${rp} 本)` : `選んだ ${on.length} 本を登録`; };
function candTable() {
  if (!cand.length) return "";
  const mb = n => n ? Math.round(n / 1048576) + "MB" : "";
  return `<div class="cands">${cand.map((c, i) => `<label class="cand${c.done ? " done" : ""}"><input type="checkbox" data-ci="${i}" ${c.on ? "checked" : ""} ${c.done ? "disabled" : ""}><span class="cm"><span class="ct"><b>${esc(c.series)} ${esc(c.no)}</b> ${esc(c.title)}</span><span class="flags">${c.done ? '<span class="tag">登録済み</span>' : ""}${c.ver ? `<span class="tag">第${c.ver}版</span>` : ""}${!c.done && c.replaces ? (c.newer ? `<span class="tag ok">新しい版(いまは第${c.curVer}版) → 差し替え</span>` : `<span class="tag">この回は登録済み${c.curVer ? `(第${c.curVer}版)` : ""}。選ぶと差し替え</span>`) : ""}${c.titleProv ? '<span class="tag org">題名は案</span>' : ""}${c.prefix ? `<span class="tag warn">${esc(c.prefix)}</span>` : ""}${c.tx ? '<span class="tag ok">文字起こしあり</span>' : '<span class="tag">文字起こしなし</span>'}${c.backlogKey ? `<span class="tag">${esc(c.backlogKey.replace(/^.*-/, "Backlog #"))}</span>` : ""}</span><span class="meta">${esc(c.fileName)} ${mb(c.size)}</span></span></label>`).join("")}</div>
  <div class="row" style="margin-top:12px"><button type="button" class="pri" id="candGo">${candGoLabel()}</button><span class="meta" id="candMsg">${esc(candMsg)}</span></div>`;
}
function renderNew() {
  $("#player").hidden = true; view = { name: "new" };
  const last = episodes[0] || {}; let lastFolder = ""; try { lastFolder = localStorage.getItem("onsei-last-folder") || ""; } catch (e) {}
  $("#app").innerHTML = `<div class="ephead"><a class="back" href="#" aria-label="一覧へ戻る">‹</a><div class="eptitle"><h1>エピソードを追加</h1></div></div>
   <div class="card" style="margin-top:12px"><b>フォルダからまとめて取り込む</b>
    <p class="sub">音源が入ったドライブのフォルダのリンクを貼ると、中の音声ファイルを全部見つけて、シリーズ・回・版をファイル名から自動で入れる。放送済みの回は、題名と文字起こしも自動で付く。放送前の回の題名は、政光さんの「タイトル＆概要欄」から取る。</p>
    <div class="row"><input id="bfLink" placeholder="https://drive.google.com/drive/folders/…" value="${esc(lastFolder)}" style="flex:1 1 240px"><button type="button" class="pri" id="bfGo">中を見る</button></div>
    <div class="row" style="margin-top:8px"><label class="btn sm" style="margin:0">この端末のファイルから選ぶ<input id="bfFiles" type="file" accept="audio/*,.mp3,.m4a,.wav,.aac" multiple hidden></label><span class="meta" id="bfMsg"></span></div>
    <div id="candBox">${candTable()}</div></div>
   <details class="card" style="margin-top:12px"><summary><b>1本ずつ手で追加</b></summary><form id="nf"><div class="grid2"><div>
    <label>音源のドライブのリンク <span class="hint">貼ると、下の欄が自動で入る</span><input id="fDrive" placeholder="https://drive.google.com/file/d/…"></label>
    <label>または この端末の音声ファイル <span class="hint">mp3・m4a・wav など。この端末にだけ保存される</span><input id="fFile" type="file" accept="audio/*,.mp3,.m4a,.wav,.aac"></label></div><div>
    <label>シリーズ<input id="fSeries" value="${esc(last.series || "")}" required></label>
    <label>回 <span class="hint">例: #3</span><input id="fNo" required></label>
    <label>タイトル <span class="hint">任意</span><input id="fTitle"></label>
    <label>Backlogの課題キー <span class="hint">任意。例: CR_EDITING_UPLOADING-910</span><input id="fBl"></label></div></div>
    <div class="row" style="margin-top:16px"><button class="pri">作る</button></div></form></details>`;
  const box = $("#candBox"), msg = t => { $("#bfMsg").textContent = t; };
  const bind = () => {
    box.querySelectorAll("[data-ci]").forEach(cb => cb.onchange = () => { cand[+cb.dataset.ci].on = cb.checked; const g = $("#candGo"); if (g) g.textContent = candGoLabel(); });
    const g = $("#candGo"); if (g) g.onclick = async () => { g.disabled = true; try { const n = await importCand(t => { $("#candMsg").textContent = t; }); candMsg = n ? `${n}本を登録・差し替えした。一覧から開ける。` : "登録するものが選ばれていない"; } catch (e) { candMsg = "登録の途中で止まった: " + (e.message || e); } box.innerHTML = candTable(); bind(); };
  };
  bind();
  $("#bfGo").onclick = async () => { msg("フォルダの中を見ている…"); candMsg = ""; try { await scanFolder($("#bfLink").value); msg(`${cand.length}本見つかった。版がいくつもある回は、いちばん新しい版を選んである。`); } catch (e) { cand = []; msg(e.message || String(e)); } box.innerHTML = candTable(); bind(); };
  $("#bfFiles").onchange = async e => { const fs = [...e.target.files]; if (!fs.length) return; msg("ファイル名を読んでいる…"); candMsg = ""; let idx = []; try { idx = navigator.onLine ? await loadTxIndex() : []; } catch (x) {} await finishCand(fs.map((f, i) => ({ ...parseAudioName(f.name), fileName: f.name, driveFileId: "pick-" + i, size: f.size, mtime: "", file: f })), idx); msg(`${cand.length}本選んだ。この端末にだけ保存される。`); box.innerHTML = candTable(); bind(); };
  // 1本ずつ: リンクやファイルから自動で入れる
  const fill = (name) => { const p = parseAudioName(name); if (p.series) $("#fSeries").value = p.series; if (p.no) $("#fNo").value = p.no; return p; };
  $("#fDrive").onchange = async e => { const id = driveIdOf(e.target.value); if (!id) return; try { const j = await (await gdrive(`files/${id}?fields=name&supportsAllDrives=true`)).json(); const p = fill(j.name || ""); const idx = await loadTxIndex(); const tx = p.n ? findTx(idx, p) : null; if (tx && !$("#fTitle").value) $("#fTitle").value = tx.title; if (!tx && p.n && !$("#fTitle").value) { const t2 = (await titlesFor(p.name))[p.n]; if (t2) $("#fTitle").value = t2.star || t2.first; } if (p.n && !$("#fBl").value) { const k = pickBl(await blFindKeys(p.name), p); if (k) $("#fBl").value = k; } } catch (x) { banner(x.message || String(x)); setTimeout(() => banner(""), 4000); } };
  $("#fFile").onchange = e => { const f = e.target.files[0]; if (f) fill(f.name); };
  $("#nf").onsubmit = async ev => {
    ev.preventDefault();
    const f = $("#fFile").files[0];
    let fileId = driveIdOf($("#fDrive").value);
    if (!fileId && !f) { banner("ドライブのリンクを貼るか、音声ファイルを選んで。"); return; }
    if (!fileId && f) { fileId = "local-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
    if (f) { try { await idbPut(fileId, f); } catch (x) { banner("この端末に保存できなかった: " + x.message); return; } }
    let no = $("#fNo").value.trim(); if (no && !/^#/.test(no)) no = "#" + no;
    const r = await addDoc(collection(db, "episodes"), { series: $("#fSeries").value.trim(), no, title: $("#fTitle").value.trim(), driveFileId: fileId, driveUrl: $("#fDrive").value.trim(), localOnly: !driveIdOf($("#fDrive").value), backlogKey: $("#fBl").value.trim(), createdAt: Date.now(), createdBy: me.email, chunks: 0 });
    location.hash = "ep-" + r.id;
  };
}

/* ---------- エピソード画面 ---------- */
function closeEpisode() { if (unsubItems) { unsubItems(); unsubItems = null; } $("#selPanel").hidden = true; if (cmt) closeComment(); }
async function openEpisode(id) {
  if (ep && ep.id === id && view.name === "ep") return;
  closeEpisode(); view = { name: "ep" }; tab = "tx"; aiOpen = false; aiState = { busy: false, msg: "", changes: null, skipped: 0 }; txQ = ""; txHits = []; txHit = -1; fbCur = -1; fbOpen.clear(); fbFocus = null;
  ep = episodes.find(e => e.id === id);
  if (!ep) { const d = await getDoc(doc(db, "episodes", id)).catch(() => null); ep = d && d.exists() ? { id, ...d.data() } : { id }; }
  $("#app").innerHTML = `<p class="empty">開いている…</p>`;
  segs = ep.chunks ? await loadTranscript(id).catch(() => []) : [];
  autoTx(id, ep); // この版の音源から起こした字幕があれば入れ、まだ直していない字幕は裏で直す
  unsubItems = onSnapshot(collection(db, "episodes", id, "items"), s => { items = s.docs.map(d => ({ id: d.id, ...d.data() })).sort((a, b) => (a.start || 0) - (b.start || 0)); calcCuts(); renderEp(true); afterItems(); });
  $("#player").hidden = false;
  loadAudio();
  renderEp();
}
function afterItems() {
  // パネルに出している指示の顔ぶれが変わったときだけ描き直す(文面を直している最中や、ボタンを押す瞬間に描き直すと、操作が空振りする)
  if (!$("#selPanel").hidden && selInfo && segs.length) { const sig = lineItems(selInfo.i1, selInfo.i2).map(x => x.id).join(","); if (sig !== selExSig) drawSelExisting(); }
  syncCounts();
}
let cntT = null;
function syncCounts() { // 一覧に状態を出すために、指示の数などをエピソードに書いておく
  if (!ep) return; const id = ep.id, mineN = items.filter(i => i.kind === "mine").length, fbPending = fbThreads().filter(t => !t.head.decision).length;
  const e = episodes.find(x => x.id === id) || ep; if ((e.mineN || 0) === mineN && (e.fbPending || 0) === fbPending) return;
  clearTimeout(cntT); cntT = setTimeout(() => updateDoc(doc(db, "episodes", id), { mineN, fbPending }).catch(() => {}), 1200);
}
function epHeader() {
  const e = episodes.find(x => x.id === ep.id) || ep; ep = e; revSegs = revSegs && revFor === ep.id ? revSegs : null; revFor = ep.id;
  const TABS = [["tx", "文字起こし", "文字"], ["fb", "橋本・AIの指摘", "指摘"], ["mine", "自分の指示", "指示"], ["rev", "修正版チェック", "修正版"], ["out", "Backlogに投稿", "投稿"]];
  const cnt = k => k === "fb" ? fbThreads().filter(t => !t.head.decision).length : k === "mine" ? items.filter(i => i.kind === "mine").length : 0;
  const nx = nextEpOf(e);
  return `<div class="ephead"><a class="back" href="#" aria-label="一覧へ戻る">‹</a><div class="eptitle"><h1>${esc(e.no || "")} ${esc(e.title || "")}</h1><div class="meta">${esc(e.series || "")}${e.ver ? `　第${e.ver}版` : ""}${e.backlogKey ? `　<a target="_blank" rel="noopener" href="https://coten.backlog.com/view/${esc(e.backlogKey)}">Backlog</a>` : ""}</div></div>${nx ? `<a class="nextep" href="#ep-${esc(nx.id)}">次の回 ›</a>` : ""}</div>
  <div class="astat meta" id="aStat">音源: 準備中</div>${e.txStale ? `<div class="stale">音源を第${e.ver || "?"}版に差し替えた。字幕と指示の時刻は前の版のまま。カットが入った分だけ、後ろにいくほど実際より遅い時刻になっている。</div>` : ""}
  <div class="tabs" role="tablist">${TABS.map(([k, l, sh]) => `<button role="tab" aria-selected="${tab === k}" data-tab="${k}" class="${tab === k ? "on" : ""}"><span class="tl">${l}</span><span class="ts">${sh}</span>${cnt(k) ? `<span class="tc">${cnt(k)}</span>` : ""}</button>`).join("")}</div>`;
}
let lastScroll = 0;
function renderEp(fromSnap) {
  if (view.name !== "ep") return;
  if (fromSnap && tab === "tx" && document.getSelection()?.toString()) return; // 選択中は描き直さない
  if (fromSnap && tab === "tx" && aiOpen) { renderTabsOnly(); return; } // AIの直しを見ている間は描き直さない
  if (fromSnap && (document.activeElement?.tagName === "INPUT" || document.activeElement?.tagName === "TEXTAREA")) { renderTabsOnly(); return; }
  const y = scrollY;
  $("#app").innerHTML = epHeader() + `<div id="tabBody"></div>`;
  bindHeader();
  ({ tx: renderTx, fb: renderFb, mine: renderMine, bulk: renderBulk, rev: renderRev, out: renderOut })[tab]();
  if (fromSnap) scrollTo(0, y);
  updateAudioStat();
}
function renderTabsOnly() { const t = document.querySelector(".tabs"); if (!t) return; const tmp = document.createElement("div"); tmp.innerHTML = epHeader(); t.replaceWith(tmp.querySelector(".tabs")); bindHeader(); }
function bindHeader() {
  document.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => { tab = b.dataset.tab; $("#selPanel").hidden = true; renderEp(); scrollTo(0, 0); });
}

/* ---------- 音源 ---------- */
let audioUrl = null, audioFor = null, offlineHas = false;
async function loadAudio() {
  const e = ep; if (!e.driveFileId) { setAStat("音源のリンクがない"); return; }
  if (audioFor === e.driveFileId && audio.src) return;
  const saved = await idbGet(e.driveFileId);
  offlineHas = !!saved;
  if (saved) { useBlob(saved, e); setAStat("音源: 端末に保存済み ✓ ネットがなくても再生できる"); return; }
  if (e.localOnly) { setAStat("音源はほかの端末で読み込まれたファイル。この端末で使うには、ドライブのリンクを登録して"); return; }
  if (!navigator.onLine) { setAStat("オフラインで、この端末に音源がまだ保存されていない。ネットにつないで一度開いて"); return; }
  setAStat("音源: ドライブから読み込み中…");
  let b;
  try { b = await driveDownload(e.driveFileId, (g, t) => setAStat(`音源: 読み込み中 ${t ? Math.round(g / t * 100) + "%" : Math.round(g / 1e6) + "MB"}`)); }
  catch (x) { setAStat("音源: " + (x.message || "読み込めなかった")); return; }
  if (ep && ep.id === e.id) useBlob(b, e);
  // 読み込んだ音源は、そのまま端末に保存する(次からオフラインで再生できる)
  try {
    await idbPut(e.driveFileId, b);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    offlineHas = true; savedKeys.add(e.driveFileId);
    if (ep && ep.id === e.id) setAStat("音源: 端末に保存済み ✓ ネットがなくても再生できる");
  } catch (x) { if (ep && ep.id === e.id) setAStat("音源: 再生できる。端末への保存はできなかった(空き容量を確かめて)"); }
}
function useBlob(b, e) {
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = URL.createObjectURL(b); audioFor = e.driveFileId; audioEp = e.id; pendingResume = e.id; lastT = 0; audio.src = audioUrl; audio.playbackRate = +$("#pRate").value; audio.preservesPitch = true;
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: `${e.no || ""} ${e.title || ""}`.trim() || "オベロス", artist: e.series || "COTEN RADIO", album: "オベロス" });
}
function setAStat(t) { audioStat = t; const s = $("#aStat"); if (s) s.textContent = t; }
let audioStat = "";
function updateAudioStat() { setAStat(audioStat || "音源: 準備中"); }

/* お知らせ(取り消しつき) */
let toastT = null;
function toast(text, undo, label, ms) {
  const t = $("#toast"); clearTimeout(toastT);
  t.innerHTML = `<span class="tt">${esc(text)}</span>${undo ? `<button type="button" class="sm" id="toastUndo">${esc(label || "取り消す")}</button>` : ""}`;
  t.hidden = false;
  if (undo) $("#toastUndo").onclick = async () => { t.hidden = true; try { await undo(); } catch (e) {} };
  toastT = setTimeout(() => { t.hidden = true; }, ms || 5000);
}
// 再生バーの高さに合わせて、本文の余白とパネルの位置を決める
const playerEl = $("#player");
const syncPlayerH = () => document.documentElement.style.setProperty("--player-h", (playerEl.hidden ? 0 : playerEl.offsetHeight) + "px");
if ("ResizeObserver" in window) new ResizeObserver(syncPlayerH).observe(playerEl);
new MutationObserver(syncPlayerH).observe(playerEl, { attributes: true, attributeFilter: ["hidden"] });
syncPlayerH();

/* 続きから再生: 止めた場所を覚える(この端末の中 + 自分のアカウントにも置くので、別の端末でも続きから聞ける) */
const POS_KEY = "onsei-pos";
let posLocal = {}; try { posLocal = JSON.parse(localStorage.getItem(POS_KEY) || "{}") || {}; } catch (e) {}
let posCloud = {}, audioEp = null, pendingResume = null, posCloudAt = 0, lastT = 0, autoPlayNext = null;
const posOf = id => { const a = posLocal[id], b = posCloud[id]; return a && b ? ((a.at || 0) >= (b.at || 0) ? a : b) : (a || b || null); };
const heardOf = id => { const a = posLocal[id], b = posCloud[id]; const d = a?.d || b?.d || 0; return d ? { max: Math.max(a?.max || 0, b?.max || 0), d } : null; };
function notePos(force) {
  if (!audioEp || !audio.duration || !isFinite(audio.duration)) return;
  const t = audio.currentTime, d = audio.duration, now = Date.now(), old = posLocal[audioEp] || {};
  const cont = t >= lastT && t - lastT < 3; lastT = t; // ふつうに再生して進んだ分だけ「聞いた」に数える(つまみで飛ばした分は数えない)
  if (!force && now - (old.at || 0) < 2000) return;
  const max = Math.max(old.max || 0, posCloud[audioEp]?.max || 0, cont ? t : 0);
  posLocal[audioEp] = { t, d, max, at: now };
  try { localStorage.setItem(POS_KEY, JSON.stringify(posLocal)); } catch (e) {}
  if (me && navigator.onLine && (force || now - posCloudAt > 30000)) { posCloudAt = now; const b = writeBatch(db); b.set(doc(db, "progress", me.email), { [audioEp]: posLocal[audioEp] }, { merge: true }); b.commit().catch(() => {}); }
}
document.addEventListener("visibilitychange", () => { if (document.hidden) notePos(true); });
addEventListener("pagehide", () => notePos(true));
const nextEpOf = e => { if (!e) return null; const num = x => parseFloat(String(x.no || "").replace(/[^\d.]/g, "")) || 0; return episodes.filter(x => x.series === e.series && x.id !== e.id && num(x) > num(e)).sort((a, b) => num(a) - num(b))[0] || null; };

/* カット後の試聴: 削除・カットの指示を入れた範囲を飛ばして再生する */
let cutPrev = false, cutRanges = [], cutTimer = null;
const CUT_TYPES = new Set(["削除", "途中カット", "言い直し", "カット"]);
function calcCuts() { const r = items.filter(i => i.kind === "mine" && CUT_TYPES.has(i.type) && i.end > i.start).map(i => [i.start, i.end]).sort((a, b) => a[0] - b[0]); const out = []; for (const x of r) { const l = out[out.length - 1]; if (l && x[0] <= l[1] + 0.05) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]); } cutRanges = out; }
function cutSkip() { if (!cutPrev || audio.paused || audio.seeking || !ep || audioEp !== ep.id) return; const t = audio.currentTime; const c = cutRanges.find(r => t >= r[0] - 0.03 && t < r[1] - 0.05); if (c) audio.currentTime = c[1]; }
function setCutPrev(on) {
  cutPrev = on; clearInterval(cutTimer); cutTimer = null;
  const b = $("#cutPrevBtn"); if (b) { b.classList.toggle("on", on); b.textContent = on ? "カット後を試聴中" : "カット後を試聴"; }
  if (on) { calcCuts(); cutTimer = setInterval(cutSkip, 60); toast(cutRanges.length ? `削除・カットの指示 ${cutRanges.length}か所を飛ばして再生する` : "まだ削除・カットの指示がない。入れると、そこを飛ばして再生する"); }
}

/* 再生バー */
const pPlay = $("#pPlay");
pPlay.onclick = () => audio.paused ? audio.play().catch(() => banner("再生できなかった。もう一度押して。")) : audio.pause();
$("#pBack").onclick = () => audio.currentTime = Math.max(0, audio.currentTime - 5);
$("#pFwd").onclick = () => audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5);
$("#pSeek").oninput = e => { e.target.style.setProperty("--p", (e.target.value / 10) + "%"); if (audio.duration) audio.currentTime = audio.duration * e.target.value / 1000; };
const rateFill = () => $("#pRate").style.setProperty("--p", ((+$("#pRate").value - 1) * 100) + "%");
$("#pRate").oninput = e => { rateFill(); audio.playbackRate = +e.target.value; $("#pRateV").textContent = (+e.target.value).toFixed(2) + "x"; try { localStorage.setItem("onsei-rate", e.target.value); } catch (x) {} };
$("#pRateBtn").onclick = () => { const o = $("#speedPop").classList.toggle("open"); $("#pRateBtn").setAttribute("aria-expanded", o); };
$("#pRate1").onclick = () => { $("#pRate").value = 1; $("#pRate").dispatchEvent(new Event("input")); };
document.addEventListener("pointerdown", e => { if (!e.target.closest(".speed")) { $("#speedPop").classList.remove("open"); $("#pRateBtn").setAttribute("aria-expanded", "false"); } });
try { const r = localStorage.getItem("onsei-rate"); if (r) { $("#pRate").value = r; $("#pRateV").textContent = (+r).toFixed(2) + "x"; } } catch (x) {}
rateFill();
audio.onloadedmetadata = () => {
  $("#pDur").textContent = fmt(audio.duration || 0);
  if (ep && audioEp === ep.id && !ep.duration && audio.duration && isFinite(audio.duration)) updateDoc(doc(db, "episodes", ep.id), { duration: Math.round(audio.duration) }).catch(() => {});
  if (pendingResume && pendingResume === audioEp) {
    pendingResume = null; const p = posOf(audioEp);
    if (p && p.t > 5 && p.t < (audio.duration || p.d || 0) - 5) { audio.currentTime = p.t; lastT = p.t; toast(`続きから ${fmt(p.t)}`, () => { audio.currentTime = 0; }, "最初から", 7000); }
    if (autoPlayNext && autoPlayNext === audioEp) { autoPlayNext = null; audio.play().catch(() => {}); }
  }
};
audio.onended = () => { notePos(true); const n = ep && audioEp === ep.id ? nextEpOf(ep) : null; if (n) toast(`聞き終わった。次は ${n.no || ""} ${String(n.title || "").slice(0, 14)}`, () => { autoPlayNext = n.id; location.hash = "ep-" + n.id; }, "次の回へ", 20000); };
audio.onplay = () => { pPlay.textContent = "❚❚"; pPlay.setAttribute("aria-label", "止める"); document.body.classList.add("playing"); if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing"; };
audio.onpause = () => { if (pv) endPv(false); notePos(true); pPlay.textContent = "▶"; pPlay.setAttribute("aria-label", "再生"); document.body.classList.remove("playing"); if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused"; };
audio.ontimeupdate = () => {
  const t = audio.currentTime, d = audio.duration || 0;
  notePos(false); cutSkip(); if (pv && t >= pv.stopAt) endPv(true);
  $("#pCur").textContent = fmt(t); $("#pDur").textContent = fmt(d);
  if (d) { $("#pSeek").value = Math.round(t / d * 1000); $("#pSeek").style.setProperty("--p", (t / d * 100) + "%"); }
  if (tab === "tx" && segs.length) {
    let i = curSeg; if (i < 0 || !segs[i] || t < segs[i].s || t >= (segs[i + 1]?.s ?? 1e9)) { i = segs.findIndex((s, k) => t >= s.s && t < (segs[k + 1]?.s ?? 1e9)); }
    if (i !== curSeg) { document.querySelector(".seg.cur")?.classList.remove("cur"); curSeg = i; const el = document.querySelector(`.seg[data-i="${i}"]`); if (el) { el.classList.add("cur"); if ($("#follow")?.checked && !txQ) el.scrollIntoView({ block: "center", behavior: "smooth" }); } }
  }
};
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => audio.play());
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("seekbackward", d => audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 5)));
  ms.setActionHandler("seekforward", d => audio.currentTime += d.seekOffset || 5);
  try { ms.setActionHandler("seekto", d => audio.currentTime = d.seekTime); } catch (x) {}
}
document.addEventListener("keydown", e => { if (view.name !== "ep" || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return; if (e.code === "Space") { e.preventDefault(); pPlay.click(); } else if (e.key === "ArrowLeft") $("#pBack").click(); else if (e.key === "ArrowRight") $("#pFwd").click(); else if ((e.key === "c" || e.key === "C") && !e.metaKey && !e.ctrlKey) { e.preventDefault(); openComment(); } });
const seek = t => { audio.currentTime = Math.max(0, t); };

/* 音のマーク(文字にならない音) */
document.querySelectorAll("[data-mark]").forEach(b => b.onclick = async () => {
  if (view.name !== "ep") return;
  const t = audio.currentTime, kind = b.dataset.mark;
  const label = { "鼻・吸気音": "鼻・吸気音を削除", "ノイズ": "ノイズを削除", "間を詰める": "間を詰める", "音量": "音量を調整" }[kind] || kind;
  await addItem({ kind: "mine", type: kind, start: Math.max(0, t - 1), end: t + 1, quote: "", speaker: "", instruction: (fmt(t) + " " + label).trim() });
  b.classList.add("on"); setTimeout(() => b.classList.remove("on"), 400);
});
/* 聞きながら範囲を決める: 「ここから」「ここまで」 */
let rangeFrom = null;
$("#rFrom").onclick = () => { if (view.name !== "ep") return; rangeFrom = audio.currentTime; $("#rFrom").classList.add("on"); $("#rFrom").textContent = "ここから " + fmt(rangeFrom); };
$("#rTo").onclick = () => {
  if (view.name !== "ep" || rangeFrom === null) { banner("先に「ここから」を押して。"); setTimeout(() => banner(""), 2000); return; }
  const a = Math.min(rangeFrom, audio.currentTime), b = Math.max(rangeFrom, audio.currentTime);
  let i1 = segs.findIndex(x => x.e > a), i2 = -1; segs.forEach((x, i) => { if (x.s < b) i2 = i; });
  if (i1 < 0) i1 = 0; if (i2 < i1) i2 = i1;
  const txt = segs.slice(i1, i2 + 1).map(x => x.t).join("");
  const quote = segs.length ? (txt.length > 44 ? txt.slice(0, 20) + "〜" + txt.slice(-20) : txt) : "";
  selInfo = { start: a, end: Math.max(b, a + 0.5), quote, i1, i2 };
  $("#selQ").innerHTML = `<b>${fmt(a)}〜${fmt(b)}</b> 「${esc(quote)}」`;
  drawSelExisting(); $("#selPanel").hidden = false; audio.pause();
  rangeFrom = null; $("#rFrom").classList.remove("on"); $("#rFrom").textContent = "ここから";
};
/* コメント: 再生を止めて、その時刻の発言に書く */
let cmt = null; // { t: 止めた時刻, i: 対象の行, fixed: 文字を選んで開いたときの範囲, wasPlaying }
function segAt(t) { let k = -1; for (let i = 0; i < segs.length; i++) { if (segs[i].s <= t + 0.05) k = i; else break; } return k; }
const shortQ = q => { q = String(q || ""); return q.length > 44 ? q.slice(0, 20) + "〜" + q.slice(-20) : q; };
function openComment(fixed) {
  if (view.name !== "ep" || !ep) return;
  const wasPlaying = !audio.paused; audio.pause();
  const t = audio.currentTime || 0;
  if (fixed) cmt = { t, fixed, i: -1, wasPlaying };
  else {
    let i = segs.length ? segAt(t) : -1;
    // 止めるのは、聞いてから少し遅れる。行が変わって1.5秒以内なら、言いたいのは1つ前の発言のことが多い
    if (i > 0 && t - segs[i].s < 1.5) i--;
    cmt = { t, i, wasPlaying };
  }
  $("#selPanel").hidden = true; $("#cmtText").value = ""; chEdit = false; drawChips(); $("#cmtPanel").hidden = false; drawComment(true);
  $("#cmtText").focus();
}
function drawComment(scroll) {
  const c = cmt; if (!c) return;
  document.querySelector(".seg.sel")?.classList.remove("sel");
  const nav = !c.fixed && c.i >= 0; $("#cmtPrev").hidden = $("#cmtNext").hidden = !nav;
  if (c.fixed) { $("#cmtTime").textContent = `${fmt(c.fixed.start)}〜${fmt(c.fixed.end)}`; $("#cmtQ").textContent = `「${c.fixed.quote}」`; }
  else if (c.i >= 0) {
    const s = segs[c.i]; $("#cmtTime").textContent = fmt(s.s); $("#cmtQ").textContent = `「${s.t}」`;
    $("#cmtPrev").disabled = c.i <= 0; $("#cmtNext").disabled = c.i >= segs.length - 1;
    const row = document.querySelector(`.seg[data-i="${c.i}"]`); if (row) { row.classList.add("sel"); if (scroll) row.scrollIntoView({ block: "center" }); }
  } else { $("#cmtTime").textContent = fmt(c.t); $("#cmtQ").textContent = "(字幕がないので、この時刻に付ける)"; }
}
function closeComment() { cmt = null; $("#cmtPanel").hidden = true; $("#cmtText").blur(); document.querySelector(".seg.sel")?.classList.remove("sel"); if (segLater) { const w = segLater; setTimeout(() => showSegs(w.id, w.list), 0); } }
async function saveComment() {
  const c = cmt, text = $("#cmtText").value.trim(); if (!c) return; if (!text) { $("#cmtText").focus(); return; }
  let d;
  if (c.fixed) { const f = c.fixed; d = { start: f.start, end: f.end, quote: f.quote, speaker: f.speaker || "", instruction: `${fmt(f.start)}${f.end - f.start > 3 ? "-" + fmt(f.end) : ""} ${f.speaker ? f.speaker : ""}「${f.quote}」 ${text}` }; }
  else if (c.i >= 0) { const s = segs[c.i]; d = { start: s.s, end: s.e, quote: s.t.slice(0, 200), speaker: "", instruction: `${fmt(s.s)} 「${shortQ(s.t)}」 ${text}`, at: c.t }; }
  else d = { start: Math.max(0, c.t - 1), end: c.t + 1, quote: "", speaker: "", instruction: `${fmt(c.t)} ${text}`, at: c.t };
  const resume = $("#cmtResume").checked; try { localStorage.setItem("onsei-cmt-resume", resume ? "1" : "0"); } catch (x) {}
  noteHist(text);
  closeComment();
  // 再生の再開は、ボタンを押した流れの中でやる(iPhoneは、あとからだと再生を始められないことがある)
  if (resume) { if (!c.fixed) seek(Math.max(0, c.t - 2)); if (!c.fixed || c.wasPlaying) audio.play().catch(() => {}); }
  try { await addItem({ kind: "mine", type: "コメント", note: text, ...d }); }
  catch (x) { banner("コメントを保存できなかった: " + (x.message || x)); setTimeout(() => banner(""), 5000); }
}
// よく使うコメント: 前に書いたものを候補に出す(この端末に覚える)
const CH_KEY = "onsei-cmt-hist";
let cmtHist = null, chEdit = false;
try { cmtHist = JSON.parse(localStorage.getItem(CH_KEY) || "null"); } catch (e) {}
if (!Array.isArray(cmtHist)) cmtHist = ["言い過ぎ。弱めたい", "事実を確認したい", "言い間違い", "ここはカット", "ここは残す"].map((t, k) => ({ t, n: 0, at: -k }));
const saveHist = () => { try { localStorage.setItem(CH_KEY, JSON.stringify(cmtHist)); } catch (e) {} };
function noteHist(text) { if (!text || text.length > 40) return; const k = cmtHist.find(h => h.t === text); if (k) { k.n++; k.at = Date.now(); } else cmtHist.push({ t: text, n: 1, at: Date.now() }); cmtHist.sort((a, b) => b.n - a.n || b.at - a.at); cmtHist = cmtHist.slice(0, 30); saveHist(); }
function drawChips() {
  const el = $("#cmtChips"), list = cmtHist.slice(0, 8); el.hidden = !list.length;
  el.innerHTML = list.map((h, i) => `<button type="button" class="chip${chEdit ? " del" : ""}" data-ch="${i}">${chEdit ? "× " : ""}${esc(h.t.length > 16 ? h.t.slice(0, 15) + "…" : h.t)}</button>`).join("") + (list.length ? `<button type="button" class="chip ghost" id="chEdit">${chEdit ? "整理を終える" : "整理"}</button>` : "");
  el.querySelectorAll("[data-ch]").forEach(b => b.onclick = () => { const h = cmtHist[+b.dataset.ch]; if (!h) return; if (chEdit) { cmtHist = cmtHist.filter(x => x !== h); saveHist(); drawChips(); return; } const ta = $("#cmtText"); ta.value = (ta.value.trim() ? ta.value.trim() + " " : "") + h.t; ta.focus(); });
  const ed = $("#chEdit"); if (ed) ed.onclick = () => { chEdit = !chEdit; drawChips(); };
}
$("#cmtBtn").onclick = () => openComment();
$("#cmtX").onclick = closeComment;
$("#cmtSave").onclick = saveComment;
$("#cmtPrev").onclick = () => { if (cmt && cmt.i > 0) { cmt.i--; drawComment(true); } };
$("#cmtNext").onclick = () => { if (cmt && cmt.i < segs.length - 1) { cmt.i++; drawComment(true); } };
$("#cmtText").addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveComment(); } else if (e.key === "Escape") closeComment(); });
try { if (localStorage.getItem("onsei-cmt-resume") === "0") $("#cmtResume").checked = false; } catch (x) {}
function prompt2(label) { try { return window.prompt(label) || ""; } catch (e) { return ""; } }
async function addItem(d) { const epId = ep.id; const r = await addDoc(collection(db, "episodes", epId, "items"), { ...d, by: me.email, createdAt: Date.now() }); toast("指示に追加: " + String(d.instruction || d.type || "").split("\n")[0].slice(0, 40), () => deleteDoc(doc(db, "episodes", epId, "items", r.id))); return r; }

/* ---------- タブ: 文字起こし ---------- */
function marksFor(i) { const s = segs[i]; return items.filter(x => x.kind === "mine" && x.quote && x.start < s.e && x.end > s.s); }
let txQ = "", txHits = [], txHit = -1;
const reEsc = x => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function calcHits() { const re = txQ ? new RegExp(reEsc(txQ), "i") : null; txHits = re ? segs.map((s, i) => re.test(s.t) ? i : -1).filter(i => i >= 0) : []; if (!txHits.length) txHit = -1; else if (txHit < 0 || txHit >= txHits.length) txHit = 0; }
// 指摘(AI・橋本さん)を、字幕のどの行の下に出すかを決める。基本は時刻。指摘が引用した言葉(「…」)が近くの行に見つかれば、その行に寄せて、言葉に印を付ける
const QSKIP = /[\s、。，．,.!?！？「」『』()（）・･…〜~～]/;
function nzMap(t) { let s2 = ""; const ix = []; t = String(t || ""); for (let i = 0; i < t.length; i++) { const c = t[i]; if (QSKIP.test(c)) continue; s2 += (c.normalize("NFKC").toLowerCase()[0] || c); ix.push(i); } return { s: s2, ix }; }
function lcs(a, b) { // いちばん長く続けて一致する部分。[長さ, bの中での始まり]
  let best = 0, at = 0, prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) { for (let j = 1; j <= b.length; j++) { if (a[i - 1] === b[j - 1]) { const v = prev[j - 1] + 1; cur[j] = v; if (v > best) { best = v; at = j - v; } } else cur[j] = 0; } [prev, cur] = [cur, prev]; }
  return [best, at];
}
function saidOf(f) { if (f.kind === "ai" && f.quote) return String(f.quote); const m = String(f.body || "").match(/「([^」]{2,})」/); return String(m ? m[1] : f.quote || "").replace(/[〜~～…]+$/, ""); }
let fbPlaceKey = "", fbPlaceVal = null;
function fbPlace() {
  const th = fbThreads();
  const key = segs.length + "|" + (segs[0]?.t || "") + "|" + (segs[segs.length - 1]?.t || "") + "|" + th.map(t => [t.head, ...t.kids].map(f => f.id + ":" + (f.start || 0) + ":" + String(f.body || "").length).join("+")).join(",");
  const T = new Map(th.map(t => [t.head.id, t])); // 中身(判断など)は毎回いまのものを使う。覚えておくのは置き場所だけ
  if (key === fbPlaceKey && fbPlaceVal) return { ...fbPlaceVal, T };
  const by = new Map(), hl = new Map(), flat = [], nm = new Map();
  const nz = i => { if (!nm.has(i)) nm.set(i, nzMap(segs[i].t)); return nm.get(i); };
  const lineOf = t => { let i = 0; for (let k = 0; k < segs.length; k++) { if (segs[k].s <= t + 0.01) i = k; else break; } return i; };
  if (segs.length) th.forEach(t => {
    let line = -1;
    [t.head, ...t.kids].forEach((f, n) => {
      const st = f.start || 0, ti = lineOf(st), q = nzMap(saidOf(f)).s, bit = f.kind === "hashimoto" ? 4 : f.kind === "ai" ? 8 : 16; let li = ti;
      if (q.length >= 3) {
        const lo = st - 20, hi = Math.max(st, f.end || 0) + 20, cand = [];
        for (let i = 0; i < segs.length; i++) { if (segs[i].e < lo) continue; if (segs[i].s > hi) break; cand.push(i); }
        let hits = cand.map(i => { const p = nz(i).s.indexOf(q); return p >= 0 ? [i, p, q.length] : null; }).filter(Boolean);
        if (hits.length) hits = [hits.sort((x, y) => Math.abs(x[0] - ti) - Math.abs(y[0] - ti))[0]];
        else if (q.length >= 7) { // 書き起こしと一字一句は合わないことが多いので、長く重なる所を拾う(複数の行にまたがる引用も拾う)。短い重なりは別の発言にも当たるので採らない
          const need = Math.max(7, Math.ceil(q.length * 0.6));
          const part = cand.map(i => { const [n2, p] = lcs(q, nz(i).s); return [i, p, n2]; }).filter(x => x[2] >= need || x[2] >= 12);
          if (part.length) { const top = part.slice().sort((x, y) => y[2] - x[2] || Math.abs(x[0] - ti) - Math.abs(y[0] - ti))[0]; hits = part.filter(x => Math.abs(x[0] - top[0]) <= 2); }
        }
        hits.forEach(([i, p, n2]) => { const L = nz(i); if (!hl.has(i)) hl.set(i, []); hl.get(i).push([L.ix[p], L.ix[p + n2 - 1] + 1, bit, t.head.id]); });
        if (hits.length) li = Math.max(...hits.map(h => h[0]));
      }
      if (n === 0) line = li;
    });
    if (line < 0) return;
    if (!by.has(line)) by.set(line, []); by.get(line).push(t.head.id); flat.push({ line, id: t.head.id, start: t.head.start || 0 });
  });
  flat.sort((x, y) => x.line - y.line || x.start - y.start);
  fbPlaceKey = key; fbPlaceVal = { by, hl, flat }; return { ...fbPlaceVal, T };
}
const fbOpen = new Set(); let fbCur = -1, fbFocus = null;
const TIME_HEAD = /^\s*[・\-*]?\s*\d{1,2}[:：]\d{2}(?:[:：]\d{2})?(?:\s*[〜~～\-–]\s*\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)?\s*/;
function fbNoteHtml(t) {
  const h = t.head, judge = h.judge || t.kids.some(k => k.judge);
  const part = f => `<div class="fbp who-${f.kind}"><div class="fbh"><span class="tag who-${f.kind}">${WHO[f.kind] || "他"}</span><button type="button" class="fbtime" data-fbseek="${f.start || 0}" aria-label="${fmt(f.start)}の少し前から再生">${fmt(f.start)}${(f.end || 0) - (f.start || 0) > 3.5 ? "〜" + fmt(f.end) : ""}</button></div><div class="fbt">${esc(String(f.body || f.instruction || "").replace(TIME_HEAD, "").trim())}</div></div>`;
  return `<div class="fbn${fbOpen.has(h.id) ? " open" : ""}${h.decision ? " d-" + h.decision : ""}" data-fb="${esc(h.id)}">${[h, ...t.kids].map(part).join("")}<div class="fbs">${judge && !h.decision ? '<span class="tag warn">判断が要る</span>' : ""}${h.decision ? `<span class="tag ${h.decision === "採用" ? "ok" : h.decision === "保留" ? "org" : ""}">${h.decision}</span>${h.reply ? `<span class="fbr">${esc(h.reply)}</span>` : ""}` : '<span class="fbmore">判断する</span>'}</div><div class="fbdec">${["採用", "不採用", "保留"].map(d => `<button type="button" class="sm${h.decision === d ? " on" : ""}" data-fbdec="${d}">${d}</button>`).join("")}<button type="button" class="sm ghost" data-fbgo>一言を足す</button></div></div>`;
}
function txListHtml() {
  const P = fbPlace();
  const qre = txQ ? new RegExp(reEsc(txQ), "gi") : null;
  return segs.map((s, i) => {
    const ms = marksFor(i), txt = String(s.t || ""), fl = new Uint8Array(txt.length);
    const put = (a, b, bit) => { for (let k = Math.max(0, a); k < Math.min(txt.length, b); k++) fl[k] |= bit; };
    ms.forEach(m => { const bit = m.type === "コメント" ? 2 : m.type === "フィラー" ? 128 : 1, p = m.quote ? txt.indexOf(m.quote) : -1; if (p >= 0) put(p, p + m.quote.length, bit); else if (bit !== 2 && m.start <= s.s + 0.05 && m.end >= s.e - 0.05) put(0, txt.length, bit); }); // 行をまるごと含む範囲の指示は、行全体に印
    (P.hl.get(i) || []).forEach(([a, b, bit, id]) => put(a, b, P.T.get(id)?.head.decision === "不採用" ? 64 : bit)); // 不採用にした指摘の印は沈める
    if (qre) { qre.lastIndex = 0; let m; while ((m = qre.exec(txt))) { if (!m[0]) { qre.lastIndex++; continue; } put(m.index, m.index + m[0].length, 32); } }
    let x = "";
    for (let a = 0; a < txt.length;) {
      let b = a + 1; while (b < txt.length && fl[b] === fl[a]) b++;
      const m = fl[a]; let h = esc(txt.slice(a, b));
      if (m & 32) h = `<span class="hit">${h}</span>`;
      if (m & 4) h = `<span class="hq who-hashimoto">${h}</span>`; else if (m & 8) h = `<span class="hq who-ai">${h}</span>`; else if (m & 16) h = `<span class="hq">${h}</span>`; else if (m & 64) h = `<span class="hq off">${h}</span>`;
      if (m & 1) h = `<mark>${h}</mark>`; else if (m & 128) h = `<mark class="f">${h}</mark>`; else if (m & 2) h = `<mark class="c">${h}</mark>`;
      x += h; a = b;
    }
    const nx = segs[i + 1] ? segs[i + 1].s : Infinity;
    const cn = items.filter(c => c.kind === "mine" && c.type === "コメント" && (c.start || 0) >= s.s - 0.01 && (c.start || 0) < nx).map(c => `<span class="cnote"><span class="tag cm">コメント</span><span>${esc(c.note || c.instruction || "")}</span></span>`).join("");
    const fn = (P.by.get(i) || []).map(id => P.T.get(id)).filter(Boolean).map(fbNoteHtml).join("");
    return `<div class="seg${ms.some(m => m.type !== "コメント") ? " has" : ""}${cn ? " hasc" : ""}${fn ? " hasfb" : ""}${txHit >= 0 && txHits[txHit] === i ? " qcur" : ""}" data-i="${i}"><span class="t" data-seek="${s.s}">${fmt(s.s)}</span><span class="xw"><span class="x">${x}</span>${cn}${fn}</span></div>`;
  }).join("");
}
// 指摘から指摘へ移る(その少し前に再生位置も合わせる)
function fbGo(d) {
  const F = fbPlace().flat; if (!F.length) return;
  if (fbCur < 0 || fbCur >= F.length) { const k = F.findIndex(x => x.line >= curSeg); fbCur = d > 0 ? (k < 0 ? 0 : k) : ((k < 0 ? F.length : k) - 1 + F.length) % F.length; }
  else fbCur = (fbCur + d + F.length) % F.length;
  const f = F[fbCur], el = document.querySelector(`.fbn[data-fb="${CSS.escape(f.id)}"]`);
  if (audio.src) seek(Math.max(0, f.start - 2));
  document.querySelectorAll(".fbn.flash").forEach(x => x.classList.remove("flash"));
  if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1400); }
  drawFbNav();
}
function drawFbNav() { const l = $("#fbNl"); if (!l) return; const n = fbPlace().flat.length; l.textContent = fbCur >= 0 && fbCur < n ? `指摘 ${fbCur + 1}/${n}` : `指摘 ${n}件`; }
// 行(または何行かの範囲)を対象にして、指示のパネルを開く(そこに入れてある指示も出す)
let rangePick = null; // 範囲の終わりの行を待っている: { anchor, act }
const clearSel = () => document.querySelectorAll(".seg.sel").forEach(x => x.classList.remove("sel"));
// 終わりの行を選んでいる間は、パネルを案内だけの細い帯にする(字幕が隠れないように)
function selHint(t) { $("#selHintT").textContent = t || ""; $("#selHint").hidden = !t; $("#selPanel").classList.toggle("picking", !!rangePick); }
function openRange(a, b) {
  if (a > b) [a, b] = [b, a]; const A = segs[a], B = segs[b]; if (!A || !B) return;
  clearSel(); for (let k = a; k <= b; k++) document.querySelector(`.seg[data-i="${k}"]`)?.classList.add("sel");
  const q = segs.slice(a, b + 1).map(x => x.t).join(" ").slice(0, 200);
  selInfo = { start: A.s, end: B.e, quote: q, i1: a, i2: b, line: true };
  $("#selQ").innerHTML = a === b ? `<b>${fmt(A.s)}〜${fmt(A.e)}</b> 「${esc(q)}」` : `<b>${fmt(A.s)}〜${fmt(B.e)}</b> ${b - a + 1}行 「${esc(A.t.slice(0, 16))}」から「${esc(B.t.slice(-16))}」まで`;
  drawSelExisting(); $("#selRange").hidden = false; $("#selPanel").hidden = false; selHint("");
}
function openLine(i) {
  if (!segs[i]) return;
  if (rangePick && selInfo) { const rp = rangePick; rangePick = null; openRange(rp.anchor, i); selInfo.picked = true; if (rp.act) doAct(rp.act); return; }
  rangePick = null; openRange(i, i);
}
function drawTxList() {
  const box = $("#tx"); if (!box) return;
  box.innerHTML = txListHtml();
  box.querySelectorAll("[data-fbseek]").forEach(el => el.onclick = ev => { ev.stopPropagation(); seek(Math.max(0, +el.dataset.fbseek - 2)); audio.play().catch(() => {}); });
  box.querySelectorAll(".fbn").forEach(n => {
    const id = n.dataset.fb;
    n.onclick = () => { if (document.getSelection()?.toString()) return; n.classList.toggle("open") ? fbOpen.add(id) : fbOpen.delete(id); };
    n.querySelectorAll("[data-fbdec]").forEach(b => b.onclick = ev => { ev.stopPropagation(); const it = items.find(x => x.id === id); if (!it || !ep) return; const d = b.dataset.fbdec, v = it.decision === d ? null : d; if (v) fbOpen.delete(id); updateDoc(doc(db, "episodes", ep.id, "items", id), { decision: v, decidedAt: Date.now() }); });
    const g = n.querySelector("[data-fbgo]"); if (g) g.onclick = ev => { ev.stopPropagation(); fbFocus = id; tab = "fb"; $("#selPanel").hidden = true; renderEp(); };
  });
  box.querySelectorAll("[data-seek]").forEach(el => el.onclick = () => { seek(+el.dataset.seek); audio.play().catch(() => {}); });
  const open = el => { if (document.getSelection()?.toString() || cmt) return; openLine(+el.closest(".seg").dataset.i); };
  // iPhoneなど指で使う端末: 行を押すと、その行全体を対象にする
  box.querySelectorAll(".seg .x").forEach(el => el.onclick = () => { if (COARSE || rangePick) open(el); });
  // 印やコメントの付いた所は、押すとその指示を直せる
  box.querySelectorAll(".seg mark, .seg .cnote").forEach(el => el.onclick = ev => { ev.stopPropagation(); open(el); });
  if (cmt && cmt.i >= 0) document.querySelector(`.seg[data-i="${cmt.i}"]`)?.classList.add("sel");
  else if (selInfo && selInfo.line && !$("#selPanel").hidden) for (let k = selInfo.i1; k <= selInfo.i2; k++) document.querySelector(`.seg[data-i="${k}"]`)?.classList.add("sel");
  curSeg = -1;
}
function drawTxCount() { const n = $("#txQn"); if (!n) return; n.textContent = txQ ? (txHits.length ? `${txHit + 1}/${txHits.length}` : "見つからない") : ""; $("#txQp").hidden = $("#txQx").hidden = !txHits.length; }
function txJump() { const el = txHit >= 0 ? document.querySelector(`.seg[data-i="${txHits[txHit]}"]`) : null; document.querySelector(".seg.qcur")?.classList.remove("qcur"); if (el) { el.classList.add("qcur"); el.scrollIntoView({ block: "center" }); } drawTxCount(); }
function setTxQ(v) {
  txQ = String(v || "").trim(); txHit = -1; calcHits();
  if (txHits.length) { const t = audio.currentTime || 0; const k = txHits.findIndex(i => segs[i].e >= t); txHit = k >= 0 ? k : 0; } // いま聞いている場所より後ろの、いちばん近い所から
  drawTxList(); txJump();
}
function txGo(d) { if (!txHits.length) return; txHit = (txHit + d + txHits.length) % txHits.length; txJump(); }
function renderTx() {
  const b = $("#tabBody");
  if (!segs.length) {
    b.innerHTML = `<div class="card"><b>文字起こしがまだない。</b><p class="sub">Whisperで作ったファイル(json・srt・vtt・tsv)を読み込む。AIチェックの仕組みが動き出したら、ここには自動で入る。</p><input type="file" id="txFile" accept=".json,.srt,.vtt,.tsv,.txt"></div>`;
    $("#txFile").onchange = async e => { const f = e.target.files[0]; if (!f) return; try { const s = parseTranscript(await f.text(), f.name); await saveTranscript(ep.id, s); segs = fixTx(s); ep = { ...ep, chunks: 1 }; renderEp(); queueAutoFix(ep.id, ep); } catch (x) { banner("読み込めなかった: " + x.message); } };
    return;
  }
  calcHits();
  b.innerHTML = (aiOpen ? aiPanel() : "") + `<div class="txbar">
    <div class="txsearch"><input id="txQ" type="search" enterkeyhint="search" autocomplete="off" placeholder="字幕の中を検索" value="${esc(txQ)}"><span class="meta" id="txQn"></span><button type="button" class="sm" id="txQp" aria-label="前の場所へ">‹</button><button type="button" class="sm" id="txQx" aria-label="次の場所へ">›</button></div>
    <div class="txtools">${fbPlace().flat.length ? `<span class="fbnav"><button type="button" class="sm" id="fbPrev" aria-label="前の指摘へ">‹</button><span class="fbnl" id="fbNl"></span><button type="button" class="sm" id="fbNext" aria-label="次の指摘へ">›</button></span>` : ""}<label class="follow"><input type="checkbox" id="follow" ${followOn ? "checked" : ""}> 再生に合わせて動かす</label></div>
    <details class="txhelp"><summary>使い方・字幕の直し</summary>${aiOpen ? "" : `<button type="button" class="sm" id="aiOpenBtn">${ep.txFixed ? "AIで直し済み ✓" : "AIで字幕を直す"}</button>`}<p class="meta">${COARSE ? "行を押すと、その行への指示を作れる。何行かまとめたいときは「範囲を広げる」。長押しで一部の言葉だけ選べる。印の付いた行を押すと、入れた指示を直せる。時刻を押すとそこから再生。橋本さん・AIの指摘は、その発言の下に出る。" : "文字を選ぶと、カット・差し替えの指示を作れる。印の付いた所を押すと、入れた指示を直せる。時刻を押すとそこから再生。橋本さん・AIの指摘は、その発言の下に出る。"}</p></details></div>
  <div class="tx" id="tx"></div>`;
  drawTxList(); drawTxCount(); drawFbNav();
  { const p = $("#fbPrev"), n = $("#fbNext"); if (p) p.onclick = () => fbGo(-1); if (n) n.onclick = () => fbGo(1); }
  $("#follow").onchange = e => { followOn = e.target.checked; };
  const ao = $("#aiOpenBtn"); if (ao) ao.onclick = () => { aiOpen = true; renderEp(); scrollTo(0, 0); };
  if (aiOpen) bindAi();
  const q = $("#txQ"); let qt = null;
  q.oninput = () => { clearTimeout(qt); qt = setTimeout(() => setTxQ(q.value), 220); };
  q.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); clearTimeout(qt); if (q.value.trim() !== txQ) setTxQ(q.value); else txGo(e.shiftKey ? -1 : 1); } };
  $("#txQp").onclick = () => txGo(-1); $("#txQx").onclick = () => txGo(1);
}
const COARSE = matchMedia("(pointer: coarse)").matches;
let followOn = true;
// 選んだ行(範囲)に入れてある指示を、パネルの中で直す・消す
function lineItems(i1, i2) { const a = segs[i1], b = segs[i2] || a; if (!a || !b) return []; const end = segs[i2 + 1] ? segs[i2 + 1].s : Infinity; return items.filter(x => x.kind === "mine" && ((x.quote && x.start < b.e && x.end > a.s) || (x.type === "コメント" && (x.start || 0) >= a.s - 0.01 && (x.start || 0) < end))); }
let selExSig = "";
function drawSelExisting() {
  const el = $("#selExisting"); const list = selInfo && segs.length ? lineItems(selInfo.i1, selInfo.i2) : [];
  selExSig = list.map(x => x.id).join(",");
  el.hidden = !list.length; if (!list.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="lbl">ここに入れてある指示(その場で直せる)</div>` + list.map(x => `<div class="exi" data-id="${esc(x.id)}"><span class="tag${x.type === "コメント" ? "" : " red"}">${esc(x.type || "")}</span><textarea rows="2">${esc(x.type === "コメント" && x.note != null ? x.note : x.instruction || "")}</textarea><button type="button" class="sm ghost" data-xdel>消す</button></div>`).join("");
  el.querySelectorAll(".exi").forEach(row => {
    const it = items.find(x => x.id === row.dataset.id); if (!it || !ep) return; const epId = ep.id, ref = doc(db, "episodes", epId, "items", it.id);
    row.querySelector("textarea").onchange = e => { const v = e.target.value.trim(); if (!v) return; if (it.type === "コメント" && it.note != null) { const ins = String(it.instruction || ""); updateDoc(ref, { note: v, instruction: ins.endsWith(it.note) ? ins.slice(0, ins.length - it.note.length) + v : ins }); } else updateDoc(ref, { instruction: v }); };
    row.querySelector("[data-xdel]").onclick = async () => { const { id, ...data } = it; await deleteDoc(ref); toast("指示を消した", () => addDoc(collection(db, "episodes", epId, "items"), data)); };
  });
}
// 選択 → パネル
let selInfo = null;
function readSelection() {
  const sel = document.getSelection(); if (!sel || sel.isCollapsed || tab !== "tx") return null;
  const txt = sel.toString().replace(/\s+/g, " ").trim(); if (!txt) return null;
  const segOf = n => (n.nodeType === 1 ? n : n.parentElement)?.closest?.(".seg");
  const a = segOf(sel.anchorNode), f = segOf(sel.focusNode); if (!a || !f || !$("#tx")?.contains(a)) return null;
  const offIn = (row, node, off) => { const x = row.querySelector(".x"); if (!x) return 0; if (!x.contains(node)) return x.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING ? x.textContent.length : 0; const r = document.createRange(); r.selectNodeContents(x); try { r.setEnd(node, off); } catch (e) { return 0; } return r.toString().length; };
  let i1 = +a.dataset.i, i2 = +f.dataset.i, o1 = offIn(a, sel.anchorNode, sel.anchorOffset), o2 = offIn(f, sel.focusNode, sel.focusOffset);
  if (i1 > i2 || (i1 === i2 && o1 > o2)) [i1, i2, o1, o2] = [i2, i1, o2, o1];
  const at = (i, off) => { const s = segs[i]; const L = Math.max(1, s.t.length); if (s.w && s.w.length) { let c = 0; for (const w of s.w) { c += String(w[2]).length; if (c >= off) return w[0]; } } return s.s + (s.e - s.s) * Math.min(1, off / L); };
  return { start: at(i1, o1), end: Math.max(at(i2, o2), at(i1, o1) + 0.5), quote: txt.slice(0, 200), i1, i2, after: String(segs[i2].t || "").slice(o2) };
}
function onSel() {
  const s = readSelection(); const p = $("#selPanel");
  if (!s) return; selInfo = s; rangePick = null; clearSel(); selHint(""); $("#selRange").hidden = true;
  $("#selQ").innerHTML = `<b>${fmt(s.start)}〜${fmt(s.end)}</b> 「${esc(s.quote)}」`;
  drawSelExisting(); p.hidden = false;
}
document.addEventListener("mouseup", () => setTimeout(onSel, 10));
document.addEventListener("touchend", () => setTimeout(onSel, 250));
document.addEventListener("selectionchange", () => { clearTimeout(window.__selT); window.__selT = setTimeout(onSel, 600); });
async function doAct(act) {
  const p = $("#selPanel"), shut = () => { rangePick = null; selHint(""); clearSel(); p.hidden = true; document.getSelection()?.removeAllRanges(); selInfo = null; };
  if (act === "閉じる" || !selInfo) { shut(); return; }
  const s = selInfo;
  // 途中カットは「ここから、ここまで」。行を1つ押しただけのときは、終わりの行を聞く
  if (act === "途中カット" && s.line && s.i1 === s.i2 && !s.picked) { rangePick = { anchor: s.i1, act }; selHint("カットの終わりの行を押して。この行だけなら、同じ行をもう一度押す。"); return; }
  const spk = $("#selSpk").value; try { localStorage.setItem("onsei-spk", spk); } catch (x) {}
  const multi = s.line && s.i2 > s.i1;
  const who = (spk || "") + (multi ? `「${segs[s.i1].t.slice(0, 20)}」から「${segs[s.i2].t.slice(-20)}」まで` : `「${s.quote}」`), range = `${fmt(s.start)}${s.end - s.start > 3 ? "-" + fmt(s.end) : ""}`;
  // カットのあと、どの言葉から続くか。行の途中までを選んだときは、その行の残り。行ごと選んだときは、次の行
  const rest = String(s.after || "").replace(/^[\s、。]+/, ""), next = segs[s.i2 + 1], resume = rest.length >= 2 ? rest : next ? next.t : "";
  let instruction = "", extra = {};
  if (act === "削除") instruction = `${range} ${who}を削除`;
  else if (act === "途中カット") instruction = `${fmt(s.start)}-${fmt(s.end)} ${who}を全部カット` + (resume ? `\n「${resume.slice(0, 20)}」から始めてください` : "");
  else if (act === "言い直し") instruction = `${range} ${who}を削除して、直後の言い直しだけ使ってください`;
  else if (act === "フィラー") { const F = [...new Set(s.quote.match(/えーっと|えーと|えっと|えー|あのー|そのー|うーん|んー/g) || [])].slice(0, 5); instruction = `${fmt(s.start)}-${fmt(s.end)} ${spk ? spk + "の" : ""}フィラー音(えー・あの など)を削除` + (F.length ? ` 字幕に出ているもの: ${F.map(x => "「" + x + "」").join("")}` : ""); extra = { autoIns: instruction }; }
  else if (act === "差し替え") { const src = prompt2("差し替え元(例: 2話の2:13の「歴史」)。空なら後で書く"); instruction = `${range} ${who}を差し替え${src ? "\n差し替え元: " + src : ""}`; }
  else { shut(); openComment({ start: s.start, end: s.end, quote: s.quote, speaker: spk }); return; }
  await addItem({ kind: "mine", type: act, start: s.start, end: s.end, quote: s.quote, speaker: spk, instruction, ...extra });
  shut();
}
$("#selPanel").querySelectorAll("[data-act]").forEach(b => b.onclick = () => doAct(b.dataset.act));
$("#selRange").onclick = () => { if (!selInfo) return; rangePick = { anchor: selInfo.i1, act: null }; selHint("範囲の終わりにしたい行を押して。"); };
$("#selPickX").onclick = () => { rangePick = null; selHint(""); };
try { const s = localStorage.getItem("onsei-spk"); if (s !== null) $("#selSpk").value = s; } catch (x) {}

/* ---------- タブ: 橋本・AIの指摘 ---------- */
const JUDGE = /(確認|どこまで|判断|悩み|わからない|分からない|出して(いい|良い)|プライバシー|センシティブ|表現|差別|病|実名)/;
function catOf(t) { t = String(t); if (/(呼吸|吸気|息|鼻|すす|リップ|口の音|舌)/.test(t)) return "呼吸・口の音"; if (/(「はい」|「うん」|「えー」|「あの」|フィラー|言い淀|言い直)/.test(t)) return "言い淀み・フィラー"; if (/(間|テンポ|詰め)/.test(t)) return "間・テンポ"; if (/(音量|ノイズ|環境音|BGM|効果音)/.test(t)) return "音"; if (/(正しく|出典|史料|年|人数|事実|ではなく)/.test(t)) return "事実"; return "その他"; }
function parseBacklog(text, kind) {
  const lines = String(text).replace(/\r/g, "").split("\n"); const out = []; let cur = null;
  for (const l of lines) {
    const m = l.match(/^\s*[・\-*]?\s*(\d{1,2}[:：]\d{2}(?:[:：]\d{2})?)\s*(?:[〜~～\-–]\s*(\d{1,2}[:：]\d{2}(?:[:：]\d{2})?))?\s*(.*)$/);
    if (m) { if (cur) out.push(cur); const s = parseT(m[1]), e = m[2] ? parseT(m[2]) : s + 3; cur = { kind, type: catOf(m[3]), start: s, end: e, body: l.trim(), quote: (m[3].match(/「([^」]{1,60})」/) || [])[1] || "" }; }
    else if (cur && l.trim()) cur.body += "\n" + l.trim();
  }
  if (cur) out.push(cur);
  out.forEach(o => { o.type = catOf(o.body); o.judge = JUDGE.test(o.body); if (!o.quote) o.quote = (o.body.match(/「([^」]{1,60})」/) || [])[1] || ""; });
  return out;
}
const WHO = { ai: "AI", hashimoto: "橋本", other: "他", mine: "自分" };
// AIの指摘(先)に、橋本さんの指摘(後)をぶら下げる。re が入っていればそれに従い、無ければ時刻の近さ(8秒以内)で結ぶ
function fbThreads() {
  const fb = items.filter(i => i.kind !== "mine"), ai = fb.filter(i => i.kind === "ai"), kids = new Map(), heads = [];
  const gap = (a, h) => Math.max(0, Math.max(a.start || 0, h.start || 0) - Math.min(a.end || a.start || 0, h.end || h.start || 0));
  fb.forEach(i => {
    if (i.kind !== "hashimoto") { heads.push(i); return; }
    let to = null;
    if (i.re && i.re !== "none") to = ai.find(a => a.id === i.re) || null;
    if (!to && i.re !== "none" && !i.re) { const c = ai.map(a => [gap(a, i), Math.abs((a.start || 0) - (i.start || 0)), a]).filter(x => x[0] <= 8).sort((x, y) => x[0] - y[0] || x[1] - y[1])[0]; if (c) to = c[2]; }
    if (to) { if (!kids.has(to.id)) kids.set(to.id, []); kids.get(to.id).push(i); } else heads.push(i);
  });
  return heads.map(h => ({ head: h, kids: (kids.get(h.id) || []).sort((a, c) => (a.start || 0) - (c.start || 0)) }));
}
function whoOf(t) { return t.head.kind === "ai" ? (t.kids.length ? "AI＋橋本" : "AIだけ") : t.head.kind === "hashimoto" ? "橋本だけ" : "その他"; }
function renderFb() {
  const b = $("#tabBody");
  const th = fbThreads();
  const goT = fbFocus ? th.find(t => t.head.id === fbFocus || t.kids.some(k => k.id === fbFocus)) : null; fbFocus = null;
  if (goT) { fltKind.clear(); fltDec.clear(); fltWho.clear(); }
  const cats = [...new Set(th.map(t => t.head.type))];
  const whos = ["AI＋橋本", "AIだけ", "橋本だけ", "その他"].filter(w => th.some(t => whoOf(t) === w));
  let list = th.filter(t => (!fltKind.size || fltKind.has(t.head.type)) && (!fltDec.size || fltDec.has(t.head.decision || "未判断")) && (!fltWho.size || fltWho.has(whoOf(t))));
  const jd = t => (t.head.judge || t.kids.some(k => k.judge)) ? 1 : 0;
  list.sort((a, c) => jd(c) - jd(a) || (a.head.start || 0) - (c.head.start || 0));
  b.innerHTML = `<details class="card"${th.length ? "" : " open"}><summary><b>指摘を取り込む</b> <span class="meta">Backlogのコメントを貼り付ける。AIチェック → 橋本さん の順に入れる</span></summary>
    <div class="row" style="margin-top:8px"><select id="imKind" style="width:auto"><option value="hashimoto">橋本さん</option><option value="ai">AIチェック</option><option value="other">その他</option></select></div>
    <textarea id="imText" placeholder="12:34 深井さん「〜」 鼻をすする音をカット&#10;13:05〜13:20 …"></textarea><div class="row"><button class="pri sm" id="imGo">取り込む</button><span class="meta" id="imMsg"></span></div>
    <p class="hint">橋本さんの指摘は、時刻が近いAIの指摘(8秒以内)に自動でぶら下がる。違っていたら、カードの「どの指摘への返事か」で直せる。</p></details>
    ${whos.length ? `<div class="filters"><span class="meta">出どころ</span>${whos.map(w => `<button class="chip${fltWho.has(w) ? " on" : ""}" data-fw="${w}">${w} ${th.filter(t => whoOf(t) === w).length}</button>`).join("")}</div>` : ""}
    <div class="filters">${cats.map(c => `<button class="chip${fltKind.has(c) ? " on" : ""}" data-fk="${esc(c)}">${esc(c)} ${th.filter(t => t.head.type === c).length}</button>`).join("")}</div>
    <div class="filters">${["未判断", "採用", "不採用", "保留"].map(d => `<button class="chip${fltDec.has(d) ? " on" : ""}" data-fd="${d}">${d} ${th.filter(t => (t.head.decision || "未判断") === d).length}</button>`).join("")}</div>
    ${fltKind.size === 1 ? `<div class="row"><button class="sm" id="bulkAdopt">表示中の未判断を全部「採用」</button><input id="bulkNote" placeholder="まとめての一言(例: 呼吸系は指摘どおり全部カットで)" style="flex:1 1 240px"></div>` : ""}
    <div id="fbList">${list.length ? list.map(t => itemCard(t.head, t.kids)).join("") : '<p class="empty">指摘はまだない。</p>'}</div>`;
  $("#imGo").onclick = async () => { const arr = parseBacklog($("#imText").value, $("#imKind").value); if (!arr.length) { $("#imMsg").textContent = "時刻(例 12:34)で始まる行が見つからなかった"; return; } const bt = writeBatch(db); arr.forEach(a => bt.set(doc(collection(db, "episodes", ep.id, "items")), { ...a, decision: null, reply: "", by: me.email, createdAt: Date.now() })); await bt.commit(); $("#imMsg").textContent = arr.length + "件取り込んだ"; };
  b.querySelectorAll("[data-fk]").forEach(x => x.onclick = () => { const k = x.dataset.fk; fltKind.has(k) ? fltKind.delete(k) : fltKind.add(k); renderEp(); });
  b.querySelectorAll("[data-fd]").forEach(x => x.onclick = () => { const k = x.dataset.fd; fltDec.has(k) ? fltDec.delete(k) : fltDec.add(k); renderEp(); });
  b.querySelectorAll("[data-fw]").forEach(x => x.onclick = () => { const k = x.dataset.fw; fltWho.has(k) ? fltWho.delete(k) : fltWho.add(k); renderEp(); });
  const ba = $("#bulkAdopt"); if (ba) ba.onclick = async () => { const note = $("#bulkNote").value.trim(); const bt = writeBatch(db); list.filter(t => !t.head.decision).forEach(t => bt.update(doc(db, "episodes", ep.id, "items", t.head.id), { decision: "採用", reply: note, decidedAt: Date.now() })); await bt.commit(); };
  b.querySelectorAll("[data-re]").forEach(x => x.onchange = () => updateDoc(doc(db, "episodes", ep.id, "items", x.dataset.re), { re: x.value }));
  bindItems(b);
  if (goT) { const c = b.querySelector(`.item[data-id="${CSS.escape(goT.head.id)}"]`); if (c) { c.scrollIntoView({ block: "center" }); c.classList.add("flash"); setTimeout(() => c.classList.remove("flash"), 1400); c.querySelector("[data-reply]")?.focus({ preventScroll: true }); } }
}
// 橋本さんの指摘を、どのAI指摘への返事にするかの選択(前後90秒のAI指摘から選ぶ)
function reSelect(h, cur) {
  const near = items.filter(a => a.kind === "ai" && Math.abs((a.start || 0) - (h.start || 0)) <= 90).sort((a, c) => (a.start || 0) - (c.start || 0));
  if (!near.length) return "";
  return `<label class="resel">どの指摘への返事か <select data-re="${esc(h.id)}"><option value="none"${cur ? "" : " selected"}>返事ではない(橋本さん独自の指摘)</option>${near.map(a => `<option value="${esc(a.id)}"${cur === a.id ? " selected" : ""}>AI ${fmt(a.start)} ${esc(String(a.body || "").replace(/^\s*[\d:：〜~～\-– ]+/, "").replace(/\s+/g, " ").slice(0, 24))}</option>`).join("")}</select></label>`;
}
function itemCard(i, kids = []) {
  const judge = i.judge || kids.some(k => k.judge);
  const src = i.kind === "ai" && kids.length ? '<span class="tag who-ai">AI</span><span class="tag who-hashimoto">＋橋本</span>' : `<span class="tag who-${i.kind}">${WHO[i.kind] || ""}</span>`;
  return `<div class="item k-${i.kind}${judge && !i.decision ? " judge" : ""}${i.decision ? " d-" + i.decision : ""}" data-id="${esc(i.id)}">
   <div class="head"><span class="time" data-seek="${i.start || 0}">${fmt(i.start)}</span>${src}<span class="tag">${esc(i.type || "")}</span>${judge ? '<span class="tag warn">判断が要る</span>' : ""}${i.decision ? `<span class="tag ${i.decision === "採用" ? "ok" : i.decision === "保留" ? "org" : ""}">${i.decision}</span>` : ""}</div>
   ${i.kind === "ai" ? '<div class="lbl who-ai-t">① AIの指摘</div>' : i.kind === "hashimoto" ? '<div class="lbl who-hashimoto-t">橋本さんの指摘(AIは触れていない)</div>' : ""}
   <div class="body">${esc(i.body || i.instruction || "")}</div>
   ${i.kind === "ai" ? (kids.length ? kids.map(k => `<div class="re"><div class="lbl who-hashimoto-t">② 橋本さん → このAIの指摘について <span class="time" data-seek="${k.start || 0}">${fmt(k.start)}</span></div><div class="body">${esc(k.body || "")}</div>${reSelect(k, i.id)}</div>`).join("") : '<div class="re none">② 橋本さんは、この指摘に触れていない</div>') : ""}
   ${i.kind === "hashimoto" ? reSelect(i, "") : ""}
   ${i.kind === "mine" ? `<div class="dec"><button class="sm ghost" data-del="${esc(i.id)}">削除</button></div>` :
    `<div class="dec"><span class="lbl">③ 深井の判断</span>${["採用", "不採用", "保留"].map(d => `<button class="sm${i.decision === d ? " on" : ""}" data-dec="${d}">${d}</button>`).join("")}<input data-reply value="${esc(i.reply || "")}" placeholder="一言(任意)"></div>`}</div>`;
}
function bindItems(root) {
  root.querySelectorAll("[data-seek]").forEach(el => el.onclick = () => { seek(+el.dataset.seek - 2); audio.play().catch(() => {}); });
  root.querySelectorAll(".item").forEach(card => {
    const id = card.dataset.id;
    card.querySelectorAll("[data-dec]").forEach(btn => btn.onclick = () => { const it = items.find(x => x.id === id); const d = btn.dataset.dec; updateDoc(doc(db, "episodes", ep.id, "items", id), { decision: it.decision === d ? null : d, decidedAt: Date.now() }); });
    const r = card.querySelector("[data-reply]"); if (r) r.onchange = () => updateDoc(doc(db, "episodes", ep.id, "items", id), { reply: r.value });
    const del = card.querySelector("[data-del]"); if (del) del.onclick = () => deleteDoc(doc(db, "episodes", ep.id, "items", id));
  });
}

/* ---------- タブ: 自分の指示 ---------- */
// 指示の前後だけを、カットを反映して聞く
const PV_WINS = [[10, "10秒"], [30, "30秒"], [60, "1分"], [180, "3分"], [300, "5分"]];
let pvWin = (() => { try { const v = +localStorage.getItem("onsei-pv-win"); return PV_WINS.some(w => w[0] === v) ? v : 10; } catch (e) { return 10; } })();
let pv = null; // 聞いている最中: { id, stopAt, prev(通しの試聴がもともと入っていたか) }
function endPv(pause) {
  if (!pv) return; const p = pv; pv = null;
  if (pause && !audio.paused) audio.pause();
  if (!p.prev) { cutPrev = false; clearInterval(cutTimer); cutTimer = null; }
  document.querySelectorAll("[data-pv].on").forEach(x => { x.classList.remove("on"); x.textContent = "▶ 前後を聞く"; });
}
function playAround(it, btn) {
  if (pv && pv.id === it.id) { endPv(true); return; }
  endPv(false);
  if (!audio.src || !audio.duration) { banner("音源をまだ読み込んでいる。少し待ってから押して。"); return; }
  const prev = cutPrev; calcCuts(); cutPrev = true; clearInterval(cutTimer); cutTimer = setInterval(cutSkip, 60);
  pv = { id: it.id, stopAt: Math.min(audio.duration, Math.max(it.end || 0, it.start || 0) + pvWin), prev };
  seek(Math.max(0, (it.start || 0) - pvWin)); audio.play().catch(() => {});
  if (btn) { btn.classList.add("on"); btn.textContent = "■ 止める"; }
}
function renderMine() {
  const b = $("#tabBody"); const list = items.filter(i => i.kind === "mine");
  b.innerHTML = `<p class="meta">文字起こしで選んだ箇所と、再生バーのボタンで付けた印。文面は、そのまま「投稿」の文面に入る。</p>
    <p class="lbl" style="margin:12px 0 4px">前後を聞く長さ</p><div class="pvbar">${PV_WINS.map(([v, l]) => `<button type="button" class="chip${pvWin === v ? " on" : ""}" data-pvw="${v}">${l}</button>`).join("")}</div>
    <p class="hint">「▶ 前後を聞く」を押すと、その指示の少し前から少し後までを、カットした所を飛ばして再生する。</p>
    <label class="follow" style="margin:4px 0 8px"><input type="checkbox" id="cutAll" ${cutPrev && !pv ? "checked" : ""}> 通して聞くときも、カットした所を飛ばす</label>` + (list.length ? list.map(i => `<div class="item" data-id="${esc(i.id)}"><div class="head"><span class="time" data-seek="${i.start || 0}">${fmt(i.start)}</span><span class="tag">${esc(i.type === "フィラー" ? "フィラー音を削除" : i.type)}</span></div><textarea data-ins style="min-height:56px">${esc(i.instruction)}</textarea><div class="dec"><button type="button" class="sm${pv && pv.id === i.id ? " on" : ""}" data-pv>${pv && pv.id === i.id ? "■ 止める" : "▶ 前後を聞く"}</button><button class="sm ghost" data-del>削除</button></div></div>`).join("") : '<p class="empty">まだない。</p>');
  b.querySelectorAll("[data-seek]").forEach(el => el.onclick = () => { seek(+el.dataset.seek - 2); audio.play().catch(() => {}); });
  b.querySelectorAll("[data-pvw]").forEach(x => x.onclick = () => { pvWin = +x.dataset.pvw; try { localStorage.setItem("onsei-pv-win", String(pvWin)); } catch (e) {} b.querySelectorAll("[data-pvw]").forEach(y => y.classList.toggle("on", y === x)); });
  $("#cutAll").onchange = e => { endPv(false); setCutPrev(e.target.checked); };
  b.querySelectorAll(".item").forEach(c => { const id = c.dataset.id; c.querySelector("[data-ins]").onchange = e => updateDoc(doc(db, "episodes", ep.id, "items", id), { instruction: e.target.value }); c.querySelector("[data-del]").onclick = () => deleteDoc(doc(db, "episodes", ep.id, "items", id)); c.querySelector("[data-pv]").onclick = e => { const it = items.find(x => x.id === id); if (it) playAround(it, e.currentTarget); }; });
}

/* ---------- タブ: まとめて削除 ---------- */
let bulkWord = "はい", bulkHits = [];
function findHits(word) {
  const out = []; if (!word) return out;
  segs.forEach((s, i) => {
    if (s.w && s.w.length) { s.w.forEach(w => { if (norm(w[2]) === norm(word) || String(w[2]).trim() === word) out.push({ i, s: w[0], e: w[1], ctx: s.t }); }); }
    else { let k = s.t.indexOf(word); while (k >= 0) { const L = Math.max(1, s.t.length); out.push({ i, s: s.s + (s.e - s.s) * k / L, e: s.s + (s.e - s.s) * (k + word.length) / L, ctx: s.t }); k = s.t.indexOf(word, k + word.length); } }
  });
  return out;
}
function renderBulk() {
  const b = $("#tabBody");
  if (!segs.length) { b.innerHTML = '<p class="empty">文字起こしを読み込むと使える。</p>'; return; }
  bulkHits = findHits(bulkWord);
  b.innerHTML = `<div class="row"><input id="bw" value="${esc(bulkWord)}" style="width:12em"><button class="sm" id="bwGo">探す</button>${["はい", "うん", "えー", "あの", "なんか"].map(w => `<button class="chip" data-w="${w}">${w}</button>`).join("")}</div>
   <p class="meta">${bulkHits.length}か所。発言者が分からないので、削除したいものだけ残してチェックする。</p>
   <div class="row"><select id="bSpk" style="width:auto">${SPEAKERS.map(s => `<option>${s}</option>`).join("")}<option value="">(話者なし)</option></select><button class="pri sm" id="bAdd">チェックしたものを削除指示にする</button><button class="sm ghost" id="bAll">全部チェック/外す</button></div>
   <div>${bulkHits.map((h, k) => `<label class="item" style="display:flex;gap:10px;font-weight:400"><input type="checkbox" data-k="${k}" style="width:auto"><span class="time" data-seek="${h.s}">${fmt(h.s)}</span><span>${esc(h.ctx.slice(0, 80))}</span></label>`).join("")}</div>`;
  $("#bwGo").onclick = () => { bulkWord = $("#bw").value.trim(); renderEp(); };
  b.querySelectorAll("[data-w]").forEach(c => c.onclick = () => { bulkWord = c.dataset.w; renderEp(); });
  b.querySelectorAll("[data-seek]").forEach(el => el.onclick = ev => { ev.preventDefault(); seek(+el.dataset.seek - 1.5); audio.play().catch(() => {}); });
  $("#bAll").onclick = () => { const cbs = [...b.querySelectorAll("[data-k]")]; const on = !cbs.every(c => c.checked); cbs.forEach(c => c.checked = on); };
  $("#bAdd").onclick = async () => {
    const ks = [...b.querySelectorAll("[data-k]:checked")].map(c => +c.dataset.k); if (!ks.length) return;
    const spk = $("#bSpk").value; const bt = writeBatch(db);
    ks.forEach(k => { const h = bulkHits[k]; bt.set(doc(collection(db, "episodes", ep.id, "items")), { kind: "mine", type: "カット", start: h.s, end: h.e, quote: bulkWord, speaker: spk, instruction: `${fmt(h.s)} ${spk ? spk : ""}「${bulkWord}」を削除`, by: me.email, createdAt: Date.now(), bulk: true }); });
    await bt.commit(); banner(ks.length + "件の削除指示を作った"); setTimeout(() => banner(""), 2500);
  };
}

/* ---------- タブ: 修正版チェック ---------- */
let revSegs = null, revFor = null;
async function renderRev() {
  const b = $("#tabBody");
  if (revSegs === null && ep.revChunks) revSegs = await loadTranscript(ep.id, "rev").catch(() => []);
  const targets = [...items.filter(i => i.kind === "mine" && i.quote && /カット|削除|言い直し|差し替え/.test(i.type)), ...items.filter(i => i.kind !== "mine" && i.decision === "採用" && i.quote)];
  let res = "";
  if (revSegs && revSegs.length) {
    const full = revSegs.map(s => norm(s.t));
    const left = targets.filter(t => { const q = norm(t.quote); return q.length >= 2 && full.some(x => x.includes(q)); });
    res = `<h2>直っていない可能性があるもの(${left.length}/${targets.length})</h2>` + (left.length ? left.map(t => { const k = revSegs.findIndex(s => norm(s.t).includes(norm(t.quote))); return `<div class="item judge"><div class="head"><span class="tag">元 ${fmt(t.start)}</span><span class="tag warn">修正版 ${fmt(revSegs[k]?.s)}</span></div><div class="body">${esc(t.instruction || t.body)}</div></div>`; }).join("") : '<p class="empty">指示した箇所は、修正版の文字起こしから全部消えている。</p>');
  }
  b.innerHTML = `<div class="card"><b>FUBIの修正版を確かめる</b><p class="sub">修正版の文字起こし(json・srt・vtt)を読み込むと、カット・差し替えを指示した言葉がまだ残っていないかを照らし合わせる。言葉の一致で見るので、最後は耳で確かめて。</p><input type="file" id="revFile" accept=".json,.srt,.vtt,.tsv,.txt"></div>${res}`;
  $("#revFile").onchange = async e => { const f = e.target.files[0]; if (!f) return; try { const s = parseTranscript(await f.text(), f.name); await saveTranscript(ep.id, s, "rev"); revSegs = s; renderEp(); } catch (x) { banner("読み込めなかった: " + x.message); } };
}

/* ---------- タブ: 書き出し ---------- */
function buildOut() {
  const e = ep; const lines = [];
  const th = fbThreads(); const fb = th.filter(t => t.head.decision).sort((a, b) => a.head.start - b.head.start);
  const mine = items.filter(i => i.kind === "mine").sort((a, b) => a.start - b.start);
  if (fb.length) {
    lines.push("■ 指摘への返事");
    fb.forEach(t => { const i = t.head; lines.push(`${fmt(i.start)} ${i.kind === "ai" && t.kids.length ? "AI・橋本さん" : ({ hashimoto: "橋本さん", ai: "AI", other: "" })[i.kind] || ""}の指摘 → ${i.decision === "採用" ? "修正お願いします" : i.decision === "不採用" ? "そのままでOK" : "保留"}${i.reply ? "(" + i.reply + ")" : ""}`); });
    lines.push("");
  }
  const fil = mine.filter(i => i.type === "フィラー"), rest = mine.filter(i => i.type !== "フィラー");
  if (rest.length) { lines.push("■ 深井からの追加の指示"); rest.forEach(i => lines.push(i.instruction)); }
  if (fil.length) { // フィラー音は、範囲だけを並べて1つの指示にまとめる(文面を自分で書き換えたものは、そのまま出す)
    if (rest.length) lines.push("");
    lines.push("■ フィラー音の削除(下の範囲の「えー」「あの」などを削ってください)");
    fil.forEach(i => lines.push(i.autoIns && i.instruction === i.autoIns ? `${fmt(i.start)}-${fmt(i.end)}${i.speaker ? " " + i.speaker : ""}` : i.instruction));
  }
  const pending = th.filter(t => !t.head.decision).length;
  return { text: lines.join("\n"), pending };
}
const BL = "https://coten.backlog.com/api/v2";
const blKey = () => { try { return localStorage.getItem("onsei-backlog-key") || ""; } catch (e) { return ""; } };
async function blRecent(issueKey) {
  const r = await fetch(`${BL}/issues/${encodeURIComponent(issueKey)}/comments?count=5&order=desc&apiKey=${encodeURIComponent(blKey())}`);
  if (r.status === 401) throw new Error("APIキーが違う");
  if (r.status === 404) throw new Error("課題が見つからない(課題キーを確かめて)");
  if (!r.ok) throw new Error("Backlogを読めなかった(" + r.status + ")");
  return r.json();
}
async function blPost(issueKey, text) {
  await blRecent(issueKey); // キーと課題を先に確かめる
  const url = `${BL}/issues/${encodeURIComponent(issueKey)}/comments?apiKey=${encodeURIComponent(blKey())}`;
  const opt = { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "content=" + encodeURIComponent(text) };
  try { const r = await fetch(url, opt); if (r.ok) return true; }
  catch (e) { /* 返事を読めない設定のことがある。送り直すと二重になるので、付いたかどうかを読んで確かめる */ }
  {
    await new Promise(r => setTimeout(r, 2500));
    const list = await blRecent(issueKey); const head = text.slice(0, 40);
    if (list.some(c => (c.content || "").startsWith(head) && Date.now() - new Date(c.created).getTime() < 5 * 60000)) return true;
    throw new Error("投稿を確かめられなかった。Backlogの課題を開いて、付いているか見て。付いていなければコピーして貼って");
  }
}
/* ---------- 指示の写しをドライブに置く ----------
   FUBIに出した指示の写しを、自分のドライブの「オベロス_書き出し」に置く。オベロスを開いていない間に、
   クラウド側の見張り(ウルナンム)が、FUBIの修正版に指示が反映されたかを確かめるのに使う。
   このアプリが書けるのは、自分で作ったこのフォルダと、その中のファイルだけ */
const EXPORT_DIR = "オベロス_書き出し", GUP = "https://www.googleapis.com/upload/drive/v3/files", GFI = "https://www.googleapis.com/drive/v3/files";
async function gwrite(method, url, body, type) {
  if (!driveToken) { const e = new Error("ドライブにつながっていない"); e.status = 401; throw e; }
  const r = await fetch(url, { method, headers: { Authorization: "Bearer " + driveToken, "Content-Type": type }, body });
  if (!r.ok) { const e = new Error("ドライブに書けなかった(" + r.status + ")"); e.status = r.status; throw e; }
  return r.json();
}
const exportWho = () => String(me?.email || "x").replace(/[^a-z0-9]/gi, "_");
async function exportDir(fresh) {
  if (!fresh) { const st = await getDoc(doc(db, "config", "export")).catch(() => null); const id = st && st.exists() ? (st.data().folders || {})[exportWho()] : ""; if (id) return id; }
  const j = await gwrite("POST", GFI + "?fields=id", JSON.stringify({ name: EXPORT_DIR, mimeType: "application/vnd.google-apps.folder" }), "application/json");
  const b = writeBatch(db); b.set(doc(db, "config", "export"), { folders: { [exportWho()]: j.id } }, { merge: true }); await b.commit();
  return j.id;
}
// ファイル名は、音源の名前から版を取ったもの(s52_01_アベドとユヌス)。見張りは、これで新しい版と結び付ける
const exportBase = e => { const n = String(e.srcName || "").replace(/\.[a-z0-9]+$/i, ""); return n ? n.replace(/-\d+$/, "") : `${e.series || ""}_${e.no || ""}`; };
function exportPayload(e, text) {
  // どの版を聞いて出した指示か。投稿したあと、置く前に版が差し替わっていたら、投稿したときの版
  const src = (e.postedAt && (e.exportedAt || 0) < e.postedAt && e.postedSrc) || e.srcName || "", r1 = x => Math.round((+x || 0) * 10) / 10;
  const ok = i => !i.expSrc || i.expSrc === src; // 前の版のときに出し終えた指示は入れない(時刻が前の版のものなので)
  const out = [];
  items.filter(i => i.kind === "mine" && ok(i)).forEach(i => out.push({ id: i.id, src: "mine", act: i.type || "", t0: r1(i.start), t1: r1(i.end ?? i.start), text: i.quote || "", instruction: String(i.instruction || i.note || "").slice(0, 400) }));
  fbThreads().filter(t => t.head.decision === "採用" && ok(t.head)).forEach(t => { const i = t.head; out.push({ id: i.id, src: i.kind, act: i.type || "", t0: r1(i.start), t1: r1(i.end ?? i.start), text: i.quote || "", instruction: String(i.body || "").slice(0, 400), decision: "採用", reply: String(i.reply || "").slice(0, 200) }); });
  out.sort((a, b) => a.t0 - b.t0);
  return { type: "onsei-export", v: 1, series: e.series || "", no: e.no || "", title: e.title || "", backlogKey: e.backlogKey || "", audioName: src, audioId: e.localOnly ? "" : (e.driveFileId || ""), ver: e.ver || 0, postedAt: e.postedAt || null, exportedAt: Date.now(), by: me?.email || "", text: text || "", items: out };
}
async function exportInstr(text) {
  const e = ep, p = exportPayload(e, text), body = JSON.stringify(p, null, 1), name = `オベロス指示__${exportBase(e)}.json`;
  let fid = e.exportFileId || "";
  if (fid) { try { await gwrite("PATCH", `${GUP}/${fid}?uploadType=media&fields=id`, body, "application/json"); } catch (x) { if (x.status !== 404) throw x; fid = ""; } }
  if (!fid) {
    const mk = async dir => { const bd = "obx" + Date.now().toString(36), meta = JSON.stringify({ name, parents: [dir], mimeType: "application/json" }); return (await gwrite("POST", GUP + "?uploadType=multipart&fields=id", `--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n--${bd}--`, "multipart/related; boundary=" + bd)).id; };
    try { fid = await mk(await exportDir(false)); } catch (x) { if (x.status !== 404) throw x; fid = await mk(await exportDir(true)); } // フォルダが消されていたら作り直す
  }
  const b = writeBatch(db); b.update(doc(db, "episodes", e.id), { exportFileId: fid, exportedAt: Date.now(), exportN: p.items.length, exportSrc: p.audioName });
  if (p.audioName) p.items.forEach(i => { const it = items.find(x => x.id === i.id); if (it && !it.expSrc) b.update(doc(db, "episodes", e.id, "items", i.id), { expSrc: p.audioName }); });
  await b.commit();
  return p.items.length;
}
const expTried = new Set();
function renderOut() {
  const b = $("#tabBody"); const o = buildOut(); const has = !!blKey();
  b.innerHTML = `<div class="card"><b>ここは、FUBIに修正を頼む最後の画面。</b>
  <p class="sub">この回で入れた指示と、橋本さん・AIの指摘への判断を、FUBIが読む書式で1つの文面にまとめてある。「Backlogに投稿」を押すと、下の枠の文面がそのまま、この回のBacklogの課題にコメントとして付く。FUBIはそれを見て直す。</p></div>
  ${o.pending ? `<p class="meta"><b style="color:var(--red)">まだ判断していない指摘が${o.pending}件ある。</b>判断していない指摘は、文面に入らない。</p>` : ""}
  <p class="lbl">FUBIに送る文面</p>
  <pre class="out" id="outPre">${esc(o.text || "(まだ何もない。指示を入れるか、指摘に採用・不採用を付けると、ここに出る)")}</pre>
  <label>送り先(Backlogの課題キー) <span class="hint">この回のBacklogの課題の番号。課題のアドレスの最後の部分</span><input id="blIssue" value="${esc(ep.backlogKey || "")}" placeholder="CR_EDITING_UPLOADING-910"></label>
  <p class="meta" style="margin:8px 0 0">投稿に使うBacklogのキー: ${has ? "✓ この端末に保存済み" : '未設定 <button type="button" class="sm" id="blKeyGo">設定で入れる</button>'}</p>
  <div class="row" style="margin-top:12px"><button class="pri" id="blGo" ${o.text ? "" : "disabled"}>Backlogに投稿</button><button id="cp">コピー</button>${ep.backlogKey ? `<a class="btn ghost" target="_blank" rel="noopener" href="https://coten.backlog.com/view/${esc(ep.backlogKey)}">課題を開く</a>` : ""}<button class="ghost" id="doneBtn">${ep.done ? "確認済みを外す" : "確認済みにする"}</button></div>
  <p class="meta" id="cpm">${ep.postedAt ? "前回の投稿: " + new Date(ep.postedAt).toLocaleString("ja-JP") : ""}</p>
  <p class="hint">「コピー」は、文面だけ写して、自分でBacklogに貼りたいときに使う。「確認済みにする」は、一覧でこの回に済みの印を付けるだけで、Backlogには何も送らない。</p>
  <p class="meta" id="expRow" style="margin-top:14px">反映チェック用の写し: <span id="expSt"></span> <button type="button" class="sm" id="expGo" hidden></button></p>
  <p class="hint">上の指示の写しを、自分のドライブ(フォルダ「オベロス_書き出し」)に置く。FUBIの修正版が届くと、オベロスを開いていなくても、AIがこの写しと照らし合わせて、指示が反映されたかを確かめる。投稿すると自動で置く。</p>`;
  const expWhen = () => ep.exportedAt ? `✓ ${new Date(ep.exportedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} に置いた(${ep.exportN ?? 0}件)` : "まだ置いていない";
  const expShow = (t, btn) => { const st = $("#expSt"), g = $("#expGo"); if (!st || !g) return; st.textContent = t; g.hidden = !btn; g.disabled = false; if (btn) g.textContent = btn; };
  const expRun = async tap => {
    const g = $("#expGo"); if (g) g.disabled = true; expShow("ドライブに置いている…");
    try {
      if (!driveToken) { if (!tap) throw Object.assign(new Error("ドライブにつながっていない"), { status: 401 }); await connectDrive(); }
      let n; try { n = await exportInstr(o.text); }
      catch (x) { if (!tap || (x.status !== 401 && x.status !== 403)) throw x; await connectDrive(); n = await exportInstr(o.text); } // 書く許可がまだ無いときは、つなぎ直すと許可を聞かれる
      expShow(`✓ いま置いた(${n}件)`, "置き直す");
    } catch (x) { expShow(x.status === 401 || x.status === 403 ? "まだ置けていない(ドライブにつないで、書く許可を出す必要がある)" : "置けなかった: " + (x.message || x), "ドライブにつないで置く"); }
  };
  expShow(o.text ? expWhen() : "指示がまだ無い", o.text ? (ep.exportedAt ? "置き直す" : "ドライブに置く") : "");
  { const g = $("#expGo"); if (g) g.onclick = () => expRun(true); }
  // 投稿したあと、まだ置いていなければ、ドライブにつながっているときに1回だけ自動で置く
  if (o.text && ep.postedAt && (ep.exportedAt || 0) < ep.postedAt && driveToken && !expTried.has(ep.id + ":" + ep.postedAt)) { expTried.add(ep.id + ":" + ep.postedAt); expRun(false); }
  { const g = $("#blKeyGo"); if (g) g.onclick = () => $("#setBtn").click(); }
  $("#cp").onclick = () => navigator.clipboard.writeText(o.text).then(() => $("#cpm").textContent = "コピーした", () => $("#cpm").textContent = "コピーできなかった");
  $("#doneBtn").onclick = () => updateDoc(doc(db, "episodes", ep.id), { done: !ep.done });
  $("#blIssue").onchange = e => updateDoc(doc(db, "episodes", ep.id), { backlogKey: e.target.value.trim() });
  let armed = false;
  $("#blGo").onclick = async () => {
    const issue = $("#blIssue").value.trim(), btn = $("#blGo"), msg = $("#cpm");
    if (!blKey()) { msg.textContent = "先に、右上の「設定」でBacklogのキーを入れて。"; return; }
    if (!issue) { msg.textContent = "Backlogの課題キーを入れて。"; return; }
    if (!armed) { armed = true; btn.textContent = `上の内容を ${issue} に投稿する(確定)`; btn.style.background = "var(--red)"; btn.style.borderColor = "var(--red)"; btn.style.color = "#fff"; msg.textContent = "上の枠の文面が、そのまま深井名義のコメントになる。よければもう一度押す。"; return; }
    btn.disabled = true; msg.textContent = "投稿中…";
    try { await blPost(issue, o.text); await updateDoc(doc(db, "episodes", ep.id), { postedAt: Date.now(), backlogKey: issue, postedSrc: ep.srcName || "" }); msg.textContent = "投稿した。" + (driveToken ? "" : "反映チェック用の写しは、下の「ドライブに置く」を押すと置ける。"); }
    catch (x) { msg.textContent = "投稿できなかった: " + x.message; btn.disabled = false; }
    armed = false; btn.textContent = "Backlogに投稿"; btn.style = "";
  };
}

/* ---------- AIチェックからの取り込み(ウルナンムがログイン済みのこのページで呼ぶ) ----------
   onseiImport({series, no, title, driveFileId, driveUrl, backlogKey, segs:[{s,e,t}], findings:[{start,end,quote,body,type}]})
   同じBacklog課題(なければシリーズ+回)のエピソードがあれば更新、なければ作る。AIの指摘は毎回入れ替える。 */
window.onseiImport = async (d) => {
  if (!me) throw new Error("ログインしていない");
  let e = episodes.find(x => (d.backlogKey && x.backlogKey === d.backlogKey) || (x.series === d.series && x.no === d.no));
  let id = e && e.id;
  const base = { series: d.series || "", no: d.no || "", title: d.title || "", driveFileId: d.driveFileId || "", driveUrl: d.driveUrl || "", backlogKey: d.backlogKey || "", localOnly: false };
  if (!id) { const r = await addDoc(collection(db, "episodes"), { ...base, createdAt: Date.now(), createdBy: me.email, chunks: 0, source: "ai" }); id = r.id; }
  else await updateDoc(doc(db, "episodes", id), base);
  if (Array.isArray(d.segs) && d.segs.length) await saveTranscript(id, d.segs);
  if (Array.isArray(d.findings)) {
    const old = await getDocs(collection(db, "episodes", id, "items"));
    const b = writeBatch(db);
    old.forEach(x => { if (x.data().kind === "ai") b.delete(x.ref); });
    d.findings.forEach(f => { const body = f.body || ""; b.set(doc(collection(db, "episodes", id, "items")), { kind: "ai", type: f.type || catOf(body), start: +f.start || 0, end: +f.end || (+f.start || 0) + 3, quote: f.quote || "", body, judge: JUDGE.test(body), decision: null, reply: "", by: "AIチェック", createdAt: Date.now() }); });
    await b.commit();
  }
  return id;
};

/* ---------- 設定(画面の色) ---------- */
function applyTheme(t) {
  const root = document.documentElement; root.style.colorScheme = (t === "light" || t === "dark") ? t : "";
  const dark = t === "dark" || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0f1115" : "#ffffff");
  document.querySelectorAll("#themeRow [data-theme]").forEach(b => b.classList.toggle("on", b.dataset.theme === (t || "auto")));
}
function curTheme() { try { return localStorage.getItem("onsei-theme") || "auto"; } catch (e) { return "auto"; } }
async function renderSaved() {
  const el = $("#savedList"); let all = []; try { all = await idbAll(); } catch (e) {}
  savedKeys = new Set(all.map(x => x.k));
  const mb = n => (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + "MB";
  el.innerHTML = all.length ? all.map(x => { const e = episodes.find(y => y.driveFileId === x.k); return `<div class="srow"><span>${e ? esc(`${e.series || ""} ${e.no || ""}`.trim()) : "(一覧にないエピソード)"} <span class="meta">${mb(x.size)}</span></span><button type="button" class="sm ghost" data-rm="${esc(x.k)}">端末から消す</button></div>`; }).join("") + `<div class="meta">合計 ${mb(all.reduce((a, x) => a + x.size, 0))}</div>` : '<span class="meta">まだ保存された音源はない。</span>';
  el.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => { await idbDel(b.dataset.rm); if (ep && ep.driveFileId === b.dataset.rm) { offlineHas = false; setAStat("音源: 端末から消した(いまは再生できる。次に開くとまた保存される)"); } await renderSaved(); if (view.name === "home") renderHome(); });
}
$("#setBtn").onclick = () => { applyTheme(curTheme()); renderSaved(); $("#dictText").value = userDictText; $("#dictMsg").textContent = ""; aiKeyEdit = false; aiKeyStat(); blKeyEdit = false; blKeyStat(); $("#setDlg").showModal(); };
let blKeyEdit = false;
const blKeyStat = () => {
  const k = blKey(), saved = !!k && !blKeyEdit;
  $("#blKeyTag").textContent = k ? "保存済み" : "未保存"; $("#blKeyTag").className = "tag " + (k ? "ok" : "warn");
  $("#blKeySaved").hidden = !saved; $("#blKeyEmpty").hidden = saved;
  $("#blKeyTail").textContent = k ? `末尾 …${k.slice(-4)} / ${k.length}文字` : "";
};
$("#blKeySave").onclick = () => { const v = $("#blKeyIn").value.replace(/[\s\u200B-\u200D\uFEFF`"'「」]/g, ""); if (!v) { $("#blKeyIn").focus(); return; } try { localStorage.setItem("onsei-backlog-key", v); } catch (e) {} $("#blKeyIn").value = ""; blKeyEdit = false; blKeyStat(); if (view.name === "ep") renderEp(); };
$("#blKeyChange").onclick = () => { blKeyEdit = true; blKeyStat(); $("#blKeyIn").focus(); };
$("#blKeyDel").onclick = () => { try { localStorage.removeItem("onsei-backlog-key"); } catch (e) {} blKeyEdit = false; blKeyStat(); if (view.name === "ep") renderEp(); };
let aiKeyEdit = false;
const aiKeyStat = () => {
  const k = aiKey(), saved = !!k && !aiKeyEdit;
  $("#aiKeyTag").textContent = k ? "保存済み" : "未保存"; $("#aiKeyTag").className = "tag " + (k ? "ok" : "warn");
  $("#aiKeySaved").hidden = !saved; $("#aiKeyEmpty").hidden = saved;
  const kind = !k ? "" : /^sk-ant-api/.test(k) ? "" : /^sk-ant-oat/.test(k) ? "これはClaude Code用のキー(sk-ant-oat…)で、ここでは使えない。Claude Consoleで作るAPIキー(sk-ant-api…)が要る" : /^sk-ant-admin/.test(k) ? "これは管理用のキー(sk-ant-admin…)で、ここでは使えない。ふつうのAPIキー(sk-ant-api…)が要る" : /^sk-ant-/.test(k) ? "" : "Anthropicのキーは sk-ant- で始まる。入っているものは形が違う";
  $("#aiKeyTail").textContent = k ? `はじめ ${k.slice(0, 12)}… / 末尾 …${k.slice(-4)} / ${k.length}文字` : "";
  $("#aiKeyWarn").textContent = kind; $("#aiKeyWarn").hidden = !kind;
};
$("#aiKeySave").onclick = () => { let v = $("#aiKeyIn").value; const m = v.match(/sk-ant-[A-Za-z0-9_\-]+/); v = m ? m[0] : v.replace(/[\s\u200B-\u200D\uFEFF`"'「」]/g, ""); if (!v) { $("#aiKeyIn").focus(); return; } try { localStorage.setItem(AI_KEY, v); } catch (e) {} $("#aiKeyIn").value = ""; aiKeyEdit = false; aiKeyStat(); if (view.name === "ep") renderEp(); };
$("#aiKeyChange").onclick = () => { aiKeyEdit = true; aiKeyStat(); $("#aiKeyIn").focus(); };
$("#aiKeyDel").onclick = () => { try { localStorage.removeItem(AI_KEY); } catch (e) {} aiKeyEdit = false; aiKeyStat(); if (view.name === "ep") renderEp(); };
$("#dictSave").onclick = async () => {
  const text = $("#dictText").value; $("#dictMsg").textContent = "保存中…";
  try { const b = writeBatch(db); b.set(doc(db, "config", "txdict"), { rules: text, by: me?.email || "", at: Date.now() }); await b.commit(); setUserDict(text); $("#dictMsg").textContent = "保存した。開いている字幕に反映した。"; if (view.name === "ep" && ep) { segs = await loadTranscript(ep.id); renderEp(); } }
  catch (e) { $("#dictMsg").textContent = "保存できなかった(" + (e.code || e.message) + ")"; }
};
$("#setClose").onclick = () => $("#setDlg").close();
document.querySelectorAll("#themeRow [data-theme]").forEach(b => b.onclick = () => { try { localStorage.setItem("onsei-theme", b.dataset.theme); } catch (e) {} applyTheme(b.dataset.theme); });
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => applyTheme(curTheme()));
applyTheme(curTheme());

/* ---------- 設定(テーマの色) ---------- */
function curHue() { try { return localStorage.getItem("onsei-hue") || "195"; } catch (e) { return "195"; } }
function applyHue(h) {
  const r = document.documentElement.style; document.documentElement.toggleAttribute("data-plain", h === "white");
  if (h === "white") { r.removeProperty("--h"); r.removeProperty("--cm"); } else { r.setProperty("--h", h === "mono" ? "0" : h); r.setProperty("--cm", h === "mono" ? "0" : "1"); }
  document.querySelectorAll("#hueRow [data-hue]").forEach(b => b.classList.toggle("on", b.dataset.hue === h));
}
document.querySelectorAll("#hueRow [data-hue]").forEach(b => b.onclick = () => { try { localStorage.setItem("onsei-hue", b.dataset.hue); } catch (e) {} applyHue(b.dataset.hue); });
applyHue(curHue());

/* ---------- 設定(字幕の文字の大きさ) ---------- */
const TXS = { s: "16px", m: "19px", l: "23px" };
function curTxSize() { try { const v = localStorage.getItem("onsei-txsize"); return TXS[v] ? v : "m"; } catch (e) { return "m"; } }
function applyTxSize(v) { document.documentElement.style.setProperty("--tx-size", TXS[v] || TXS.m); document.querySelectorAll("#sizeRow [data-size]").forEach(b => b.classList.toggle("on", b.dataset.size === v)); }
document.querySelectorAll("#sizeRow [data-size]").forEach(b => b.onclick = () => { try { localStorage.setItem("onsei-txsize", b.dataset.size); } catch (e) {} applyTxSize(b.dataset.size); });
applyTxSize(curTxSize());
