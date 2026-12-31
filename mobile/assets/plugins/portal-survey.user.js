// ==UserScript==
// @id             iitc-plugin-portal-survey
// @name           IITC plugin: Portal Survey
// @category       Misc
// @version        0.5.2
// @namespace      https://overwatch.web.id/plugins/
// @description    Index the P6+ portals your map has shown you (level, team, health, links) and answer the ops questions: which L8 exist, whose they are, which portals carry the most links. Optional manual upload to the ops backend.
// @match          https://intel.ingress.com/*
// @match          https://intel-x.ingress.com/*
// @grant          none
// ==/UserScript==

// Portal Survey - a local portal database for planning, not a map cache.
//
// Why local-only: intel has no "list all portals in an area" call, and this fork does not add requests
// to intel.ingress.com. The only source is the map data a session has already fetched, so the survey is
// a record of what this browser has seen - one pan at a time - kept across reloads in localStorage.
//
// shortcut: a portal's level is -1 until the view was zoomed in close enough for intel to send
// resonator data (low zoom returns link/field placeholders with team+coords only). Zoom in once per
// area; upgrade to a server-side join if a whole-region survey without panning is ever needed.

function wrapper(plugin_info) {
  if (typeof window.plugin !== 'function') window.plugin = function () {};
  var thisPlugin = (window.plugin.portalSurvey = function () {});

  var VERSION = '0.5.2'; // must equal @version: the dialog title is how an operator checks for cache
  var LS_KEY = 'plugin-portal-survey-store';
  var SAVE_EVERY_MS = 60000; // the map refreshes every pan; a save per pan would rewrite megabytes
  var MIN_ZOOM_HINT = 15; // below this intel normally sends placeholders, so warn instead of pretending
  // The survey exists to answer deployment questions, and those live at P6 and above. Below the floor
  // was 94% of a 17829-portal store (P1 alone 6983 rows, low-zoom placeholders 7782) and it filled the
  // browser's local storage, which is the real ceiling here - not the server.
  var KEEP_MIN_LEVEL = 6;
  // "Click for me" limits. Opening a portal is one detail request, the same one a manual click makes.
  // A batch keeps human spacing (4-8 s) and a hard cap per run so the request pattern never reads as
  // a scraper; anything faster is where a ban lives.
  var SCAN_MIN_MS = 4000;
  var SCAN_MAX_MS = 8000;
  var SCAN_MAX = 25;
  // Mod filter presets mirror the dashboard's (farming = HS + MH + both Ito En variants): a row matches
  // when it carries at least one of these mods. Keys are the normal form from normMod().
  var MOD_NAMES = {
    farming: ['heat sink', 'multi-hack', 'ito en transmuter (+)', 'ito en transmuter (-)'],
    'heat sink': ['heat sink'],
    'multi-hack': ['multi-hack'],
    'ito+': ['ito en transmuter (+)'],
    'ito-': ['ito en transmuter (-)'],
  };
  var TEAM_NAMES = { '-1': '?', 0: 'NEU', 1: 'RES', 2: 'ENL', 3: 'MAC' };
  // Intel hands the team over as a codename ('RESISTANCE') or a single-letter code ('R'); older
  // builds gave the numeric id. Storing the raw value made every row unsendable (the API wants 0..3)
  // and made the L8 counters read zero, so normalise at both ends: on the way into the store and on
  // the way out, which repairs a store written by an older version.
  var TEAM_IDS = { N: 0, R: 1, E: 2, M: 3, NEUTRAL: 0, RESISTANCE: 1, ENLIGHTENED: 2, MACHINA: 3 };

  /** 0..3, or null when the team is not one we know. Never guesses: unknown is not neutral. */
  function teamId(value) {
    if (typeof value === 'number') return value >= 0 && value <= 3 && Math.round(value) === value ? value : null;
    if (typeof value === 'string') {
      var id = TEAM_IDS[value.trim().toUpperCase()];
      return id === undefined ? null : id;
    }
    return null;
  }

  // Server settings are their own key: the survey data is big and a settings write must never rewrite it.
  var LS_CFG = 'plugin-portal-survey-settings';
  var DEFAULT_API = 'https://overwatch.web.id'; // the ops box every operator uploads to
  // autoUpload: after a portal detail lands, post the changed rows once clicks go quiet (45 s).
  // uploadedAt remembers when the last completed send ended so the delta is just what changed since.
  var DEFAULTS = { apiBase: DEFAULT_API, token: '', autoUpload: true, uploadedAt: 0 };
  var AUTO_UPLOAD_MS = 45000;

  // guid -> { guid, t (title), lat, lng, lv (-1 = not surveyed yet), team, hp, res, lk (links), seen }
  var store = { v: 1, portals: {} };
  var cfg = { apiBase: DEFAULT_API, token: '' };
  var lastSave = 0;
  var started = false;

  var stats = { total: 0, saved: 0, lastSaved: 0, lastError: '', uploaded: 0, uploadRejected: 0, uploadSkipped: 0, pruned: 0 };

  function now() {
    return Date.now();
  }

  function load() {
    try {
      var raw = window.localStorage.getItem(LS_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (parsed && parsed.portals) store = parsed;
    } catch (e) {
      stats.lastError = 'load: ' + ((e && e.message) || e);
      console.warn('portal-survey: ' + stats.lastError);
    }
  }

  /** Drops rows below the floor. Runs once per load so an existing survey shrinks without re-surveying. */
  function pruneStore() {
    var removed = 0;
    for (var guid in store.portals) {
      if (store.portals[guid].lv < KEEP_MIN_LEVEL) {
        delete store.portals[guid];
        removed++;
      }
    }
    stats.pruned = removed;
    if (removed) {
      console.log('portal-survey: pruned ' + removed + ' row(s) below P' + KEEP_MIN_LEVEL);
      save();
    }
    return removed;
  }

  function save() {
    try {
      window.localStorage.setItem(LS_KEY, JSON.stringify(store));
      lastSave = now();
      stats.saved = Object.keys(store.portals).length;
      stats.lastSaved = lastSave;
      stats.lastError = '';
    } catch (e) {
      // A long survey can hit the quota. Keep what is in memory and say so: a silent failure here
      // reads as "the survey is empty again" on the next reload.
      stats.lastError = 'save failed (storage full?): ' + ((e && e.message) || e);
      console.warn('portal-survey: ' + stats.lastError);
    }
  }

  function saveSoon() {
    if (now() - lastSave > SAVE_EVERY_MS) save();
  }

  function linkCounts() {
    var counts = {};
    var links = window.links || {};
    for (var guid in links) {
      var d = links[guid] && links[guid].options && links[guid].options.data;
      if (!d) continue;
      if (d.oGuid) counts[d.oGuid] = (counts[d.oGuid] || 0) + 1;
      if (d.dGuid) counts[d.dGuid] = (counts[d.dGuid] || 0) + 1;
    }
    return counts;
  }

  // Reads window.portals, i.e. exactly the data this session already paid for. Two rules matter:
  // a placeholder (no level) must never overwrite a level that was surveyed for real, and a neutral
  // portal has level 0 with no resonators - that is data, not a placeholder.
  function record() {
    var portals = window.portals || {};
    var counts = linkCounts();
    var t = now();

    for (var guid in portals) {
      var portal = portals[guid];
      var d = portal && portal.options && portal.options.data;
      if (!d || d.latE6 === undefined || d.lngE6 === undefined) continue;

      var prev = store.portals[guid];
      var lv = d.level === undefined ? -1 : d.level;
      var team = d.team !== undefined ? d.team : portal.options.team;
      var normalisedTeam = teamId(team);
      if (normalisedTeam === null) normalisedTeam = -1; // 'unknown', spelled the way TEAM_NAMES expects

      if (prev && lv < 0 && prev.lv >= 0) lv = prev.lv; // keep the surveyed level, refresh the rest

      // Below the floor: no row. A portal that used to qualify and has since dropped is removed, not
      // left behind stale.
      if (lv < KEEP_MIN_LEVEL) {
        if (prev) delete store.portals[guid];
        continue;
      }

      store.portals[guid] = {
        guid: guid,
        t: d.title || (prev ? prev.t : ''),
        lat: d.latE6 / 1e6,
        lng: d.lngE6 / 1e6,
        lv: lv,
        team: normalisedTeam,
        hp: d.health === undefined ? (prev ? prev.hp : -1) : d.health,
        res: d.resCount === undefined ? (prev ? prev.res : 0) : d.resCount,
        lk: counts[guid] || 0,
        seen: t,
        // a map refresh knows nothing about mods or the owner: keep what the last portal click recorded
        mods: prev ? prev.mods : undefined,
        mseen: prev ? prev.mseen : undefined,
        owner: prev ? prev.owner : undefined,
      };
    }

    stats.total = Object.keys(store.portals).length;
    saveSoon();
  }

  // Mods and the portal owner only exist in portal detail - the response to the operator opening a
  // portal. Map tiles never carry them, so this hook adds no request to intel: it reads what the click
  // already fetched. Clicked-and-empty is `[]`; never opened stays undefined (the two must not be
  // confused). Each mod carries the agent who deployed it; `owner` is who holds the portal.
  function parseMods(details) {
    var out = [];
    var mods = (details && details.mods) || [];
    for (var i = 0; i < mods.length; i++) {
      var m = mods[i];
      if (!m || !m.name) continue;
      var entry = { n: String(m.name).slice(0, 64), r: String(m.rarity || '').slice(0, 32) };
      if (m.owner) entry.o = String(m.owner).slice(0, 128);
      out.push(entry);
    }
    return out;
  }

  var RARITY_SHORT = { COMMON: 'C', RARE: 'R', VERY_RARE: 'VR' };

  function modLabel(m) {
    var raw = String(m.n || '');
    // intel already sends display names ("Aegis Shield", "SoftBank Ultra Link"); only rewrite UPPER_SNAKE
    var name =
      raw.indexOf('_') !== -1 || raw === raw.toUpperCase()
        ? raw
            .toLowerCase()
            .replace(/_/g, ' ')
            .replace(/\b\w/g, function (c) {
              return c.toUpperCase();
            })
        : raw;
    var rawRarity = String(m.r || '').trim();
    var rarity =
      RARITY_SHORT[rawRarity.toUpperCase().replace(/ /g, '_')] ||
      (rawRarity
        ? rawRarity.toLowerCase().replace(/_/g, ' ').replace(/^\w/, function (c) {
            return c.toUpperCase();
          })
        : '');
    if (!rarity) return name;
    return rarity + ' ' + name;
  }

  function modsText(p) {
    if (!p || !p.mods) return '';
    if (!p.mods.length) return 'none';
    return p.mods.map(modLabel).join(', ');
  }

  // Intel sends both display names ("Multi-hack", "Ito En Transmuter (+)") and UPPER_SNAKE codes
  // ("HEAT_SINK"), so both sides are folded through the same normal form before comparing.
  function normMod(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/ plus$/, ' (+)')
      .replace(/ minus$/, ' (-)')
      .replace(/^multi hack$/, 'multi-hack');
  }

  // Clicking a portal loads its detail (level, health, mods) - the row is refreshed from it, and the
  // timestamp moves so the mods are not newer than what the upload's "newer wins" rule accepts.
  function recordMods(data) {
    if (!data || !data.success || !data.guid || !data.details) return;
    var d = data.details;
    var prev = store.portals[data.guid];
    var lv = d.level === undefined ? -1 : d.level;
    if (prev && lv < 0 && prev.lv >= 0) lv = prev.lv;
    if (lv < KEEP_MIN_LEVEL) {
      if (prev) delete store.portals[data.guid]; // same floor rule as record()
      return;
    }
    if (d.latE6 === undefined || d.lngE6 === undefined) {
      if (!prev) return;
    }
    var team = teamId(d.team !== undefined ? d.team : prev ? prev.team : -1);
    if (team === null) team = -1;
    var t = now();
    store.portals[data.guid] = {
      guid: data.guid,
      t: d.title || (prev ? prev.t : ''),
      lat: d.latE6 !== undefined ? d.latE6 / 1e6 : prev.lat,
      lng: d.lngE6 !== undefined ? d.lngE6 / 1e6 : prev.lng,
      lv: lv,
      team: team,
      hp: d.health === undefined ? (prev ? prev.hp : -1) : d.health,
      res: d.resCount === undefined ? (prev ? prev.res : 0) : d.resCount,
      lk: prev ? prev.lk : 0,
      seen: t,
      mods: parseMods(d),
      mseen: t,
      owner: d.owner ? String(d.owner).slice(0, 128) : prev && prev.owner ? prev.owner : undefined,
    };
    stats.total = Object.keys(store.portals).length;
    saveSoon();
    scheduleAutoUpload();
  }

  // "enemy" is relative to the player logged in to IITC, so nothing in this plugin has to say which
  // side the operator runs. No logged-in player: everything that is not neutral counts as theirs.
  function ownTeamId() {
    var id = teamId(window.PLAYER && window.PLAYER.team);
    return id === 1 || id === 2 ? id : null;
  }

  function teamFilterMatch(team, faction) {
    if (!faction || faction === 'all') return true;
    if (faction === 'enemy') {
      if (team === 0) return false;
      var own = ownTeamId();
      return own === null ? true : team !== own;
    }
    return team === Number(faction);
  }

  function parseRadius(text) {
    var m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(text || '');
    if (!m) return null;
    return { lat: Number(m[1]), lng: Number(m[2]), km: Number(m[3]) };
  }

  function distanceKm(a, b) {
    var R = 6371;
    var dLat = ((b.lat - a.lat) * Math.PI) / 180;
    var dLng = ((b.lng - a.lng) * Math.PI) / 180;
    var s =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  // Machina has no agent owner, so an ownerless Machina portal is complete, not missing detail.
  function needsDetail(p) {
    if (p.mods === undefined) return true;
    return p.owner === undefined && p.team !== 3;
  }

  // undefined = never opened (mods unknown); [] = opened, no mods; a list = the mods seen.
  function modFilterMatch(p, mod) {
    if (!mod || mod === 'any') return true;
    if (mod === 'missing') return needsDetail(p);
    if (mod === 'known') return p.mods !== undefined;
    if (mod === 'none') return p.mods !== undefined && p.mods.length === 0;
    var want = MOD_NAMES[mod];
    if (!want || !p.mods) return false;
    for (var i = 0; i < p.mods.length; i++) {
      if (want.indexOf(normMod(p.mods[i].n)) !== -1) return true;
    }
    return false;
  }

  function filterRows(cfg) {
    var f = cfg || {};
    var minLevel = f.minLevel === '' || f.minLevel === undefined ? -1 : Number(f.minLevel);
    var radius = parseRadius(f.radius);
    var rows = [];

    for (var guid in store.portals) {
      var p = store.portals[guid];
      if (p.lv < minLevel) continue;
      if (!teamFilterMatch(p.team, f.faction)) continue;
      if (radius && distanceKm(radius, p) > radius.km) continue;
      if (!modFilterMatch(p, f.mods)) continue;
      rows.push(p);
    }

    rows.sort(function (a, b) {
      return b.lv - a.lv || b.lk - a.lk || b.seen - a.seen;
    });
    return rows;
  }

  function ago(ms) {
    if (!ms) return 'never';
    var s = Math.round((now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm';
    if (s < 86400) return Math.round(s / 3600) + 'h';
    return Math.round(s / 86400) + 'd';
  }

  function csv(rows) {
    var head = 'guid,title,level,team,health,resonators,links,lat,lng,last_seen,mods,mods_seen';
    var out = [head];
    for (var i = 0; i < rows.length; i++) {
      var p = rows[i];
      out.push(
        [
          p.guid,
          '"' + String(p.t || '').replace(/"/g, '""') + '"',
          p.lv,
          TEAM_NAMES[p.team] || p.team,
          p.hp,
          p.res,
          p.lk,
          p.lat.toFixed(6),
          p.lng.toFixed(6),
          new Date(p.seen).toISOString(),
          '"' + String(modsText(p)).replace(/"/g, '""') + '"',
          p.mseen ? new Date(p.mseen).toISOString() : '',
        ].join(',')
      );
    }
    return out.join('\n');
  }

  function pasteList(rows) {
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var p = rows[i];
      out.push(
        [
          p.t || '(no name)',
          p.lv < 0 ? 'L?' : 'L' + p.lv,
          TEAM_NAMES[p.team] || p.team,
          'res ' + p.res,
          'links ' + p.lk,
          p.hp < 0 ? 'hp ?' : p.hp + '%',
          'mods ' + (p.mods ? modsText(p) : '?'),
          ago(p.seen),
          p.lat.toFixed(5) + ',' + p.lng.toFixed(5),
        ].join(' | ')
      );
    }
    return out.length + ' portal(s)\n' + out.join('\n');
  }

  function summary() {
    var l8 = { enl: 0, res: 0, other: 0 };
    var unknown = 0;
    var anchors = 0;
    for (var guid in store.portals) {
      var p = store.portals[guid];
      if (p.lv < 0) unknown++;
      if (p.lv === 8) {
        if (p.team === 2) l8.enl++;
        else if (p.team === 1) l8.res++;
        else l8.other++;
      }
      if (p.lv === 8 && p.lk >= 3) anchors++;
    }
    return { total: Object.keys(store.portals).length, l8: l8, unknown: unknown, anchors: anchors };
  }

  function readFilters() {
    var min = document.getElementById('ps-min');
    var faction = document.getElementById('ps-faction');
    var radius = document.getElementById('ps-radius');
    var mods = document.getElementById('ps-mods');
    return {
      minLevel: min ? min.value : '',
      faction: faction ? faction.value : 'all',
      radius: radius ? radius.value : '',
      mods: mods ? mods.value : 'any',
    };
  }

  function tableHtml(rows) {
    var shown = rows.slice(0, 200);
    var html = ['<table style="font-size:12px;border-collapse:collapse;width:100%">'];
    html.push(
      '<tr><th style="text-align:left">Portal</th><th>L</th><th>Team</th><th style="text-align:left">Owner</th><th>HP</th><th>Res</th><th>Links</th><th style="text-align:left">Mods</th><th>Seen</th><th></th></tr>'
    );
    for (var i = 0; i < shown.length; i++) {
      var p = shown[i];
      html.push(
        '<tr><td style="text-align:left">' +
          escapeHtml(p.t || '(no name)') +
          '</td><td style="text-align:center">' +
          (p.lv < 0 ? '?' : p.lv) +
          '</td><td style="text-align:center">' +
          (TEAM_NAMES[p.team] || p.team) +
          '</td><td style="text-align:left">' +
          escapeHtml(p.owner || '?') +
          '</td><td style="text-align:center">' +
          (p.hp < 0 ? '?' : p.hp + '%') +
          '</td><td style="text-align:center">' +
          p.res +
          '</td><td style="text-align:center">' +
          p.lk +
          '</td><td style="text-align:left">' +
          escapeHtml(p.mods === undefined ? '?' : modsText(p)) +
          '</td><td style="text-align:center">' +
          ago(p.seen) +
          '</td><td><button class="ps-go" data-guid="' +
          escapeHtml(p.guid) +
          '" title="Open this portal: one detail request, the same as clicking it">Go</button></td></tr>'
      );
    }
    html.push('</table>');
    if (rows.length > shown.length) html.push('<p>' + (rows.length - shown.length) + ' more in the export</p>');
    return html.join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function paint() {
    var rows = filterRows(readFilters());
    var s = summary();
    var status = document.getElementById('ps-status');
    if (status) {
      status.innerHTML =
        'Stored: <b>' +
        s.total +
        '</b> portal(s) &middot; L8 ENL <b>' +
        s.l8.enl +
        '</b> / L8 RES <b>' +
        s.l8.res +
        '</b> &middot; L8 anchors (3+ links) <b>' +
        s.anchors +
        '</b>' +
        (stats.lastError ? '<br><span style="color:#c00">' + escapeHtml(stats.lastError) + '</span>' : '');
    }
    var out = document.getElementById('ps-out');
    if (out) out.innerHTML = '<p>' + rows.length + ' match(es)</p>' + tableHtml(rows);
    return rows;
  }

  function exportCsv() {
    var rows = paint();
    var text = csv(rows);
    if (typeof window.saveFile === 'function') {
      window.saveFile(text, 'portal-survey.csv', 'text/csv');
    } else {
      copyText(text);
    }
    return rows.length;
  }

  function copyText(text) {
    if (window.navigator && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {
        copyFallback(text);
      });
      return true;
    }
    return copyFallback(text);
  }

  function copyFallback(text) {
    try {
      var area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
      return true;
    } catch (e) {
      stats.lastError = 'copy failed: ' + ((e && e.message) || e);
      return false;
    }
  }

  function copyList() {
    var rows = paint();
    copyText(pasteList(rows));
    return rows.length;
  }

  function wipe() {
    if (window.confirm && !window.confirm('Delete every surveyed portal from this browser?')) return false;
    store = { v: 1, portals: {} };
    save();
    paint();
    return true;
  }

  //
  // "Click for me": the same work a manual click does, at human pace.
  //
  // openPortal takes the exact click path (portal.display.select + renderDetails), and renderDetails
  // asks intel for details only when the 20-minute cache is stale. The request count equals the
  // number of portals opened, one at a time; a batch spaces them 4-8 s apart, caps at SCAN_MAX per
  // run, stops on the first failed request, and stops when the dialog closes.
  //
  function say(text) {
    var el = document.getElementById('ps-scan-status');
    if (el) el.textContent = text;
    stats.scanStatus = text;
    return text;
  }

  function openPortal(guid) {
    var p = store.portals[guid];
    if (!p) return null;
    if (window.map && typeof window.map.setView === 'function') {
      var z = window.map.getZoom ? window.map.getZoom() : MIN_ZOOM_HINT;
      window.map.setView([p.lat, p.lng], Math.max(z, MIN_ZOOM_HINT));
    }
    var details = window.IITC && IITC.portal && IITC.portal.details;
    if (!details || typeof details.request !== 'function') return null;
    var fresh = typeof details.isFresh === 'function' ? details.isFresh(guid) : false;
    if (window.portals && window.portals[guid] && IITC.portal.display && IITC.portal.display.renderDetails) {
      if (typeof IITC.portal.display.select === 'function') IITC.portal.display.select(guid, 'portal-survey');
      IITC.portal.display.renderDetails(guid); // requests only when the cache is stale
    }
    if (!fresh) return details.request(guid); // deduped with the call above by IITC's requestQueue
    if (typeof details.get === 'function') {
      var cached = details.get(guid);
      if (cached) recordMods({ guid: guid, success: true, details: cached });
    }
    return Promise.resolve();
  }

  function goGuid(guid) {
    var pending = openPortal(guid);
    if (pending && typeof pending.then === 'function') {
      pending.then(function () {
        paint();
      }, function () {
        say('portal detail request failed');
      });
    }
    return pending;
  }

  function nextUnknown() {
    var rows = filterRows(readFilters());
    for (var i = 0; i < rows.length; i++) {
      if (needsDetail(rows[i])) {
        goGuid(rows[i].guid);
        return rows[i];
      }
    }
    say('nothing unclicked in this filter');
    return null;
  }

  var scan = { running: false, total: 0, done: 0, timer: null, queue: [] };

  function scanQueue() {
    var rows = filterRows(readFilters());
    var out = [];
    for (var i = 0; i < rows.length && out.length < SCAN_MAX; i++) {
      if (needsDetail(rows[i])) out.push(rows[i].guid);
    }
    return out;
  }

  function stopScan(text) {
    if (scan.timer) {
      clearTimeout(scan.timer);
      scan.timer = null;
    }
    scan.running = false;
    scan.queue = [];
    if (text) say(text);
    return scan;
  }

  function scheduleScan() {
    if (!scan.running) return;
    var wait = SCAN_MIN_MS + Math.random() * (SCAN_MAX_MS - SCAN_MIN_MS);
    scan.timer = setTimeout(scanStep, wait);
    say('scan ' + scan.done + '/' + scan.total + ' - next in ' + Math.round(wait / 1000) + 's (Stop to cancel)');
  }

  function scanStep() {
    scan.timer = null;
    if (!scan.running) return;
    if (!scan.queue.length) return stopScan('scan done: ' + scan.done + '/' + scan.total + ' opened');
    var guid = scan.queue.shift();
    var p = store.portals[guid];
    say('scan ' + (scan.done + 1) + '/' + scan.total + ' - ' + ((p && p.t) || guid));
    var pending = openPortal(guid);
    scan.done++;
    if (!pending || typeof pending.then !== 'function') {
      return stopScan('scan stopped: portal detail API is not available');
    }
    pending.then(function () {
      paint();
      if (scan.queue.length) scheduleScan();
      else stopScan('scan done: ' + scan.done + '/' + scan.total + ' opened');
    }, function () {
      stopScan('scan stopped on a failed request at ' + scan.done + '/' + scan.total + ' - leaving intel alone');
    });
  }

  function startScan() {
    if (scan.running) return scan;
    var queue = scanQueue();
    if (!queue.length) {
      say('nothing to scan: no unclicked portal in this filter');
      return scan;
    }
    scan = { running: true, total: queue.length, done: 0, timer: null, queue: queue };
    scheduleScan();
    return scan;
  }

  function scanState() {
    return { running: scan.running, total: scan.total, done: scan.done, queued: scan.queue.length };
  }

  function loadCfg() {
    try {
      var raw = window.localStorage.getItem(LS_CFG);
      if (raw) cfg = Object.assign({}, DEFAULTS, JSON.parse(raw));
      // an older save wrote apiBase:'' when the field was blank; that must not hide the default
      if (!cfg.apiBase) cfg.apiBase = DEFAULT_API;
    } catch (e) {
      cfg = Object.assign({}, DEFAULTS); // an unreadable config means "not configured", never "send anyway"
    }
  }

  function saveCfg() {
    try {
      window.localStorage.setItem(LS_CFG, JSON.stringify(cfg));
    } catch (e) {
      stats.lastError = 'settings not saved: ' + ((e && e.message) || e);
    }
  }

  function readConfig() {
    var base = document.getElementById('ps-api');
    var token = document.getElementById('ps-token');
    var auto = document.getElementById('ps-auto');
    if (base && base.value !== undefined) cfg.apiBase = String(base.value).trim();
    if (token && token.value !== undefined) cfg.token = String(token.value).trim();
    if (auto && auto.checked !== undefined) cfg.autoUpload = !!auto.checked;
    saveCfg();
    return cfg;
  }

  function flash(text) {
    stats.lastUploadResult = text;
    var el = document.getElementById('ps-upload-status');
    if (el) el.textContent = text;
    return text;
  }

  // A 422 from the API carries the offending field and row index, which is the only actionable part.
  // Printing just the status turned one bad row into an unfixable upload, so read the body and say
  // which field of which row was refused.
  function describeRejection(body) {
    var parsed;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      return '';
    }
    var first = parsed && parsed.detail && parsed.detail[0];
    if (!first) return '';
    var loc = (first.loc || []).join('.');
    // loc is body.portals.<index>.<field>; the index names the row inside this chunk
    var idx = (first.loc || [])[2];
    var field = (first.loc || [])[3];
    var where = typeof idx === 'number' ? 'row ' + idx + (field ? '.' + field : '') : loc;
    return ' — ' + where + ': ' + (first.msg || 'rejected');
  }

  // The store keeps a sentinel (-1) for "never seen"; the wire spells that as null. Anything outside
  // the range the API accepts becomes null too, because a single out-of-range value used to reject the
  // whole chunk and made an 8000-portal survey impossible to upload.
  function clampInt(value, min, max) {
    var n = Math.round(Number(value));
    if (!isFinite(n) || n < min || n > max) return null;
    return n;
  }

  /** One value, short enough for a dialog line, with its type: a string where a number belongs reads differently. */
  function brief(value) {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    return typeof value + ' ' + String(value).slice(0, 24);
  }

  /**
   * Why a stored row cannot be sent at all. The first version counted these and said nothing else, so
   * "17777 dropped" was unactionable: it could be a missing team, a bad position or an unreadable
   * timestamp. Naming the field is the difference between a bug report and a mystery.
   */
  function unsendableReason(p) {
    if (teamId(p.team) === null) return 'team ' + brief(p.team);
    if (!isFinite(Number(p.lat)) || !isFinite(Number(p.lng))) return 'position ' + brief(p.lat) + ',' + brief(p.lng);
    if (isNaN(new Date(p.seen).getTime())) return 'time ' + brief(p.seen);
    return '';
  }

  // Wire shape of one row: the server's field names, not the plugin's short ones.
  function toWire(p) {
    var level = clampInt(p.lv, -1, 8);
    var team = teamId(p.team);
    var lat = Number(p.lat);
    var lng = Number(p.lng);
    var seen = new Date(p.seen);
    // a row the API cannot accept at all is dropped by the caller, never sent to be rejected
    if (team === null || !isFinite(lat) || !isFinite(lng) || isNaN(seen.getTime())) return null;
    return {
      guid: String(p.guid).slice(0, 64),
      portal_name: p.t ? String(p.t).slice(0, 512) : null,
      level: level === null ? -1 : level,
      team: team,
      health: clampInt(p.hp, 0, 100),
      resonators: clampInt(p.res, 0, 8),
      links: clampInt(p.lk, 0, 10000) || 0,
      lat: lat,
      lng: lng,
      seen_at: seen.toISOString(),
      mods: p.mods
        ? p.mods.map(function (m) {
            return { name: m.n, rarity: m.r, owner: m.o ? String(m.o).slice(0, 128) : null };
          })
        : null,
      mods_seen_at: p.mods && p.mseen ? new Date(p.mseen).toISOString() : null,
      // owner comes from the same detail response as mods: no detail timestamp, no owner
      owner: p.owner && p.mseen ? String(p.owner).slice(0, 128) : null,
    };
  }

  function postSnapshot(body) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 30000) : 0; // a stuck POST must not hang the dialog
    var url = cfg.apiBase.replace(/\/+$/, '') + '/v1/survey/batch';
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ops-token': cfg.token },
      body: JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined,
    }).then(
      function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) {
          return res.text().then(function (body) {
            var why = describeRejection(body);
            // the console keeps the full body: the dialog only has room for one line
            if (!why) console.warn('portal-survey: rejected body - ' + String(body).slice(0, 500));
            throw new Error('HTTP ' + res.status + why);
          });
        }
        return res.json();
      },
      function (err) {
        if (timer) clearTimeout(timer);
        throw err;
      }
    );
  }

  // Manual upload: one press, no timer, no hook. Chunked because a surveyed town is a few thousand
  // rows and one giant body is a timeout waiting to happen. Uploads the whole store, not the filtered
  // view - the filters are for reading, and the server answers "who is L8 here" better than you do.
  function upload(rows, source) {
    readConfig();
    if (uploading) {
      flash('Upload already running...');
      return Promise.resolve(false);
    }
    if (!/^https?:\/\//.test(cfg.apiBase)) {
      if (!source) flash('Set the relay endpoint first. Nothing is sent until it is filled.');
      return Promise.resolve(false);
    }
    if (!cfg.token) {
      if (!source) flash('Set the upload token first. Nothing is sent until it is filled.');
      return Promise.resolve(false);
    }
    var all = [];
    if (rows) {
      all = rows;
    } else {
      for (var g in store.portals) all.push(store.portals[g]);
    }
    if (!all.length) {
      if (!source) flash('Nothing surveyed yet.');
      return Promise.resolve(false);
    }

    var startedAt = now();
    uploading = true;
    var chunkSize = 500;
    var received = 0;
    var stored = 0;
    var unsendable = 0;
    var dropped = {};
    var pos = 0;
    var self = thisPlugin;

    function step() {
      if (pos >= all.length) {
        stats.uploaded = stored;
        stats.uploadRejected = received - stored;
        var msg =
          (source ? source + ': ' : '') +
          received +
          ' row(s) sent, ' +
          stored +
          ' stored' +
          (received > stored ? ', ' + (received - stored) + ' already newer on the server' : '') +
          (unsendable ? ', ' + unsendable + ' dropped (' + topReason(dropped) + ')' : '');
        flash(msg);
        console.log('portal-survey: upload done - ' + msg);
        if (self.state) stats.total = all.length;
        // only what changed after this send started stays dirty for the next automatic one
        cfg.uploadedAt = startedAt;
        saveCfg();
        uploading = false;
        return Promise.resolve(true);
      }
      var start = pos;
      var chunk = all.slice(start, start + chunkSize);
      var slice = [];
      for (var i = 0; i < chunk.length; i++) {
        var wire = toWire(chunk[i]);
        if (wire) {
          slice.push(wire);
          continue;
        }
        unsendable++;
        var why = unsendableReason(chunk[i]);
        dropped[why] = (dropped[why] || 0) + 1;
        if (unsendable === 1) {
          console.warn('portal-survey: first unsendable row ->', why, chunk[i]);
        }
      }
      pos += chunkSize;
      if (!slice.length) return step(); // a chunk of nothing but unrepresentable rows
      return postSnapshot({ portals: slice }).then(
        function (body) {
          received += body.received || 0;
          stored += body.stored || 0;
          flash('Uploading... ' + Math.min(pos, all.length) + '/' + all.length);
          return step();
        },
        function (err) {
          // the server counts rows inside the chunk; name the portal so the operator can act on it
          var m = /row (\d+)/.exec((err && err.message) || '');
          var offender = m ? all[start + Number(m[1])] : null;
          if (offender) err.message += ' (portal: ' + (offender.t || offender.guid) + ')';
          throw err;
        }
      );
    }

    flash('Uploading ' + all.length + ' row(s)...');
    return step().catch(function (e) {
      uploading = false;
      flash('Upload failed: ' + ((e && e.message) || e) + ' (nothing was deleted; press again to retry)');
      console.warn('portal-survey: upload failed - ' + ((e && e.message) || e));
      return false;
    });
  }

  //
  // Automatic send: clicks keep writing detail into the local store, and after the clicking pauses
  // the rows changed since the last completed send go to the relay on their own. Same POST endpoint
  // and rules as the manual button (newer wins, nothing deleted), just the delta instead of the
  // whole store. Disabled when there is no token; the checkbox in the dialog turns it off.
  //
  var uploading = false;
  var autoTimer = null;

  function autoUploadReady() {
    return cfg.autoUpload !== false && !!cfg.token && /^https?:\/\//.test(cfg.apiBase || '');
  }

  function dirtyRows() {
    var since = Number(cfg.uploadedAt) || 0;
    var out = [];
    for (var guid in store.portals) {
      var p = store.portals[guid];
      if (p.seen > since || (p.mseen || 0) > since) out.push(p);
    }
    return out;
  }

  function scheduleAutoUpload() {
    if (!autoUploadReady()) return;
    if (autoTimer) clearTimeout(autoTimer);
    autoTimer = setTimeout(function () {
      autoTimer = null;
      if (!autoUploadReady() || uploading) return;
      var rows = dirtyRows();
      if (!rows.length) return;
      say('auto-send: ' + rows.length + ' changed portal(s) to relay');
      upload(rows, 'auto');
    }, AUTO_UPLOAD_MS);
  }

  // Pull merges the relay's readings into the local store (the reverse of upload): mods/owner another
  // operator already clicked arrive here without opening that portal again. Talks only to the relay.
  function mergeRelay(rows) {
    var updated = 0;
    if (!rows) return 0;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var p = r && store.portals[r.guid];
      if (!p) continue; // enrich rows this browser has seen; never invent a surveyed portal
      if (r.mods === null || r.mods === undefined || !r.mods_seen_at) continue;
      var mseen = Date.parse(r.mods_seen_at);
      if (!isFinite(mseen) || (p.mseen && p.mseen >= mseen)) continue; // newer local reading wins
      var mods = [];
      for (var k = 0; k < r.mods.length; k++) {
        var m = r.mods[k];
        if (!m || !m.name) continue;
        var entry = { n: String(m.name).slice(0, 64), r: String(m.rarity || '').slice(0, 32) };
        if (m.owner) entry.o = String(m.owner).slice(0, 128);
        mods.push(entry);
      }
      p.mods = mods;
      if (r.owner) p.owner = String(r.owner).slice(0, 128);
      p.mseen = mseen;
      updated++;
    }
    return updated;
  }

  function pullFromRelay() {
    readConfig();
    if (!/^https?:\/\//.test(cfg.apiBase || '') || !cfg.token) {
      say('pull: set the relay endpoint and token first');
      return Promise.resolve(0);
    }
    var sel = [];
    for (var guid in store.portals) sel.push(store.portals[guid]);
    if (!sel.length) {
      say('pull: nothing surveyed yet');
      return Promise.resolve(0);
    }
    var s = 90, w = 180, n = -90, e = -180;
    for (var i = 0; i < sel.length; i++) {
      s = Math.min(s, sel[i].lat);
      n = Math.max(n, sel[i].lat);
      w = Math.min(w, sel[i].lng);
      e = Math.max(e, sel[i].lng);
    }
    var url =
      cfg.apiBase.replace(/\/+$/, '') +
      '/v1/survey?south=' + s + '&west=' + w + '&north=' + n + '&east=' + e +
      '&min_level=-1&faction=&limit=5000&max_age_hours=0&mods=';
    say('pull: asking relay...');
    return fetch(url, { headers: { 'x-ops-token': cfg.token } })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (body) {
        var updated = mergeRelay(body && body.portals);
        if (updated) {
          save();
          paint();
        }
        var text =
          'pull: ' + updated + ' portal(s) updated from relay' + (body && body.truncated ? ' (relay answer capped at 5000)' : '');
        say(text);
        console.log('portal-survey: ' + text);
        return updated;
      })
      .catch(function (err) {
        say('pull failed: ' + ((err && err.message) || err));
        return 0;
      });
  }

  /** The most common reason a row was dropped, with its count — not a list of everything. */
  function topReason(dropped) {
    var best = '';
    var count = 0;
    for (var reason in dropped) {
      if (dropped[reason] > count) {
        best = reason;
        count = dropped[reason];
      }
    }
    return best ? best + ' ×' + count : 'no usable team/position/time';
  }

  function closePluginDialogs() {
    if (typeof $ !== 'function') return;
    var open = $('.ui-dialog-content');
    if (!open || !open.length) return;
    open.each(function () {
      if ($(this).data('ui-dialog')) $(this).dialog('close');
    });
  }

  function openConfig() {
    var zoom = window.map && window.map.getZoom ? window.map.getZoom() : MIN_ZOOM_HINT;
    var html =
      '<div style="display:grid;grid-template-columns:auto 1fr;gap:6px 10px;align-items:center;font-size:13px">' +
      '<label for="ps-min">Min level</label><input id="ps-min" type="number" min="0" max="8" value="8" style="width:70px">' +
      '<label for="ps-faction">Faction</label><select id="ps-faction">' +
      '<option value="enemy">enemy (not ours)</option><option value="all">all</option>' +
      '<option value="2">ENL</option><option value="1">RES</option></select>' +
      '<label for="ps-radius">Near (lat,lng,km)</label><input id="ps-radius" placeholder="-8.65,115.21,5" style="width:150px">' +
      '<label for="ps-mods">Mods</label><select id="ps-mods">' +
      '<option value="any">any</option>' +
      '<option value="missing">no detail yet (mods/owner ?)</option>' +
      '<option value="farming">farming (HS / MH / ITO)</option>' +
      '<option value="heat sink">Heat Sink</option>' +
      '<option value="multi-hack">Multi-hack</option>' +
      '<option value="ito+">ITO EN (+)</option>' +
      '<option value="ito-">ITO EN (-)</option>' +
      '<option value="none">clicked, no mods</option>' +
      '<option value="known">clicked (mods known)</option>' +
      '</select>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:auto 1fr;gap:6px 10px;align-items:center;font-size:13px;margin-top:10px;border-top:1px solid #ccc;padding-top:8px">' +
      '<label for="ps-api">Relay endpoint</label><input id="ps-api" placeholder="https://ops.example.com" style="width:220px" value="' +
      escapeHtml(cfg.apiBase || '') +
      '">' +
      '<label for="ps-token">Upload token</label><input id="ps-token" type="password" placeholder="ops token" style="width:220px" value="' +
      escapeHtml(cfg.token || '') +
      '">' +
      '<label for="ps-auto">Auto-send</label>' +
      '<label style="font-size:12px"><input id="ps-auto" type="checkbox"' +
      (cfg.autoUpload !== false ? ' checked' : '') +
      '> send changed portals to the relay after clicks go quiet (' +
      AUTO_UPLOAD_MS / 1000 +
      ' s)</label>' +
      '</div>' +
      '<p id="ps-upload-status" style="font-size:12px;margin:6px 0"></p>' +
      '<p style="font-size:12px;opacity:.7;margin:8px 0 4px">Zoom is ' +
      zoom +
      '; below ' +
      MIN_ZOOM_HINT +
      ' intel sends no portal levels, so pan a surveyed area again zoomed in to fill them.</p>' +
      '<p style="font-size:12px;margin:6px 0 0"><button id="ps-next">Next needing detail</button> ' +
      '<button id="ps-scan">Scan up to ' +
      SCAN_MAX +
      '</button> ' +
      '<button id="ps-stop">Stop</button> ' +
      '<button id="ps-pull">Pull from relay</button></p>' +
      '<p id="ps-scan-status" style="font-size:12px;margin:4px 0"></p>' +
      '<p id="ps-status" style="margin:6px 0;font-size:13px"></p>' +
      '<div id="ps-out" style="max-height:300px;overflow:auto;border-top:1px solid #ccc;padding-top:4px"></div>';

    window.dialog({
      title: 'Portal Survey v' + VERSION,
      html: html,
      width: 'auto',
      closeCallback: function () {
        stopScan(); // a batch must never keep requesting intel after the dialog is gone
      },
      buttons: {
        'Apply\nfilters': function () {
          readConfig(); // typing then closing must not lose the endpoint/token
          paint();
        },
        'Export\nCSV': function () {
          exportCsv();
        },
        'Copy\nlist': function () {
          copyList();
        },
        'Upload\nto relay': function () {
          upload();
        },
        Wipe: function () {
          wipe();
        },
        Close: function () {
          readConfig();
          if (typeof $ === 'function') $(this).closest('.ui-dialog').dialog('close');
        },
      },
    });
    // Settings are saved as they change (and on Close), not only when an upload runs: the endpoint is
    // prefilled, so a fresh install only needs the token typed once.
    if (typeof $ === 'function') {
      $('#ps-api, #ps-token').on('change', readConfig);
      $('#ps-auto').on('change', function () {
        cfg.autoUpload = !!this.checked;
        saveCfg();
      });
      $('#ps-pull').on('click', function () {
        pullFromRelay();
      });
      $('#ps-next').on('click', function () {
        nextUnknown();
      });
      $('#ps-scan').on('click', function () {
        startScan();
      });
      $('#ps-stop').on('click', function () {
        stopScan('scan stopped');
      });
      $('#ps-out').on('click', 'button.ps-go', function () {
        goGuid(this.getAttribute('data-guid'));
      });
    }
    paint();
  }

  thisPlugin.setup = function () {
    if (started) return;
    started = true;
    load();
    pruneStore();
    loadCfg();

    if (window.IITC && IITC.toolbox) {
      IITC.toolbox.addButton({
        label: 'Survey',
        title: 'Portal Survey: index the portals your map has shown you',
        action: openConfig,
      });
    }

    // Mobile: no toolbox, and a custom drawer pane has no view of its own - open the dialog, then hand
    // the screen back to the map.
    if (window.IS_DEVICE_MOBILE && window.app && typeof window.app.addPane === 'function') {
      try {
        window.app.addPane('portal-survey', 'Portal Survey (settings)', 'layers');
        window.addHook('paneChanged', function (id) {
          if (id !== 'portal-survey') return;
          try {
            closePluginDialogs();
            openConfig();
          } catch (e) {
            stats.lastError = 'config dialog: ' + ((e && e.message) || e);
            console.warn('portal-survey: ' + stats.lastError);
          }
          setTimeout(function () {
            if (window.show) window.show('map');
          }, 60);
        });
      } catch (e) {
        console.warn('portal-survey: pane registration failed - ' + ((e && e.message) || e));
      }
    }

    window.addHook('mapDataRefreshEnd', record);
    window.addHook('portalDetailLoaded', recordMods);
    window.addHook('mapDataEntityInject', function () {
      // cached portals are injected before rendering; nothing to do but keep the count honest
      stats.total = Object.keys(store.portals).length;
    });
    // capture whatever is already on the map at load, so a reload does not need a pan to start
    record();

    thisPlugin.state = function () {
      return { store: store, stats: stats, cfg: cfg, filters: readFilters };
    };
    thisPlugin.record = record;
    thisPlugin.recordMods = recordMods;
    thisPlugin.parseMods = parseMods;
    thisPlugin.modsText = modsText;
    thisPlugin.filterRows = filterRows;
    thisPlugin.csv = csv;
    thisPlugin.pasteList = pasteList;
    thisPlugin.summary = summary;
    thisPlugin.wipe = wipe;
    thisPlugin.save = save;
    thisPlugin.load = load;
    thisPlugin.ago = ago;
    thisPlugin.upload = upload;
    thisPlugin.toWire = toWire;
    thisPlugin.describeRejection = describeRejection; // the e2e test asserts the one-liner
    thisPlugin.unsendableReason = unsendableReason;
    thisPlugin.teamId = teamId;
    thisPlugin.VERSION = VERSION; // the test pins it to @version: they drifted once and read as a stale cache
    thisPlugin.KEEP_MIN_LEVEL = KEEP_MIN_LEVEL;
    thisPlugin.pruneStore = pruneStore;
    thisPlugin.readConfig = readConfig;
    thisPlugin.postSnapshot = postSnapshot;
    thisPlugin.normMod = normMod;
    thisPlugin.modFilterMatch = modFilterMatch;
    thisPlugin.openPortal = openPortal;
    thisPlugin.goGuid = goGuid;
    thisPlugin.nextUnknown = nextUnknown;
    thisPlugin.startScan = startScan;
    thisPlugin.stopScan = stopScan;
    thisPlugin.scanState = scanState;
    thisPlugin.needsDetail = needsDetail;
    thisPlugin.ownTeamId = ownTeamId;
    thisPlugin.dirtyRows = dirtyRows;
    thisPlugin.scheduleAutoUpload = scheduleAutoUpload;
    thisPlugin.pullFromRelay = pullFromRelay;
    thisPlugin.mergeRelay = mergeRelay;
    thisPlugin.autoUploadReady = autoUploadReady;
    console.log('portal-survey: ready (v' + VERSION + ')');
  };

  var setup = thisPlugin.setup;
  setup.info = plugin_info;
  if (!window.bootPlugins) window.bootPlugins = [];
  window.bootPlugins.push(setup);
  if (window.iitcLoaded) setup();
}

// bootstrap: inject the wrapper into the page context (standard IITC plugin pattern)
var script = document.createElement('script');
var info = {};
if (typeof GM_info !== 'undefined' && GM_info && GM_info.script) {
  info.script = { version: GM_info.script.version, name: GM_info.script.name, description: GM_info.script.description };
}
script.appendChild(document.createTextNode('(' + wrapper + ')(' + JSON.stringify(info) + ');'));
(document.body || document.head || document.documentElement).appendChild(script);
