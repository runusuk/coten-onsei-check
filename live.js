// オベロス 収録チェック(収録中に、話した内容を文字にして、カンペと参考文献に照らす)
// 決まり(共通ルール v3.8 §4): 文字起こしAI(Gemini)とAnthropicのキーは、龍之介が収録PCのこの画面に自分で入れる。キーはこの端末のブラウザにだけ置く。
// 流れ: マイク → 16kHzのPCM → Gemini Live(gemini-3.5-transcribe-live。1接続10分までなので9分半ごとにつなぎ替え)
//       → 確定した文を時刻つきで並べる → 約1分ごとに新しい分を、カンペと参考文献の該当ページと一緒にClaudeへ → 要確認を右に出す
// カンペと参考文献は、ウルナンムがドライブの「オベロス_収録チェック」に置く(収録カンペ__*.json / 文献__*.json)。
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import { initializeFirestore, doc, setDoc, updateDoc, onSnapshot, collection, getDocs } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = initializeFirestore(fb, {});
const provider = new GoogleAuthProvider();
provider.addScope("https://www.googleapis.com/auth/drive.readonly");
provider.addScope("https://www.googleapis.com/auth/drive.file");
provider.setCustomParameters({ hd: "coten.co.jp", prompt: "select_account" });

const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = s => { s = Math.max(0, Math.floor(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
const toast = t => { const e = $("#toast"); e.textContent = t; e.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => e.hidden = true, 4000); };
const log = t => { const e = $("#log"); if (!e) return; e.textContent = (`[${new Date().toLocaleTimeString()}] ${t}\n` + e.textContent).slice(0, 8000); };
const ls = { get: k => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }, set: (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) {} } };

const GEM_KEY = "onsei-gemini-key", AI_KEY = "onsei-anthropic-key";
const GEM_MODEL = "models/gemini-3.5-transcribe-live";
const AI_MODEL = "claude-sonnet-5-5";
const LIVE_DIR = "オベロス_収録チェック", EXPORT_DIR = "オベロス_書き出し";
const SESSION_MAX = 570; // 秒。Geminiの1接続は10分までなので、その前につなぎ替える
const CHECK_EVERY = 3;   // 秒ごとに照らし合わせる(龍之介 2027-01-01: 3秒ごと。新しく確定した文があるときだけ送る)
const BACKUP = "onsei-live-backup";

