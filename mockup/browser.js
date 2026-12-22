/**
 * ZkLib testbed browser — the second view of the page, toggled from the
 * battle-result viewer via the tab buttons in the page head.
 *
 * Talks straight to the public ZK Library API (https://api.zk.smkt.ca,
 * CORS-open, documented at the root URL). What ZkLib gives us:
 *   GET /v1/replays?fields=...&limit=&beforeId=...   list, newest first,
 *       filters: mapId, map (exact), gameVersion, engineVersion,
 *       startedFrom/Before, minPlayers/maxPlayers, rating, hasBots, isMission
 *   GET /v1/replays/{battleId}   teams with players+winners, spectators, ...
 *   GET /v1/maps?namePrefix=...  map catalog for the map-name filter
 *   pagination via pagination.next (relative URL, follow verbatim)
 *
 * What ZkLib does NOT give us (this testbed exists to find that out):
 *   - no lobby-title or player-name search  -> both run client-side over the
 *     loaded pages; player names need a per-battle detail fetch
 *   - no resim anything ("the API does not host browser playback artifacts")
 *     -> resim state comes from OUR daemon (base URL configurable in the
 *     toolbar, persisted in localStorage): GET/POST {daemon}/api/replays/{id}/resim
 *   - no upload endpoint -> local replays will go through the daemon too
 *   - the CDN file bytes have no CORS headers, but <img> thumbnails do not
 *     need them: zero-k.info/Resources/<Name_With_Underscores>.thumbnail.jpg
 *
 * Everything DOM-related is defensive (stubbed getElementById must not
 * throw): init() bails on missing elements, all fetches fail soft into
 * status text. Pure helpers are exported on window.ZklibBrowser for tests.
 */
