/* ledger-sync.js — 账本/清单同步到 GitHub（无后端，纯前端）
 *
 * 做法：
 *   1. 账本本来就存在 localStorage（键 travel-plan:runtime:v1:<tripId>）
 *   2. 本脚本把整份快照用页面口令加密（PBKDF2 + AES-GCM）
 *   3. 加密后存到仓库的 `ledger` 分支上的 ledger.json —— 独立分支，重新部署 main 不会覆盖它
 *   4. 打开页面时先拉远端合并（有变化就刷新一次）；每次记账后 1.2s 自动推回去
 *   5. 每台设备各自粘一次 GitHub token，只存本机 localStorage；公开仓库里只有密文
 *
 * 注意：runtime-storage.js 的 API 是 Object.freeze 的，不能改 createAdapter，
 *      所以这里用「包 Storage.prototype.setItem + 合并快照」的方式，不碰它的内部。
 */
(function () {
  "use strict";

  var API = "https://api.github.com";
  var TOKEN_KEY = "ms-ledger-gh-token";
  var PASS_KEY = "ms-trip-pass";
  var CFG_KEY = "ms-ledger-gh-cfg";
  var LAST_KEY = "ms-ledger-last-sync";
  var RELOAD_FLAG = "ms-ledger-synced-once";
  var BASE_KEY = "ms-ledger-base";
  var SNAP_PREFIX = "travel-plan:runtime:v1:";
  var DEFAULT_CFG = { owner: "sophiasolo", repo: "mangshi-tengchong-2026", path: "ledger.json", branch: "ledger", base: "main" };
  var COLLECTIONS = ["bills", "travelers", "todos", "tickets"];  // 本地快照可能含有的集合
  var SYNC = ["bills", "travelers"];                             // 只同步账本（待办/门票各自留本地）

  /* ---------- 配置 ---------- */
  function cfg() {
    var o = {};
    try { o = JSON.parse(localStorage.getItem(CFG_KEY) || "{}"); } catch (e) { o = {}; }
    return Object.assign({}, DEFAULT_CFG, o);
  }
  function token() { return localStorage.getItem(TOKEN_KEY) || ""; }
  function pass() { return localStorage.getItem(PASS_KEY) || sessionStorage.getItem("ms-ledger-pass") || ""; }
  function enabled() { return Boolean(token() && pass()); }

  /* ---------- 本地快照 ---------- */
  function snapKey() {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf(SNAP_PREFIX) === 0) return k;
    }
    return null;
  }
  function readLocal() {
    var k = snapKey();
    if (!k) return null;
    try { return { key: k, snap: JSON.parse(localStorage.getItem(k) || "null") }; } catch (e) { return { key: k, snap: null }; }
  }
  function writeLocal(key, snap) { localStorage.setItem(key, JSON.stringify(snap)); }

  /* ---------- 加密 ---------- */
  function b64(u8) { var s = "", i; for (i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); }
  function unb64(s) { var t = atob(s), u = new Uint8Array(t.length), i; for (i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u; }
  function keyFrom(p, salt, iter) {
    return crypto.subtle.importKey("raw", new TextEncoder().encode(p), "PBKDF2", false, ["deriveKey"])
      .then(function (base) {
        return crypto.subtle.deriveKey({ name: "PBKDF2", salt: salt, iterations: iter, hash: "SHA-256" },
          base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      });
  }
  function encryptJSON(obj, p) {
    var salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var iter = 210000;
    var plain = new TextEncoder().encode(JSON.stringify(obj));
    return keyFrom(p, salt, iter)
      .then(function (k) { return crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, k, plain); })
      .then(function (ct) {
        return { v: 1, alg: "AES-256-GCM", kdf: "PBKDF2-SHA256", iter: iter, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
      });
  }
  function decryptJSON(blob, p) {
    return keyFrom(p, unb64(blob.salt), blob.iter)
      .then(function (k) { return crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(blob.iv) }, k, unb64(blob.ct)); })
      .then(function (buf) { return JSON.parse(new TextDecoder().decode(buf)); });
  }

  /* ---------- GitHub ---------- */
  function gh(path, opts) {
    opts = opts || {};
    var headers = { Authorization: "Bearer " + token(), Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch(API + path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: "no-store" })
      .then(function (r) { return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = { raw: t }; } return { status: r.status, json: j }; }); });
  }
  function remoteRead() {
    var c = cfg();
    return gh("/repos/" + c.owner + "/" + c.repo + "/contents/" + encodeURIComponent(c.path) + "?ref=" + c.branch)
      .then(function (res) {
        if (res.status === 404) return { exists: false, snapshot: null };
        if (res.status !== 200) throw new Error("读取失败 HTTP " + res.status);
        var txt = decodeURIComponent(escape(atob((res.json.content || "").replace(/\s/g, ""))));
        return decryptJSON(JSON.parse(txt), pass()).then(function (s) { return { exists: true, sha: res.json.sha, snapshot: s }; });
      });
  }
  function ensureBranch() {
    var c = cfg();
    return gh("/repos/" + c.owner + "/" + c.repo + "/git/ref/heads/" + c.branch).then(function (r) {
      if (r.status === 200) return true;
      if (r.status !== 404) throw new Error("查分支 HTTP " + r.status);
      return gh("/repos/" + c.owner + "/" + c.repo + "/git/ref/heads/" + c.base).then(function (r2) {
        if (r2.status !== 200) throw new Error("找不到 " + c.base);
        return gh("/repos/" + c.owner + "/" + c.repo + "/git/refs", { method: "POST", body: { ref: "refs/heads/" + c.branch, sha: r2.json.object.sha } })
          .then(function (r3) { if (r3.status !== 201) throw new Error("建分支 HTTP " + r3.status); return true; });
      });
    });
  }
  function remoteWrite(snap, sha) {
    var c = cfg();
    return encryptJSON(snap, pass()).then(function (blob) {
      var body = {
        message: "ledger sync " + new Date().toISOString().slice(0, 16).replace("T", " "),
        content: btoa(unescape(encodeURIComponent(JSON.stringify(blob)))),
        branch: c.branch
      };
      if (sha) body.sha = sha;
      return gh("/repos/" + c.owner + "/" + c.repo + "/contents/" + encodeURIComponent(c.path), { method: "PUT", body: body });
    });
  }

  /* ---------- 合并 ---------- */
  function sk(x) { return String((x && (x.updatedAt || x.createdAt)) || ""); }
  function mergeList(a, b, collection) {
    var by = {}, out = [];
    (a || []).forEach(function (x) { if (x && x.id) by[x.id] = x; });
    (b || []).forEach(function (x) {
      if (!x || !x.id) return;
      var c = by[x.id];
      if (!c) { by[x.id] = x; return; }
      if (sk(x) > sk(c)) { by[x.id] = x; return; }
      if (sk(c) > sk(x)) { return; }                     // 本地更新，保留本地
      // 时间相同（或都没有时间戳）：清单类「勾上」优先，其余保本地
      if (collection === "todos" && x.completed && !c.completed) by[x.id] = x;
    });
    Object.keys(by).forEach(function (k) { out.push(by[k]); });
    out.sort(function (p, q) { return String(p.id).localeCompare(String(q.id)); });
    return out;
  }
  function mergeSnap(a, b) {
    var out = {};
    out.version = (b && b.version) || (a && a.version) || 1;
    SYNC.forEach(function (k) { out[k] = mergeList(a && a[k], b && b[k], k); });
    out.settings = (b && b.settings && Object.keys(b.settings).length) ? b.settings : ((a && a.settings) || null);
    out.updatedAt = new Date().toISOString();
    return out;
  }
  function sig(x) {
    if (!x) return "";
    return SYNC.map(function (k) { return (x[k] || []).map(function (i) { return i.id + "@" + sk(i); }).sort().join(","); }).join("|") +
      "|" + JSON.stringify(x.settings || null);
  }

  /* ---------- 本地改动的基线（用于给勾选/编辑打时间戳） ---------- */
  function stableJSON(v) {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(stableJSON).join(",") + "]";
    return "{" + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ":" + stableJSON(v[k]); }).join(",") + "}";
  }
  function itemSig(x) { return stableJSON(x); }
  function readBase() { try { return JSON.parse(localStorage.getItem(BASE_KEY) || "{}"); } catch (e) { return {}; } }
  function writeBase(snap) {
    var m = {};
    SYNC.forEach(function (c) { m[c] = {}; (snap[c] || []).forEach(function (x) { m[c][x.id] = itemSig(x); }); });
    localStorage.setItem(BASE_KEY, JSON.stringify(m));
  }
  // 跟上次同步的基线比，变过的条目打上当前时间，这样合并时本地改动不会被远端旧值覆盖
  function stampLocal(snap) {
    var base = readBase(), now = new Date().toISOString(), changed = false;
    SYNC.forEach(function (c) {
      if (!base[c]) return;              // 还没有基线：这次以远端为准，不打戳
      (snap[c] || []).forEach(function (x) {
        var b = base[c][x.id];
        if (!b || b !== itemSig(x)) {
          if (!x.updatedAt || String(x.updatedAt) < now) { x.updatedAt = now; changed = true; }
        }
      });
    });
    return changed;
  }

  /* ---------- 状态 / UI ---------- */
  var st = { busy: false, err: "", last: Number(localStorage.getItem(LAST_KEY) || 0), pushing: false };
  var panel = null;

  function setStatus(t, c) { var el = panel && panel.querySelector("[data-sync-status]"); if (el) { el.textContent = t; el.className = "ls-status" + (c ? " is-" + c : ""); } }
  function msg(t) { var el = panel && panel.querySelector("[data-sync-msg]"); if (el) el.textContent = t || ""; }
  function paint() {
    if (!panel) return;
    var hasT = !!token();
    panel.querySelector("[data-sync-passrow]").hidden = !!pass() || !hasT;
    if (!hasT) { setStatus("未连接 · 只存这台手机", "off"); }
    else if (!pass()) { setStatus("缺页面口令（与解锁口令相同）", "warn"); }
    else if (st.busy) { setStatus("同步中…", "busy"); }
    else if (st.err) { setStatus("同步失败：" + st.err, "err"); }
    else { setStatus("已连接 · 最后同步 " + (st.last ? new Date(st.last).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "—"), "ok"); }
    panel.querySelector("[data-sync-now]").disabled = !enabled() || st.busy;
    panel.querySelector("[data-sync-off]").hidden = !hasT;
    var ti = panel.querySelector("[data-sync-token]");
    if (ti && hasT) ti.value = token().slice(0, 7) + "…" + token().slice(-4);
  }
  function stamp() { st.last = Date.now(); localStorage.setItem(LAST_KEY, String(st.last)); st.err = ""; }

  function buildPanel() {
    var host = document.getElementById("ledger-view");
    if (!host || panel) return;
    panel = document.createElement("section");
    panel.className = "ls-panel";
    panel.innerHTML =
      '<div class="ls-head"><strong>☁️ 云同步</strong><span class="ls-status is-off" data-sync-status>未连接</span></div>' +
      '<p class="ls-hint">三个人看同一本账：各自粘一次 GitHub token（只存本机）。<b>只同步记账</b>（旅行前准备的勾选各自留本机）。账本加密后存在仓库 <code>ledger</code> 分支，公开页面也看不到内容。</p>' +
      '<div class="ls-row"><input type="password" data-sync-token placeholder="ghp_… 或 github_pat_…" autocomplete="off">' +
      '<button type="button" data-sync-on>连接</button><button type="button" data-sync-now>立即同步</button>' +
      '<button type="button" class="ls-ghost" data-sync-off hidden>断开</button></div>' +
      '<div class="ls-row" data-sync-passrow hidden><input type="password" data-sync-pass placeholder="页面口令（与解锁口令相同）" autocomplete="off"></div>' +
      '<p class="ls-note" data-sync-msg></p>';
    host.insertBefore(panel, host.firstChild);

    panel.querySelector("[data-sync-on]").addEventListener("click", function () {
      var v = (panel.querySelector("[data-sync-token]").value || "").trim();
      if (!/^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(v)) { setStatus("token 格式不对", "err"); return; }
      if (!pass()) {
        var pr = panel.querySelector("[data-sync-pass]");
        var pv = ((pr && pr.value) || "").trim();
        if (!pv) { panel.querySelector("[data-sync-passrow]").hidden = false; if (pr) pr.focus(); setStatus("还需要页面口令", "warn"); return; }
        localStorage.setItem(PASS_KEY, pv);
      }
      localStorage.setItem(TOKEN_KEY, v);
      paint();
      doSync(true);
    });
    panel.querySelector("[data-sync-off]").addEventListener("click", function () {
      localStorage.removeItem(TOKEN_KEY); st.err = ""; paint();
      msg("已断开：这台手机回到只存本地，不再上传。");
    });
    panel.querySelector("[data-sync-now]").addEventListener("click", function () { doSync(true); });
    paint();
  }

  /* ---------- 同步 ---------- */
  var pushTimer = null;

  function pushSoon() {
    if (!enabled()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      var loc = readLocal();
      if (!loc || !loc.snap) return;
      if (stampLocal(loc.snap)) rawSet.call(localStorage, loc.key, JSON.stringify(loc.snap));
      st.pushing = true;
      remoteRead().then(function (rem) {
        var merged = mergeSnap(loc.snap, rem.snapshot);
        if (rem.exists && sig(merged) === sig(rem.snapshot)) return true;   // 没变化，不写
        return remoteWrite(merged, rem.sha).then(function (res) {
          if (res && (res.status === 200 || res.status === 201)) return true;
          if (res && res.status === 409) {          // 别人刚写过 → 重读再写
            return remoteRead().then(function (r2) { return remoteWrite(mergeSnap(loc.snap, r2.snapshot), r2.sha); })
              .then(function (r3) { return r3 && (r3.status === 200 || r3.status === 201); });
          }
          throw new Error("写入 HTTP " + (res && res.status));
        });
      }).then(function (ok) { if (ok) { stamp(); writeBase(loc.snap); } st.pushing = false; paint(); })
        .catch(function (e) { st.pushing = false; st.err = e.message || String(e); paint(); });
    }, 1200);
  }

  function doSync(manual, force) {
    if (!enabled()) { if (manual) setStatus("先粘 token", "warn"); return; }
    var loc = readLocal();
    if (!loc) { if (manual) msg("还没打开过账本"); return; }
    st.busy = true; paint();
    if (!loc.snap) {                       // 本地还没有快照：先建一份空的
      loc.snap = { version: 1, settings: null, bills: [], travelers: [], todos: [], tickets: [], updatedAt: new Date().toISOString() };
    }
    if (stampLocal(loc.snap)) rawSet.call(localStorage, loc.key, JSON.stringify(loc.snap));
    var before = sig(loc.snap);
    ensureBranch()
      .then(function () { return remoteRead(); })
      .then(function (rem) {
        var merged = mergeSnap(loc.snap, rem.snapshot);
        var after = sig(merged);
        var changed = after !== before;                       // 本地需要更新
        var needPush = !rem.exists || after !== sig(rem.snapshot);
        if (changed || force) {   // 只把账本部分写回本地，本机待办/门票不动
          var mergedLocal = Object.assign({}, loc.snap, { bills: merged.bills, travelers: merged.travelers, settings: merged.settings });
          writeLocal(loc.key, mergedLocal); changed = true;
        }
        if (!needPush) { writeBase(merged); return changed; }
        return remoteWrite(merged, rem.sha).then(function (res) {
          if (res && res.status === 409) return remoteWrite(merged, null);   // 极端并发
          if (!res || (res.status !== 200 && res.status !== 201)) throw new Error("写入 HTTP " + (res && res.status));
          writeBase(merged);
          return changed;
        });
      })
      .then(function (changed) {
        st.busy = false; stamp(); paint();
        if (changed) {
          msg("拉到别人的更新，正在刷新…");
          setTimeout(function () { location.reload(); }, 700);
        } else if (manual) {
          msg("已是最新（" + ((readLocal().snap.bills || []).length) + " 笔账单）");
        }
      })
      .catch(function (e) { st.busy = false; st.err = e.message || String(e); paint(); });
  }

  /* ---------- 记账后自动推送 ---------- */
  var rawSet = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    var r = rawSet.apply(this, arguments);
    try {
      if (typeof k === "string" && k.indexOf(SNAP_PREFIX) === 0 && enabled() && !st.busy) pushSoon();
    } catch (e) { /* 静默：同步不能影响记账 */ }
    return r;
  };

  /* ---------- 启动 ---------- */
  document.addEventListener("DOMContentLoaded", function () {
    buildPanel();
    paint();
    // 首次进入：拉远端合并（有更新会自动刷新一次）
    if (enabled() && !sessionStorage.getItem(RELOAD_FLAG)) {
      sessionStorage.setItem(RELOAD_FLAG, "1");
      setTimeout(function () { doSync(false); }, 1500);
    }
  });
  window.addEventListener("focus", function () { paint(); });

  window.TravelLedgerSync = {
    sync: function () { doSync(true); },
    pull: function () { doSync(true, true); },
    debug: function () {
      var loc = readLocal();
      return { hasSnap: !!loc, key: loc && loc.key, base: Object.keys(readBase()),
               todos: loc && loc.snap ? (loc.snap.todos || []).map(function (t) { return t.id + (t.completed ? "✓" : "·"); }) : null,
               last: st.last, err: st.err, enabled: enabled() };
    },
    status: function () { return { enabled: enabled(), last: st.last, err: st.err, pushing: st.pushing }; },
    cfg: cfg
  };
})();