/* ---------- ログインとドライブ ---------- */
let me = null, token = null;
try { const t = JSON.parse(sessionStorage.getItem("onsei-drive-token") || "null"); if (t && t.exp > Date.now()) token = t.v; } catch (e) {}
async function connect() {
  const r = await signInWithPopup(auth, provider); const c = GoogleAuthProvider.credentialFromResult(r);
  if (c && c.accessToken) { token = c.accessToken; try { sessionStorage.setItem("onsei-drive-token", JSON.stringify({ v: token, exp: Date.now() + 50 * 60 * 1000 })); } catch (e) {} }
  return token;
}
async function gfetch(url, opt = {}) {
  if (!token) await connect();
  const go = () => fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: "Bearer " + token } });
  let r = await go(); if (r.status === 401) { await connect(); r = await go(); }
  if (!r.ok) throw new Error("ドライブ(" + r.status + ")");
  return r;
}
const GFI = "https://www.googleapis.com/drive/v3/files", GUP = "https://www.googleapis.com/upload/drive/v3/files";
async function dlist(q, fields = "id,name,modifiedTime,size") {
  const j = await (await gfetch(`${GFI}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent("files(" + fields + ")")}&pageSize=200&orderBy=modifiedTime desc&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json();
  return j.files || [];
}
const dget = async id => (await gfetch(`${GFI}/${id}?alt=media&supportsAllDrives=true`)).json();
async function dirOf(name, create) {
  const f = await dlist(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, "id,name");
  if (f.length) return f[0].id;
  if (!create) return null;
  const r = await gfetch(GFI + "?fields=id", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder" }) });
  return (await r.json()).id;
}
async function dput(dir, name, text, mime = "text/markdown") {
  const bd = "obl" + Date.now().toString(36), meta = JSON.stringify({ name, parents: [dir], mimeType: mime });
  const body = `--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: ${mime}; charset=UTF-8\r\n\r\n${text}\r\n--${bd}--`;
  return (await (await gfetch(GUP + "?uploadType=multipart&fields=id", { method: "POST", headers: { "content-type": "multipart/related; boundary=" + bd }, body })).json()).id;
}

/* ---------- 準備の画面 ---------- */
let packs = [], pack = null, pages = [], script = []; // script: 台本の段落 [{i, t}] // pages: [{b:書名, p:ページ, t:本文}]
function keysUI() {
  const g = ls.get(GEM_KEY);
  $("#gemSaved").hidden = !g; $("#gemEmpty").hidden = !!g; $("#gemTail").textContent = g ? "保存済み(…" + g.slice(-4) + ")" : "";
  $("#sGem").className = "st " + (g ? "ok" : "ng");
  const a = ls.get(AI_KEY);
  $("#aiSaved").hidden = !a; $("#aiEmpty").hidden = !!a; $("#aiTail").textContent = a ? "保存済み(…" + a.slice(-4) + ")" : "";
  $("#sAi").className = "st " + (a ? "ok" : "ng");
  readyUI();
}
function readyUI() {
  const why = !me ? "Googleにログインして" : !ls.get(GEM_KEY) ? "文字起こしのキーを入れて" : !ls.get(AI_KEY) ? "照らし合わせのキー(Anthropic)を入れて" : !pack ? "収録する回を選んで" : "";
  $("#bStart").disabled = !!why; $("#startWhy").textContent = why;
}
// 新しい種類のキー(auth key)は AIza で始まらないので、形は問わない
$("#gemSave").onclick = () => { const v = $("#gemIn").value.trim(); if (v.length < 20 || /\s/.test(v)) { toast("キーが短いか、途中に空白が入っている。コピーし直して"); return; } ls.set(GEM_KEY, v); $("#gemIn").value = ""; keysUI(); toast("キーを保存した(このパソコンの中だけ)"); };
$("#aiSave").onclick = () => { const v = $("#aiIn").value.trim(); if (!/^sk-ant-/.test(v) || /\s/.test(v)) { toast("Anthropicのキーは sk-ant- で始まる。コピーし直して"); return; } ls.set(AI_KEY, v); $("#aiIn").value = ""; keysUI(); toast("キーを保存した(このパソコンの中だけ)"); };
$("#aiDel").onclick = () => { if (confirm("Anthropicのキーを、このパソコンから消す？(オベロスの字幕の直しでも使っているキー)")) { ls.set(AI_KEY, ""); keysUI(); } };
$("#gemDel").onclick = () => { if (confirm("文字起こしのキーを、このパソコンから消す？")) { ls.set(GEM_KEY, ""); keysUI(); } };
$("#bAuth").onclick = async () => { try { await connect(); } catch (e) { toast("ログインできなかった: " + (e.message || e)); } };
$("#bReload").onclick = () => loadPacks();
onAuthStateChanged(auth, u => {
  me = u && /@coten\.co\.jp$/.test(u.email || "") ? u : null;
  $("#sAuth").className = "st " + (me ? "ok" : "ng"); $("#sAuth").textContent = me ? "ログイン中: " + me.email : "Googleにログイン";
  $("#bAuth").hidden = !!me; readyUI();
  if (me) { loadPacks().catch(e => toast("カンペを読めなかった: " + (e.message || e))); listLive(); }
});
async function loadPacks() {
  const dir = await dirOf(LIVE_DIR, false);
  if (!dir) { $("#packInfo").textContent = "ドライブにフォルダ「" + LIVE_DIR + "」がまだない。ウルナンムがカンペを置くとここに出る。"; return; }
  const fs = await dlist(`'${dir}' in parents and trashed=false and name contains '.json'`);
  packs = fs.filter(f => /^収録カンペ__/.test(f.name));
  const sel = $("#packSel"); sel.innerHTML = `<option value="">(選ぶ)</option>` + packs.map(f => `<option value="${f.id}">${esc(f.name.replace(/^収録カンペ__|\.json$/g, ""))}</option>`).join("");
  sel._corpus = fs.filter(f => /^文献__/.test(f.name));
  sel._parts = fs.filter(f => /^文献分割__/.test(f.name)); // 7MBを超える文献は分割して置く。文献__*.json の parts に名前が並ぶ
  if (packs.length === 1) { sel.value = packs[0].id; sel.onchange(); }
}
$("#packSel").onchange = async () => {
  const id = $("#packSel").value; pack = null; pages = []; $("#packInfo").textContent = ""; $("#sCorpus").className = "st ng"; $("#sCorpus").textContent = "参考文献"; readyUI();
  if (!id) return;
  try {
    const j = await dget(id);
    if (j.type !== "onsei-livepack") throw new Error("カンペの形式が違う");
    pack = j;
    $("#packInfo").innerHTML = `${esc(j.series || "")} ${esc(j.no || "")} ${esc(j.title || "")}<br>カンペ ${Math.round((j.kanpe || "").length / 100) / 10}千字 ・ 固有名詞 ${(j.vocab || []).length}語`;
    readyUI();
    script = []; $("#sScript").className = "st ng"; $("#sScript").textContent = "台本";
    if (j.scriptId) loadScript(j.scriptId).catch(e => { $("#sScript").textContent = "台本を読めなかった: " + (e.message || e); });
    else $("#sScript").textContent = "台本なし(カンペと参考文献だけで照らし合わせる)";
    const cf = ($("#packSel")._corpus || []).find(f => f.name === j.corpusFile) || ($("#packSel")._corpus || [])[0];
    if (cf) {
      $("#sCorpus").textContent = "参考文献を読み込み中…";
      const c = await dget(cf.id);
      if (Array.isArray(c.parts) && c.parts.length) {
        c.books = [...(c.books || [])];
        for (let k = 0; k < c.parts.length; k++) {
          const pf = ($("#packSel")._parts || []).find(f => f.name === c.parts[k]);
          if (!pf) throw new Error("参考文献の分割ファイルが見つからない: " + c.parts[k]);
          $("#sCorpus").textContent = `参考文献を読み込み中… (${k + 1}/${c.parts.length})`;
          c.books.push(...((await dget(pf.id)).books || []));
        }
      }
      const pl = c.pageLabel === "PDF" ? "PDF p." : "p."; pages = []; for (const b of c.books || []) (b.pages || []).forEach((t, i) => { if (t && t.length > 40) pages.push({ b: b.title, p: (b.first || 1) + i, pl, t: t.normalize("NFKC") }); });
      $("#sCorpus").className = "st ok"; $("#sCorpus").textContent = `参考文献 ${(c.books || []).length}冊・${pages.length}ページ`;
    } else { $("#sCorpus").textContent = "参考文献なし(カンペだけで照らし合わせる)"; }
  } catch (e) { toast("読み込めなかった: " + (e.message || e)); }
};


/* ---------- 台本(ドライブのGoogleドキュメントを、始めるたびに最新で読む) ---------- */
async function loadScript(id) {
  $("#sScript").textContent = "台本を読み込み中…";
  const meta = await (await gfetch(`${GFI}/${id}?fields=name,modifiedTime&supportsAllDrives=true`)).json();
  const txt = (await (await gfetch(`${GFI}/${id}/export?mimeType=text/plain&supportsAllDrives=true`)).text()).normalize("NFKC");
  const paras = txt.split(/\n+/).map(x => x.trim()).filter(Boolean);
  script = []; let buf = "";
  for (const p of paras) { if ((buf + p).length > 700 && buf) { script.push({ i: script.length + 1, t: buf }); buf = ""; } buf += (buf ? "\n" : "") + p; }
  if (buf) script.push({ i: script.length + 1, t: buf });
  const add = new Set(); (txt.match(/[ァ-ヶー]{3,}(?:・[ァ-ヶー]{2,})*/g) || []).forEach(w => add.add(w));
  pack.vocab = [...new Set([...(pack.vocab || []), ...add])].slice(0, 400);
  $("#sScript").className = "st ok"; $("#sScript").textContent = `台本「${meta.name}」${Math.round(txt.length / 1000)}千字(${new Date(meta.modifiedTime).toLocaleString("ja-JP")} 時点)`;
}
function searchScript(text, k = 3) {
  if (!script.length) return [];
  const ts = terms(text); if (!ts.length) return [];
  return script.map(c => { let s = 0, hit = 0; for (const w of ts) if (c.t.includes(w)) { s += w.length >= 4 ? 1.5 : 1; hit++; } return { c, s, hit }; })
    .filter(x => x.hit >= 2).sort((a, b) => b.s - a.s).slice(0, k).map(x => x.c);
}

/* ---------- マイク ---------- */
async function listMics() {
  try {
    const ds = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audioinput");
    const sel = $("#micSel"), cur = sel.value;
    sel.innerHTML = `<option value="">(既定のマイク)</option>` + ds.map(d => `<option value="${d.deviceId}">${esc(d.label || "マイク")}</option>`).join("");
    sel.value = cur || ls.get("onsei-live-mic") || "";
  } catch (e) {}
}
$("#micSel").onchange = () => ls.set("onsei-live-mic", $("#micSel").value);
const WORKLET = `class P extends AudioWorkletProcessor{constructor(){super();this.b=new Int16Array(1600);this.n=0}
process(i){const c=i[0]&&i[0][0];if(!c)return true;let pk=0;for(let k=0;k<c.length;k++){let v=Math.max(-1,Math.min(1,c[k]));if(Math.abs(v)>pk)pk=Math.abs(v);this.b[this.n++]=v<0?v*0x8000:v*0x7fff;if(this.n===1600){this.port.postMessage({pcm:this.b.buffer.slice(0),pk});this.n=0}}return true}}
registerProcessor("pcm16",P)`;
let actx = null, stream = null, node = null, onPcm = null;
async function openMic(meterEl) {
  await closeMic();
  const dev = $("#micSel").value;
  stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: dev ? { exact: dev } : undefined, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  listMics();
  actx = new AudioContext({ sampleRate: 16000 });
  await actx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
  const src = actx.createMediaStreamSource(stream);
  node = new AudioWorkletNode(actx, "pcm16");
  node.port.onmessage = e => { const m = meterEl && $(meterEl); if (m) m.style.width = Math.min(100, e.data.pk * 140) + "%"; onPcm && onPcm(e.data.pcm); };
  src.connect(node);
  const sink = actx.createGain(); sink.gain.value = 0; node.connect(sink).connect(actx.destination); // 出力につながないと動かないブラウザがあるので、音量0でつなぐ
  if (actx.state !== "running") await actx.resume();
}
async function closeMic() { try { node && node.disconnect(); } catch (e) {} try { stream && stream.getTracks().forEach(t => t.stop()); } catch (e) {} try { actx && await actx.close(); } catch (e) {} node = stream = actx = null; }
$("#bMicTest").onclick = async () => {
  if (actx) { await closeMic(); $("#bMicTest").textContent = "音を確かめる"; $("#meter0").style.width = "0"; return; }
  try { await openMic("#meter0"); $("#bMicTest").textContent = "確かめ終わり"; } catch (e) { toast("マイクを開けなかった: " + (e.message || e)); }
};
listMics();

/* ---------- Gemini Live(文字起こし) ---------- */
let t0 = 0, paused = false, pausedAt = 0, pausedSum = 0;
const now = () => (paused ? pausedAt : performance.now() / 1000) - t0 - pausedSum;
let lines = [], interim = "", ws = null, wsNext = null;
function b64(buf) { let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
function openWs() {
  return new Promise((res, rej) => {
    const w = new WebSocket(`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(ls.get(GEM_KEY))}`);
    w.opened = performance.now() / 1000; w.ready = false; w.queue = [];
    const vocab = [...new Set([...(pack?.vocab || []), "COTEN", "コテンラジオ", "深井", "樋口", "ヤンヤン"])].slice(0, 300);
    w.onopen = () => w.send(JSON.stringify({ setup: { model: GEM_MODEL, generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: { languageCodes: ["ja-JP"], customVocabulary: vocab } } }));
    w.onmessage = async ev => {
      let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : await ev.data.text()); } catch (e) { return; }
      if (m.setupComplete !== undefined && !w.ready) { w.ready = true; w.queue.forEach(x => w.send(x)); w.queue = []; res(w); return; }
      const sc = m.serverContent || {};
      if (sc.interimInputTranscription?.text) { interim = sc.interimInputTranscription.text; drawInterim(); }
      if (sc.inputTranscription?.text) { addLine(sc.inputTranscription.text); interim = ""; drawInterim(); }
      if (m.error) log("Gemini: " + JSON.stringify(m.error).slice(0, 200));
    };
    w.onerror = () => { log("Geminiの接続でエラー"); if (!w.ready) rej(new Error("Geminiにつながらなかった(キーを確かめて)")); };
    w.onclose = ev => { log(`Geminiの接続が閉じた(${ev.code}${ev.reason ? " " + ev.reason : ""})`); if (!w.ready) rej(new Error(ev.reason || "Geminiにつながらなかった(" + ev.code + ")")); if (w === ws && running && !paused) { ws = null; reconnect(); } };
    setTimeout(() => { if (!w.ready) { try { w.close(); } catch (e) {} rej(new Error("Geminiの応答がない")); } }, 15000);
  });
}
function sendPcm(buf) {
  if (paused) return;
  const msg = JSON.stringify({ realtimeInput: { audio: { data: b64(buf), mimeType: "audio/pcm;rate=16000" } } });
  for (const w of [ws, wsNext]) { if (!w) continue; if (w.ready && w.readyState === 1) w.send(msg); else if (w.readyState <= 1) { w.queue.push(msg); if (w.queue.length > 100) w.queue.shift(); } }
}
let reconnecting = false;
async function reconnect() {
  if (reconnecting || !running) return; reconnecting = true;
  for (let i = 0; i < 5 && running; i++) { try { ws = await openWs(); log("Geminiにつなぎ直した"); break; } catch (e) { log(e.message); await new Promise(r => setTimeout(r, 2000 * (i + 1))); } }
  reconnecting = false; if (!ws && running) { toast("文字起こしが止まっている。ネットとキーを確かめて"); $("#stopbar").textContent = "⚠ 文字起こし(Gemini)が止まっている。ネット・キー・Googleの料金設定を確かめて"; $("#stopbar").hidden = false; }
}
async function rotate() { // 10分の上限の前に、新しい接続を先に開けてから古い方を閉じる(重なっている数秒は両方に送る)
  if (!ws || wsNext || paused) return;
  try {
    wsNext = await openWs(); const old = ws; ws = wsNext; wsNext = null;
    setTimeout(() => { try { old.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {} setTimeout(() => { try { old.onclose = null; old.close(); } catch (e) {} }, 4000); }, 1500);
    log("つなぎ替えた(10分の上限の前)");
  } catch (e) { wsNext = null; log("つなぎ替え失敗: " + e.message); }
}

/* ---------- 文字起こしの表示 ---------- */
function addLine(text) {
  text = String(text).trim(); if (!text) return;
  const last = lines[lines.length - 1];
  if (last && last.x === text && now() - last.t < 8) return; // つなぎ替えの重なりで同じ文が2回来たとき
  lines.push({ t: Math.max(0, now() - Math.min(6, 1 + text.length / 8)), x: text }); // 確定は話し終わりに来るので、話し始めの時刻を長さからおおよそ戻す
  drawTx(); backupSoon(); shareSoon();
}
function drawTx() {
  const el = $("#tx");
  el.innerHTML = lines.slice(-400).map(l => `<p><span class="tm">${fmt(l.t)}</span>${esc(l.x)}</p>`).join("") + `<p class="interim" id="interim"></p>`;
  drawInterim();
}
function drawInterim() { const e = $("#interim"); if (e) e.textContent = interim; if ($("#follow").checked) { const s = $("#tx"); s.scrollTop = s.scrollHeight; } }

/* ---------- 参考文献から関係するページを探す ---------- */
const KNUM = d => String(d).replace(/\d/g, c => "〇一二三四五六七八九"[c]);
function terms(text) {
  const t = new Set(); text = text.normalize("NFKC");
  (text.match(/[ァ-ヶー・]{3,}/g) || []).forEach(w => { w = w.replace(/^・|・$/g, ""); t.add(w); w.split("・").forEach(x => { if (x.length >= 3) t.add(x); }); });
  (text.match(/\d+世/g) || []).forEach(w => { t.add(w); t.add(KNUM(w)); });
  (text.match(/[一-龥々]{2,6}/g) || []).forEach(w => { if (!/^(自分|感じ|意味|本当|結局|全然|最初|最後|今回|時代|人間|世界|場合|部分|理由|関係|話題|問題)$/.test(w)) t.add(w); });
  (text.match(/\d{3,4}年|\d+(?:歳|人|万|億|回|年間|世紀)/g) || []).forEach(w => { t.add(w); t.add(KNUM(w)); });
  (pack?.vocab || []).forEach(v => { if (v && text.includes(v)) t.add(v); });
  return [...t].filter(w => w.length >= 2).slice(0, 40);
}
function searchPages(text, k = 5) {
  if (!pages.length) return [];
  const ts = terms(text); if (!ts.length) return [];
  const df = new Map(ts.map(w => [w, pages.reduce((n, p) => n + (p.t.includes(w) ? 1 : 0), 0)]));
  const scored = [];
  for (const p of pages) {
    let s = 0, hit = 0;
    for (const w of ts) { const d = df.get(w); if (!d || (pages.length >= 30 && d > pages.length * 0.3)) continue; if (p.t.includes(w)) { s += Math.log(pages.length / d) * (w.length >= 4 ? 1.5 : 1); hit++; } }
    if (hit >= 2) scored.push({ p, s });
  }
  return scored.sort((a, b) => b.s - a.s).slice(0, k).map(x => x.p);
}

/* ---------- 照らし合わせ(Claude) ---------- */
const SYS = `あなたはCOTEN RADIOの収録に同席するファクトチェック係。収録中の文字起こしを、台本の該当箇所・カンペ・参考文献の抜き出しに照らし、話者がその場で言い直すか、後でカットするかを決める材料を出す。

<背景>
事実の誤りの多くは台本ではなく収録中の言い回しから生まれる。発言に「多分/確か/ぐらい/だっけ」を含む誤りが過去に約110件あった。収録中に拾えれば、その場で言い直せる。
</背景>

<拾うもの>
1. 数字(年・年齢・人数・量)、人物と続柄、出来事の順序、用語の説明が、カンペか参考文献と食い違うもの
2. 推測表現(多分・確か・ぐらい・だっけ・かな)を伴う事実の主張で、カンペか参考文献で確かめられるもの
3. 言い過ぎ(一因を全因にする、例外のある話を「唯一」「必ず」と言い切る)で、カンペか参考文献に反対の記述があるもの
4. 人名・地名・用語の言い間違い(別の人物の名前を言った、など)
5. 表現リスク(差別語、実名・企業名と否定的な語、居住地の細かい言及、本筋外の政治主張)。これは照合元がなくても出す
</拾うもの>

<判断の決まり>
- 照合元は、渡した台本の該当箇所・カンペ・参考文献の抜き出しだけ。台本と発言が食い違い、台本の方が参考文献と合っているなら、src は「台本 段落N」と書く。台本自体が参考文献と食い違っていたら、それも ref に書く(台本の誤りも収録前に直したいので)。あなたの記憶だけを根拠に「誤り」としない。照合元にない主張で気になるものは level を「任意」、ref を「要確認(カンペ・文献になし)」にする
- 文字起こしには聞き間違いがある。音の似た語の取り違えと思われるものは、話者の誤りとして出さない
- 話者がすぐ後で自分で言い直しているものは出さない
- 既に出した要確認(後で渡す)と同じものは出さない
- level: 必須=聴き手が誤った事実を覚えて帰る(数字・年・人物・順序の誤り、差別語、プライバシー) / 推奨=言い方が雑・言い過ぎ・推測の言い切り / 任意=細部、照合元なし
</判断の決まり>

<出力>
1件につき1行のJSON。項目: {"at":"mm:ss(文字起こしの時刻)","level":"必須|推奨|任意","spk":"話者(推定。わからなければ空)","said":"発言の要約(30字以内)","ref":"カンペ/文献ではどうなっているか(40字以内)","src":"台本 段落N / カンペ / 書名 PDF p.ページ","act":"その場で言い直し|後でカット|要確認"}
出すものがなければ NONE とだけ書く。ほかの文は書かない。
</出力>

<例>
<example>
文字起こし: [13:28] 孟子とかから来てる言葉なんだけど
カンペ: 徳政・徳治主義の項に「孔子(儒教)」
出力: {"at":"13:28","level":"推奨","spk":"深井","said":"徳政は孟子から","ref":"徳治主義は孔子・儒教","src":"カンペ","act":"その場で言い直し"}
</example>
<example>
文字起こし: [08:03] 六十代ぐらいか
カンペ: アレックス・カープ 1967年生まれ
出力: {"at":"08:03","level":"必須","spk":"深井","said":"カープは60代ぐらい","ref":"1967年生まれ、収録時50代","src":"カンペ","act":"後でカット"}
</example>
<example>
文字起こし: [32:03] 福岡市の中央区で
出力: {"at":"32:03","level":"推奨","spk":"ヤンヤン","said":"福岡市中央区","ref":"居住地の粒度が細かい(プライバシー)","src":"表現","act":"後でカット"}
</example>
<example>
文字起こし: [21:40] チェーザレ・ボルジアってたしかアレクサンデル6世の甥っ子で
文献: 『ボルジア家』p.112「教皇アレクサンデル6世の息子チェーザレ」
出力: {"at":"21:40","level":"必須","spk":"深井","said":"チェーザレは教皇の甥","ref":"アレクサンデル6世の息子","src":"ボルジア家 p.112","act":"その場で言い直し"}
</example>
</例>

出す前に、各行について確かめる: 時刻が文字起こしの時刻と合っているか / ref と src が渡した照合元に本当に書いてあるか / 同じ発言を2回出していないか。`;
let alerts = [], checkedTo = 0, checking = false, aiFail = 0;
async function checkNow(final) {
  if (checking) return; const fresh = lines.filter(l => l.t >= checkedTo - 0.01 && !l.c);
  const text = fresh.map(l => l.x).join("");
  if (!fresh.length || (!final && text.length < 8)) return;
  checking = true; $("#liveStat").textContent = "照らし合わせ中…";
  try {
    const key = ls.get(AI_KEY); if (!key) throw new Error("Anthropicのキーがない");
    const before = lines.filter(l => !fresh.includes(l)).slice(-2).map(l => `[${fmt(l.t)}] ${l.x}`).join("\n");
    const cur = fresh.map(l => `[${fmt(l.t)}] ${l.x}`).join("\n");
    const hits = searchPages(text); // 文献は最新の発言だけで探す
    const shits = searchScript(text);
    const ctx = `<カンペ>\n${pack?.kanpe || "(なし)"}\n</カンペ>\n\n<話者>\n${(pack?.speakers || ["深井", "ヤンヤン", "樋口"]).join("、")}\n</話者>`;
    const user = `<台本の該当箇所>\n${shits.map(c => `[台本 段落${c.i}]\n${c.t}`).join("\n---\n") || "(該当なし)"}\n</台本の該当箇所>\n\n<参考文献の抜き出し>\n${hits.map(p => `『${p.b}』${p.pl || "p."}${p.p}\n${p.t.slice(0, 1400)}`).join("\n---\n") || "(該当なし)"}\n</参考文献の抜き出し>\n\n<既に出した要確認>\n${alerts.slice(-30).map(a => `${a.at} ${a.said}`).join("\n") || "(なし)"}\n</既に出した要確認>\n\n<直前の流れ(照らし合わせ済み)>\n${before || "(なし)"}\n</直前の流れ>\n\n<新しい文字起こし(これを照らし合わせる)>\n${cur}\n</新しい文字起こし>`;
    const body = { model: AI_MODEL, max_tokens: 1500, system: SYS, messages: [{ role: "user", content: [{ type: "text", text: ctx, cache_control: { type: "ephemeral" } }, { type: "text", text: user }] }] };
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error?.message || ("Anthropic " + r.status));
    const out = (j.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
    let n = 0;
    for (const l of out.split("\n")) {
      const m = l.trim().match(/^\{.*\}$/); if (!m) continue;
      let o; try { o = JSON.parse(m[0]); } catch (e) { continue; }
      if (!o.said || alerts.some(a => a.said === o.said)) continue;
      alerts.push({ id: Date.now().toString(36) + n, at: o.at || fmt(fresh[0].t), level: ["必須", "推奨", "任意"].includes(o.level) ? o.level : "任意", spk: o.spk || "", said: o.said, ref: o.ref || "", src: o.src || "", act: o.act || "", st: "" }); n++;
    }
    fresh.forEach(l => l.c = 1); checkedTo = fresh[fresh.length - 1].t + 0.01;
    log(`照らし合わせた: 新しい文 ${fresh.length} 行・台本 ${shits.length} 段落・文献 ${hits.length} ページ → 要確認 ${n} 件`);
    drawAlerts(); backupSoon();
    aiFail = 0; $("#stopbar").hidden = true;
  } catch (e) {
    const m = String(e.message || e); log("照らし合わせ失敗: " + m); aiFail++;
    const why = /credit balance|billing|残高/i.test(m) ? "Anthropicの残高が切れた。管理画面でチャージするまで、右の要確認は出ない(文字起こしは続いている)"
      : /api.key|authentication|401|invalid x-api-key/i.test(m) ? "Anthropicのキーが通らない。キーを確かめて"
      : /rate|429|overloaded|529/i.test(m) ? "Anthropicが混んでいて断られた。少し待つと戻ることが多い" : "照らし合わせが止まっている: " + m.slice(0, 80);
    if (aiFail >= (/credit|billing|api.key|authentication|401/i.test(m) ? 1 : 3)) { $("#stopbar").textContent = "⚠ " + why; $("#stopbar").hidden = false; }
  }
  checking = false; $("#liveStat").textContent = "";
}
function drawAlerts() {
  const minor = $("#showMinor").checked, el = $("#alerts");
  const vis = alerts.filter(a => minor || a.level !== "任意");
  $("#alCount").textContent = `必須 ${alerts.filter(a => a.level === "必須").length} / 推奨 ${alerts.filter(a => a.level === "推奨").length} / 任意 ${alerts.filter(a => a.level === "任意").length}`;
  if (!vis.length) { el.innerHTML = `<p class="hint">まだない。新しく文字になった分を、数秒ごとに照らし合わせる。</p>`; return; }
  el.innerHTML = vis.slice().reverse().map(a => `<div class="al ${a.level === "必須" ? "l1" : a.level === "推奨" ? "l2" : "l3"} ${a.st ? "done" : ""}" data-id="${a.id}">
    <div class="hd"><span class="lv1">${esc(a.level)}</span><span>経過 ${esc(a.at)}頃</span>${a.spk ? `<span>${esc(a.spk)}</span>` : ""}<span class="meta">${esc(a.act)}</span>${a.st ? `<span class="tag">${esc(a.st)}</span>` : ""}</div>
    <div class="said">「${esc(a.said)}」</div>
    <div class="ref">→ ${esc(a.ref)}</div>
    <div class="src">${esc(a.src)}</div>
    <div class="acts"><button type="button" class="sm" data-st="言い直し済み">言い直し済み</button><button type="button" class="sm" data-st="後でカット">後でカット</button><button type="button" class="sm ghost" data-st="問題なし">問題なし</button></div></div>`).join("");
}
$("#alerts").onclick = e => { const b = e.target.closest("button[data-st]"); if (!b) return; const a = alerts.find(x => x.id === b.closest(".al").dataset.id); if (a) setSt(a, b.dataset.st); };
$("#showMinor").onchange = drawAlerts;


/* ---------- ほかのメンバーと共有(オベロスのデータベース config/live_<番号> に数秒ごとに書く) ----------
   要確認は、話している本人ではなく同席者が見るもの。ほかのメンバーは自分の端末でこの画面を開き「いま収録中のチェックを見る」から入る。
   「言い直し済み/後でカット/問題なし」は誰が押しても全員にそろう(st の中に、要確認の番号ごとに入れる) */
let sid = null, viewer = false, shareT = 0, shareDirty = false, stMap = {}, unsub = null;
const liveRef = id => doc(db, "config", "live_" + id);
async function shareStart() {
  sid = Date.now().toString(36); stMap = {};
  try {
    await setDoc(liveRef(sid), { kind: "onsei-live", running: true, host: me?.email || "", series: pack?.series || "", no: pack?.no || "", title: pack?.title || "", startedAt: Date.now(), updatedAt: Date.now(), elapsed: 0, lines: [], alerts: [], st: {} });
    unsub = onSnapshot(liveRef(sid), d => { const v = d.data(); if (v && v.st) { stMap = v.st; alerts.forEach(a => { if (stMap[a.id] !== undefined) a.st = stMap[a.id]; }); drawAlerts(); } });
    log("ほかのメンバーにも見えるようにした"); $("#shareStat").textContent = "ほかのメンバーにも表示中";
  } catch (e) { sid = null; log("共有できなかった: " + (e.message || e)); $("#shareStat").textContent = "共有できていない(この画面だけ)"; }
}
function shareSoon() { if (!sid || viewer) return; shareDirty = true; if (shareT) return; shareT = setTimeout(shareFlush, 2500); }
async function shareFlush(final) {
  shareT = 0; if (!sid || (!shareDirty && !final)) return; shareDirty = false;
  try { await updateDoc(liveRef(sid), { updatedAt: Date.now(), elapsed: Math.round(now()), running: !final, lines: lines.slice(-1500).map(l => ({ t: Math.round(l.t), x: l.x })), alerts: alerts.map(({ st, ...a }) => a) }); }
  catch (e) { log("共有の書き込みに失敗: " + (e.message || e)); }
}
function setSt(a, v) { a.st = a.st === v ? "" : v; drawAlerts(); backupSoon(); if (sid) updateDoc(liveRef(sid), { ["st." + a.id]: a.st }).catch(e => log("状態をそろえられなかった: " + (e.message || e))); }
async function listLive() {
  const box = $("#watchBox"); if (!box || !me) return;
  try {
    const ds = await getDocs(collection(db, "config")); const rows = [];
    ds.forEach(d => { const v = d.data(); if (d.id.startsWith("live_") && v.kind === "onsei-live" && Date.now() - (v.updatedAt || 0) < 12 * 3600e3) rows.push({ id: d.id.slice(5), ...v }); });
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    box.innerHTML = rows.length ? rows.map(r => `<div class="row"><span>${r.running && Date.now() - r.updatedAt < 60e3 ? '<span class="rec"></span>収録中' : "終了"}</span><b>${esc(r.series)} ${esc(r.no)}</b><span class="meta">${esc(r.host)} ・ ${fmt(r.elapsed)} ・ 要確認${(r.alerts || []).length}件</span><button type="button" class="sm pri" data-watch="${r.id}">見る</button></div>`).join("") : `<p class="hint">いま収録中のチェックはない(この12時間)。</p>`;
  } catch (e) { box.innerHTML = `<p class="hint">一覧を読めなかった: ${esc(e.message || e)}</p>`; }
}
function watch(id) {
  viewer = true; sid = id; $("#setup").hidden = true; $("#live").hidden = false;
  ["#bCheckNow", "#bPause", "#bStop"].forEach(x => $(x).hidden = true); $("#bLeave").hidden = false;
  $("#shareStat").textContent = "見ているだけ(マイク・キーは使わない)";
  unsub = onSnapshot(liveRef(id), d => {
    const v = d.data(); if (!v) return;
    lines = (v.lines || []).map(l => ({ t: l.t, x: l.x, c: 1 })); stMap = v.st || {};
    alerts = (v.alerts || []).map(a => ({ ...a, st: stMap[a.id] || "" }));
    $("#liveTitle").textContent = `${v.series} ${v.no} ${v.title}`; $("#elapsed").textContent = fmt(v.elapsed) + (v.running ? "" : "(終了)");
    $(".rec").style.visibility = v.running && Date.now() - v.updatedAt < 60e3 ? "visible" : "hidden";
    drawTx(); drawAlerts();
  }, e => toast("見られなかった: " + (e.message || e)));
}
$("#bWatchReload").onclick = () => listLive();
$("#watchBox")?.addEventListener("click", e => { const b = e.target.closest("[data-watch]"); if (b) watch(b.dataset.watch); });

/* ---------- 始める・止める ---------- */
let running = false, timer = null, lastCheck = 0;
$("#bStart").onclick = async () => {
  $("#bStart").disabled = true; $("#startWhy").textContent = "つないでいる…";
  try {
    lines = []; alerts = []; checkedTo = 0; interim = ""; paused = false; pausedSum = 0;
    await closeMic(); $("#bMicTest").textContent = "音を確かめる";
    running = true;
    ws = await openWs();
    onPcm = sendPcm; await openMic("#meter");
    t0 = performance.now() / 1000; lastCheck = 0;
    $("#setup").hidden = true; $("#live").hidden = false; $("#liveTitle").textContent = `${pack.series || ""} ${pack.no || ""} ${pack.title || ""}`;
    drawTx(); drawAlerts(); log("始めた"); shareStart();
    timer = setInterval(tick, 1000);
    try { await navigator.wakeLock?.request("screen"); } catch (e) {}
  } catch (e) { running = false; await closeMic(); try { ws && ws.close(); } catch (x) {} ws = null; toast(e.message || String(e)); readyUI(); }
};
function tick() {
  if (!running) return;
  $("#elapsed").textContent = fmt(now());
  if (paused) return;
  if (ws && performance.now() / 1000 - ws.opened > SESSION_MAX) rotate();
  if (now() - lastCheck >= CHECK_EVERY) { lastCheck = now(); checkNow(false); }
  if (Math.round(now()) % 15 === 0) shareSoon();
}
$("#bCheckNow").onclick = () => { lastCheck = now(); checkNow(true); };
$("#bPause").onclick = () => {
  if (!paused) { paused = true; pausedAt = performance.now() / 1000; $("#bPause").textContent = "再開"; try { ws && ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {} log("一時停止"); }
  else { pausedSum += performance.now() / 1000 - pausedAt; paused = false; $("#bPause").textContent = "一時停止"; if (!ws || ws.readyState !== 1) reconnect(); log("再開"); }
};
$("#bStop").onclick = async () => {
  if (!confirm("収録チェックを終える？ 最後の分を照らし合わせてから、まとめを出す。")) return;
  $("#bStop").disabled = true;
  try { ws && ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
  await new Promise(r => setTimeout(r, 2500)); // 最後の確定文を待つ
  running = false; clearInterval(timer); await closeMic(); try { ws && (ws.onclose = null, ws.close()); } catch (e) {} ws = null;
  await checkNow(true);
  await shareFlush(true); try { unsub && unsub(); } catch (e) {}
  showDone(); backup();
};

/* ---------- まとめと保存 ---------- */
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; };
function alertsMd() {
  const h = `# 収録チェック ${pack?.series || ""} ${pack?.no || ""} ${pack?.title || ""}\n\n記録: ${new Date().toLocaleString("ja-JP")} / 長さ ${fmt(now())} / 文字起こし Gemini(${GEM_MODEL.replace("models/", "")}) / 照らし合わせ ${AI_MODEL}\n\n`;
  const rows = alerts.map(a => `| ${a.at} | ${a.spk || "(推定なし)"} | ${a.said.replace(/\|/g, "／")} | ${a.level} | ${(a.ref + " (" + a.src + ")").replace(/\|/g, "／")} | ${a.act} | ${a.st || "未確認"} |`);
  return h + "| 経過 | 話者(推定) | 発言 | 優先度 | カンペ・文献との照合 | 提案 | 対応 |\n|---|---|---|---|---|---|---|\n" + rows.join("\n") + "\n";
}
const txText = () => lines.map(l => `[${fmt(l.t)}] ${l.x}`).join("\n") + "\n";
function showDone() {
  $("#live").hidden = true; $("#done").hidden = false;
  const c = lv => alerts.filter(a => a.level === lv).length;
  $("#sum").innerHTML = `<p>長さ ${fmt(now())} ・ 文字起こし ${lines.length} 行 ・ 要確認: 必須 ${c("必須")} / 推奨 ${c("推奨")} / 任意 ${c("任意")}</p>
    <p>言い直し済み ${alerts.filter(a => a.st === "言い直し済み").length} ・ 後でカット ${alerts.filter(a => a.st === "後でカット").length} ・ 問題なし ${alerts.filter(a => a.st === "問題なし").length} ・ 未確認 ${alerts.filter(a => !a.st).length}</p>
    <p class="hint">「ドライブに保存」すると、収録後チェック(音源が届いたあとのAIチェック)が、この記録も照合元に使う。</p>`;
}
const dl = (name, text) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" })); a.download = name; a.click(); };
const base = () => `収録チェック__${(pack?.series || "回").replace(/[\\/:*?"<>|\s]/g, "")}${String(pack?.no || "").replace(/[^\d]/g, "")}__${stamp()}`;
$("#bDlMd").onclick = () => dl(base() + "_alerts.md", alertsMd());
$("#bDlTx").onclick = () => dl(base() + "_文字起こし.txt", txText());
$("#bSaveDrive").onclick = async () => {
  $("#saveMsg").textContent = "保存中…";
  try { const dir = await dirOf(EXPORT_DIR, true); const b = base(); await dput(dir, b + "_alerts.md", alertsMd()); await dput(dir, b + "_文字起こし.txt", txText(), "text/plain"); $("#saveMsg").textContent = "ドライブの「" + EXPORT_DIR + "」に保存した"; }
  catch (e) { $("#saveMsg").textContent = "保存できなかった: " + (e.message || e) + "(下のボタンでパソコンに保存できる)"; }
};
$("#bAgain").onclick = () => { if (confirm("この記録は、ドライブかパソコンに保存した？")) location.reload(); };

/* ---------- 途中で閉じてしまったとき用の控え(このパソコンだけ) ---------- */
let bkT = 0;
function backupSoon() { clearTimeout(bkT); bkT = setTimeout(backup, 3000); }
function backup() { try { localStorage.setItem(BACKUP, JSON.stringify({ at: Date.now(), pack: { series: pack?.series, no: pack?.no, title: pack?.title }, lines, alerts })); } catch (e) {} }
(function restore() {
  try {
    const b = JSON.parse(localStorage.getItem(BACKUP) || "null");
    if (!b || Date.now() - b.at > 2 * 864e5 || !b.lines?.length) return;
    const p = document.createElement("div"); p.className = "card";
    p.innerHTML = `<b>前回の記録が残っている</b> <span class="meta">${esc(b.pack?.series || "")} ${esc(b.pack?.no || "")} ・ ${new Date(b.at).toLocaleString("ja-JP")} ・ ${b.lines.length}行・要確認${b.alerts.length}件</span><div class="row"><button type="button" class="sm" id="bRest">まとめを開く</button><button type="button" class="sm ghost" id="bRestX">消す</button></div>`;
    $("#setup").prepend(p);
    $("#bRest").onclick = () => { pack = b.pack; lines = b.lines; alerts = b.alerts; t0 = performance.now() / 1000 - (lines[lines.length - 1]?.t || 0); showDone(); };
    $("#bRestX").onclick = () => { if (confirm("前回の記録を消す？")) { localStorage.removeItem(BACKUP); p.remove(); } };
  } catch (e) {}
})();
window.addEventListener("beforeunload", e => { if (running) { backup(); e.preventDefault(); e.returnValue = ""; } });
const net = () => { $("#net").textContent = navigator.onLine ? "" : "オフライン"; }; addEventListener("online", net); addEventListener("offline", net); net();
keysUI();
addEventListener("storage", keysUI); addEventListener("focus", keysUI);