(function () {
  "use strict";

  var API_DEFAULT = "https://api.zk.smkt.ca";
  var PAGE_SIZE = 100;          // API max for /v1/replays
  var DETAIL_CAP = 150;         // max detail fetches per player-name search
  var DETAIL_CONCURRENCY = 4;

  var state = {
    apiBase: API_DEFAULT,
    daemon: "",                 // daemon base URL, "" = resim status unknown
    rows: [],                   // loaded rows (all pages so far)
    next: null,                 // pagination.next, absolute-ified
    loading: false,
    details: new Map(),         // battleId -> full detail JSON
    detailPending: 0,
    resim: new Map(),           // battleId -> {status, artifactUrl, error}
    mapFilter: null,            // resolved {mapId, name} for the map input
    pollTimer: null,
  };

  /* ---------- pure helpers (exported for tests) ---------- */

  /** zero-k.info minimap thumbnail for a map name: spaces -> underscores. */
  function thumbnailUrl(mapName) {
    return "https://zero-k.info/Resources/" +
      encodeURIComponent(String(mapName).replace(/ /g, "_")) + ".thumbnail.jpg";
  }

  /** query string for the replay list from the current filter box values;
   *  blank filters are omitted, player count bounds pass through to the API */
  function apiQuery(f) {
    var p = [];
    p.push("order=desc");
    p.push("limit=" + PAGE_SIZE);
    p.push("fields=" + "lobby,map,mapId,startedAt,duration,playerCount,rating,gameVersion");
    if (f && f.rating) p.push("rating=" + encodeURIComponent(f.rating));
    if (f && f.minPlayers) p.push("minPlayers=" + encodeURIComponent(f.minPlayers));
    if (f && f.maxPlayers) p.push("maxPlayers=" + encodeURIComponent(f.maxPlayers));
    if (f && f.mapId) p.push("mapId=" + encodeURIComponent(f.mapId));
    return p.join("&");
  }

  /** merge a fetched page into the row list, deduped by battleId */
  function mergePage(rows, page) {
    var seen = {};
    for (var i = 0; i < rows.length; i++) seen[rows[i].battleId] = true;
    var out = rows.slice();
    var list = (page && page.replays) || [];
    for (var j = 0; j < list.length; j++) {
      if (!seen[list[j].battleId]) { seen[list[j].battleId] = true; out.push(list[j]); }
    }
    return out;
  }

  /** room-name substring match, case-insensitive, blank query matches all */
  function rowMatchesLobby(row, q) {
    if (!q) return true;
    return String(row.lobby || "").toLowerCase().indexOf(q.toLowerCase()) !== -1;
  }

  /** does a /v1/replays/{id} detail contain this player (or spectator)? */
  function detailHasPlayer(detail, name) {
    if (!detail || !name) return false;
    var q = name.toLowerCase();
    var teams = (detail.metadata && detail.metadata.teams) || [];
    for (var t = 0; t < teams.length; t++) {
      var ps = teams[t].players || [];
      for (var p = 0; p < ps.length; p++) {
        if (String(ps[p].name || "").toLowerCase().indexOf(q) !== -1) return true;
      }
    }
    var specs = (detail.metadata && detail.metadata.spectators) || [];
    for (var s = 0; s < specs.length; s++) {
      if (String(specs[s].name || "").toLowerCase().indexOf(q) !== -1) return true;
    }
    return false;
  }

  /* ---------- formatting ---------- */

  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso || "");
    return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  }

  var CHIP = {
    available: { cls: "ok", label: "\u2713 resim available" },
    running:   { cls: "run", label: "resimming\u2026" },
    queued:    { cls: "queue", label: "in queue" },
    none:      { cls: "none", label: "no resim" },
    unknown:   { cls: "dim", label: "resim: unknown" },
    nodaemon:  { cls: "dim", label: "no daemon configured" },
  };

  /* ---------- DOM plumbing (all defensive) ---------- */

  function el(id) { return typeof document !== "undefined" ? document.getElementById(id) : null; }
  function text(id, s) { var e = el(id); if (e) e.textContent = s; }
  function on(id, ev, fn) {
    var e = el(id);
    if (e && typeof e.addEventListener === "function") e.addEventListener(ev, fn);
  }
  function val(id) { var e = el(id); return e && e.value != null ? String(e.value).trim() : ""; }
  function debounce(fn, ms) {
    var t = null;
    return function () {
      if (t) clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }

  /* ---------- view toggle ---------- */

  function show(view) {
    var viewer = view !== "browser";
    var vv = el("viewerView"), bv = el("browserView");
    var tv = el("tabViewer"), tb = el("tabBrowser");
    if (vv) vv.style.display = viewer ? "" : "none";
    if (bv) bv.style.display = viewer ? "none" : "";
    if (tv) tv.classList.toggle("active", viewer);
    if (tb) tb.classList.toggle("active", !viewer);
    if (!viewer) {
      if (!state.rows.length) loadFirst();
      refreshStatuses();
    }
  }

  /* ---------- data loading ---------- */

  function api(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function absUrl(next) {
    if (!next) return null;
    return next.indexOf("http") === 0 ? next : state.apiBase + next;
  }

  function filters() {
    return {
      lobby: val("zkQ"),
      player: val("zkPlayer"),
      rating: val("zkRating"),
      minPlayers: val("zkMinPlayers"),
      maxPlayers: val("zkMaxPlayers"),
      mapText: val("zkMap"),
    };
  }

  /** resolve the map-name filter to a mapId via the catalog; null = no filter,
   *  throws a readable error when nothing matches */
  function resolveMap(f) {
    if (!f.mapText) return Promise.resolve(null);
    return api(state.apiBase + "/v1/maps?namePrefix=" + encodeURIComponent(f.mapText) + "&limit=10")
      .then(function (d) {
        var maps = (d && d.maps) || [];
        if (!maps.length) throw new Error("no ZkLib map starts with \"" + f.mapText + "\"");
        var exact = null;
        for (var i = 0; i < maps.length; i++) {
          if (String(maps[i].name).toLowerCase() === f.mapText.toLowerCase()) { exact = maps[i]; break; }
        }
        var m = exact || maps[0];
        return { mapId: m.mapId, name: m.name };
      });
  }

  function loadFirst() {
    if (state.loading) return;
    var f = filters();
    setMeta("searching\u2026");
    resolveMap(f).then(function (mapFilter) {
      state.mapFilter = mapFilter;
      var q = apiQuery({
        rating: f.rating, minPlayers: f.minPlayers, maxPlayers: f.maxPlayers,
        mapId: mapFilter ? mapFilter.mapId : null,
      });
      return api(state.apiBase + "/v1/replays?" + q);
    }).then(function (d) {
      state.rows = mergePage([], d);
      state.next = absUrl(d.pagination && d.pagination.next);
      render();
    }).catch(function (err) {
      state.rows = []; state.next = null;
      renderError(err && err.message ? err.message : String(err));
    });
  }

  function loadMore() {
    if (state.loading || !state.next) return;
    setMeta("loading more\u2026");
    api(state.next).then(function (d) {
      state.rows = mergePage(state.rows, d);
      state.next = absUrl(d.pagination && d.pagination.next);
      render();
    }).catch(function (err) {
      setMeta("load more failed: " + (err && err.message ? err.message : err));
    });
  }

  /** make sure every loaded row has a detail (for player-name matching);
   *  resolves when all fetched or the cap is hit */
  function ensureDetails(ids, onProgress) {
    var todo = [];
    for (var i = 0; i < ids.length && todo.length < DETAIL_CAP; i++) {
      if (!state.details.has(ids[i])) todo.push(ids[i]);
    }
    state.detailPending = todo.length;
    var cursor = 0;
    function worker() {
      if (cursor >= todo.length) {
        state.detailPending = 0;
        if (onProgress) onProgress(0);
        return Promise.resolve();
      }
      var id = todo[cursor++];
      return api(state.apiBase + "/v1/replays/" + id).then(function (d) {
        state.details.set(id, d);
      }).catch(function () {
        state.details.set(id, null);   // remember failures, don't retry
      }).then(function () {
        if (onProgress) onProgress(todo.length - cursor);
        return worker();
      });
    }
    var started = [];
    for (var w = 0; w < DETAIL_CONCURRENCY; w++) started.push(worker());
    return Promise.all(started);
  }

  /* ---------- resim status (our daemon, planned contract) ---------- */

  /** daemon contract used by this testbed (landed with the daemon HTTP PR):
   *  GET  {daemon}/api/replays/{id}/resim -> 200 {status, artifactUrl?} | 404
   *  POST {daemon}/api/replays/{id}/resim -> 202 {status: "queued"} */
  function daemon(url, method) {
    return fetch(state.daemon + url, { method: method || "GET" }).then(function (r) {
      if (r.status === 404) return { status: "none" };
      if (!r.ok && r.status !== 202) throw new Error("HTTP " + r.status);
      return r.status === 202 ? { status: "queued" } : r.json();
    });
  }

  function refreshStatuses() {
    if (!state.daemon) return;
    var ids = visibleIds();
    ids.forEach(function (id) {
      daemon("/api/replays/" + id + "/resim").then(function (st) {
        state.resim.set(id, st);
        paintStatus(id);
      }).catch(function () { /* leave last known state */ });
    });
    schedulePoll();
  }

  function schedulePoll() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(function () {
      var busy = false;
      state.resim.forEach(function (st, id) {
        if (st && (st.status === "queued" || st.status === "running")) { busy = true; }
      });
      if (busy) refreshStatuses();
    }, 5000);
  }

  function orderResim(id) {
    if (!state.daemon) { setMeta("set a daemon URL first (toolbar, right)"); return; }
    state.resim.set(id, { status: "queued" });
    paintStatus(id);
    daemon("/api/replays/" + id + "/resim", "POST").then(function (st) {
      state.resim.set(id, st);
      paintStatus(id);
    }).catch(function (err) {
      state.resim.set(id, { status: "unknown", error: String(err && err.message || err) });
      paintStatus(id);
    });
  }

  /* ---------- rendering ---------- */

  function setMeta(s) { text("zkMeta", s); }

  function visibleIds() {
    var f = filters();
    var ids = [];
    for (var i = 0; i < state.rows.length; i++) {
      if (rowMatchesLobby(state.rows[i], f.lobby)) ids.push(state.rows[i].battleId);
    }
    return ids;
  }

  function render() {
    var grid = el("zkGrid");
    if (!grid) return;
    var f = filters();
    var rows = state.rows.filter(function (r) { return rowMatchesLobby(r, f.lobby); });
    var note = state.mapFilter ? "map: " + state.mapFilter.name + " \u00b7 " : "";
    if (state.detailPending > 0) {
      note += "checking rosters for \"" + f.player + "\" (" + state.detailPending + " left)\u2026";
    } else if (f.player) {
      note += "rosters checked for \"" + f.player + "\"";
    }
    setMeta(rows.length + " loaded" + (state.next ? " (more available)" : "") +
      " \u00b7 " + note);

    var frag = [];
    for (var i = 0; i < rows.length; i++) frag.push(tileHtml(rows[i]));
    if (!rows.length) frag.push("<div class='zk-empty'>no replays loaded</div>");
    grid.innerHTML = frag.join("");

    // wire per-tile controls
    for (var j = 0; j < rows.length; j++) wireTile(rows[j].battleId);
    var more = el("zkMoreBtn");
    if (more) more.style.display = state.next ? "" : "none";
  }

  function tileHtml(row) {
    var id = row.battleId;
    var st = resimStatus(id);
    var c = CHIP[st.status] || CHIP.unknown;
    var img = "<img class='zk-thumb' loading='lazy' alt='" + esc(row.map || "?") +
      "' src='" + esc(thumbnailUrl(row.map || "")) +
      "' onerror=\"this.style.visibility='hidden'\">";
    return "<div class='zk-tile' id='zkTile" + id + "'>" + img +
      "<div class='zk-tile-body'>" +
      "<div class='zk-lobby'>" + esc(row.lobby || ("battle " + id)) + "</div>" +
      "<div class='zk-mapline'>" + esc(row.map || "?") + "</div>" +
      "<div class='zk-subline'><span class='badge'>" + esc(row.rating || "?") + "</span>" +
      " " + esc(String(row.playerCount == null ? "?" : row.playerCount)) + " players" +
      " \u00b7 " + esc(row.duration || "?") +
      "</div>" +
      "<div class='zk-subline dim'>" + esc(fmtTime(row.startedAt)) +
      " \u00b7 battle " + id + "</div>" +
      "<div class='zk-actions'>" +
      "<span class='zk-status " + c.cls + "' id='zkSt" + id + "'>" + esc(c.label) + "</span>" +
      "<button class='zk-mini' id='zkOrder" + id + "' title='ask our daemon to resim this battle'>order resim</button>" +
      "<button class='zk-mini' id='zkView" + id + "'>view</button>" +
      "<button class='zk-mini' id='zkExpand" + id + "'>details</button>" +
      "</div>" +
      "<div class='zk-detail' id='zkDetail" + id + "' style='display:none'></div>" +
      "</div></div>";
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function wireTile(id) {
    var order = el("zkOrder" + id);
    if (order) order.onclick = function () { orderResim(id); };
    var view = el("zkView" + id);
    if (view) view.onclick = function () { viewReplay(id); };
    var expand = el("zkExpand" + id);
    if (expand) expand.onclick = function () { toggleDetail(id); };
  }

  function resimStatus(id) {
    if (!state.daemon) return { status: "nodaemon" };
    var st = state.resim.get(id);
    return st || { status: "unknown" };
  }

  function paintStatus(id) {
    var e = el("zkSt" + id);
    if (!e) return;
    var st = resimStatus(id);
    var c = CHIP[st.status] || CHIP.unknown;
    e.textContent = c.label + (st.error ? " (" + st.error + ")" : "");
    e.className = "zk-status " + c.cls;
    var v = el("zkView" + id);
    if (v) v.disabled = !(st.status === "available" && st.artifactUrl);
  }

  function viewReplay(id) {
    /* the daemon HTTP PR will hand the artifact URL to the viewer; the
       testbed records it and switches to the battle-result tab */
    var st = state.resim.get(id);
    if (!st || st.status !== "available" || !st.artifactUrl) return;
    state.pendingArtifact = { battleId: id, artifactUrl: st.artifactUrl };
    show("viewer");
  }

  function toggleDetail(id) {
    var box = el("zkDetail" + id);
    if (!box) return;
    var open = box.style.display !== "none";
    box.style.display = open ? "none" : "";
    if (open) return;
    var cached = state.details.get(id);
    if (cached !== undefined) { box.innerHTML = detailHtml(cached); return; }
    box.textContent = "loading details\u2026";
    api(state.apiBase + "/v1/replays/" + id).then(function (d) {
      state.details.set(id, d);
      if (box.style.display !== "none") box.innerHTML = detailHtml(d);
    }).catch(function (err) {
      box.textContent = "detail fetch failed: " + (err && err.message ? err.message : err);
    });
  }

  function detailHtml(d) {
    if (!d || !d.metadata) return "<span class='dim'>no detail</span>";
    var m = d.metadata;
    var out = "<div class='zk-teams'>";
    var teams = m.teams || [];
    for (var t = 0; t < teams.length; t++) {
      var names = (teams[t].players || []).map(function (p) { return esc(p.name); });
      out += "<div class='zk-team" + (teams[t].won ? " won" : "") + "'>" +
        "<span class='zk-teamnum'>team " + esc(teams[t].number) +
        (teams[t].won ? " \u2713 winner" : "") + "</span> " +
        names.join(", ") + "</div>";
    }
    var specs = (m.spectators || []).map(function (p) { return esc(p.name); });
    if (specs.length) {
      out += "<div class='zk-team dim'>spectators: " + specs.join(", ") + "</div>";
    }
    out += "</div><div class='zk-subline dim'>" +
      esc(m.gameVersion || "") + " \u00b7 " + esc(m.engineVersion || "") +
      " \u00b7 <a href='" + esc(m.sourceUrl || ("https://zero-k.info/Battles/Detail/" + d.battleId)) +
      "' target='_blank' rel='noopener'>open on zero-k.info</a></div>";
    return out;
  }

  function renderError(msg) {
    setMeta("");
    var grid = el("zkGrid");
    if (grid) grid.innerHTML = "<div class='zk-empty'>search failed: " + esc(msg) + "</div>";
    var more = el("zkMoreBtn");
    if (more) more.style.display = "none";
  }

  /* ---------- init ---------- */

  function persist(k, v) {
    try {
      if (v === undefined) return window.localStorage.getItem(k);
      window.localStorage.setItem(k, v);
    } catch (e) { return null; }
  }

  function init() {
    if (el("tabViewer") == null || el("tabBrowser") == null) return;
    var savedDaemon = persist("zklib.daemon");
    state.daemon = savedDaemon || "";
    var dIn = el("zkDaemon");
    if (dIn) dIn.value = state.daemon;
    var apiIn = el("zkApiBase");
    if (apiIn) apiIn.value = state.apiBase;

    on("tabViewer", "click", function () { show("viewer"); });
    on("tabBrowser", "click", function () { show("browser"); });

    on("zkSearchBtn", "click", loadFirst);
    on("zkQ", "keydown", function (ev) {
      var e = ev || (typeof window !== "undefined" ? window.event : null);
      if (e && e.key === "Enter") loadFirst();
    });
    on("zkMoreBtn", "click", loadMore);
    on("zkDaemon", "change", function () {
      state.daemon = val("zkDaemon").replace(/\/+$/, "");
      persist("zklib.daemon", state.daemon);
      state.resim.clear();
      refreshStatuses();
    });
    on("zkApiBase", "change", function () {
      var v = val("zkApiBase").replace(/\/+$/, "");
      if (v) { state.apiBase = v; loadFirst(); }
    });

    // live room-name filtering over loaded pages; other filters use the API
    var debouncedPaint = debounce(render, 250);
    on("zkQ", "input", debouncedPaint);
  }

  var api_public = {
    init: init,
    show: show,
    thumbnailUrl: thumbnailUrl,
    apiQuery: apiQuery,
    mergePage: mergePage,
    rowMatchesLobby: rowMatchesLobby,
    detailHasPlayer: detailHasPlayer,
    filters: filters,
    ensureDetails: ensureDetails,
    render: render,
    state: state,
  };

  if (typeof globalThis !== "undefined") globalThis.ZklibBrowser = api_public;
  if (typeof module !== "undefined" && module.exports) module.exports = api_public;
  if (typeof document !== "undefined" && document.readyState !== "loading") init();
  else if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", init);
})();
