// ==UserScript==
// @id             iitc-plugin-portal-sense
// @name           IITC plugin: Portal Sense
// @category       Misc
// @version        0.1.2
// @namespace      https://overwatch.web.id/plugins/
// @description    Nearby surveyed portals from the ops relay: sorts P8 around your location by distance with a bearing arrow and a walking-directions link. Read-only, adds no requests to intel.
// @match          https://intel.ingress.com/*
// @match          https://intel-x.ingress.com/*
// @grant          none
// ==/UserScript==

// Portal Sense - "which surveyed P8 is nearest to where I stand right now?"
//
// The rows come from the ops relay (/v1/survey), not from intel: Portal Survey already collected
// them, and this plugin only reads the area around the device (GPS, or map centre when GPS is
// unavailable). It never asks intel for portal details; Go opens a portal the way a click does.
//
// shortcut: distances are straight-line (haversine), not road routing; the Maps link covers walking
// directions. Upgrade to a routing service only if turn-by-turn inside IITC is ever wanted.
// Mod icons: le-jeu/ingress-items (CC BY-NC 4.0), served by the ops dashboard at /dashboard/mod-icons/.

function wrapper(plugin_info) {
  if (typeof window.plugin !== 'function') window.plugin = function () {};
  var thisPlugin = (window.plugin.portalSense = function () {});

  var VERSION = '0.1.2';
  var LS = 'plugin-portal-sense-settings';
  var LS_CACHE = 'plugin-portal-sense-cache'; // last relay answer, so a reopen paints instantly
  var CACHE_TTL_MS = 900000;
  var SURVEY_LS = 'plugin-portal-survey-settings'; // endpoint/token typed once in Portal Survey are reused
  var DEFAULT_API = 'https://overwatch.web.id';
  var DEFAULTS = { apiBase: DEFAULT_API, token: '', minLevel: 8, faction: '', mods: '', radiusKm: 3 };
  var MOVE_M = 200; // a new fetch needs this much movement...
  var EVERY_MS = 180000; // ...or this much time: survey snapshots move in hours, not seconds
  var LIMIT = 500;
  var TOP_MARKERS = 10;
  var ARROWS = ['\u2191', '\u2197', '\u2192', '\u2198', '\u2193', '\u2199', '\u2190', '\u2196'];
  var TEAM = { 0: 'NEU', 1: 'RES', 2: 'ENL', 3: 'MAC' };
  var MOD_NAMES = {
    farming: ['heat sink', 'multi-hack', 'ito en transmuter (+)', 'ito en transmuter (-)'],
    'heat sink': ['heat sink'],
    'multi-hack': ['multi-hack'],
    'ito+': ['ito en transmuter (+)'],
    'ito-': ['ito en transmuter (-)'],
  };
  var ICON_BASE = 'https://overwatch.web.id/dashboard/mod-icons/';
  var MOD_SLUGS = {
    'portal shield': 'portal_shield',
    'aegis shield': 'aegis_shield',
    'heat sink': 'heat_sink',
    'multi-hack': 'multi_hack',
    'multi hack': 'multi_hack',
    turret: 'turret',
    'force amp': 'force_amp',
    'link amp': 'link_amp',
    'softbank ultra link': 'softbank_ultra_link',
    'ito en transmuter (+)': 'ito_en_transmuter_plus',
    'ito en transmuter (-)': 'ito_en_transmuter_minus',
  };
  var MOD_ICON_KEYS = {};
  ('portal_shield_common portal_shield_rare portal_shield_very_rare aegis_shield_very_rare ' +
    'heat_sink_common heat_sink_rare heat_sink_very_rare multi_hack_common multi_hack_rare ' +
    'multi_hack_very_rare turret_rare force_amp_rare link_amp_rare link_amp_very_rare ' +
    'softbank_ultra_link_very_rare ito_en_transmuter_plus_very_rare ito_en_transmuter_minus_very_rare')
    .split(' ')
    .forEach(function (k) {
      MOD_ICON_KEYS[k] = true;
    });

  var cfg = Object.assign({}, DEFAULTS);
  var pos = null; // device position; null = use the map centre
  var posSource = '';
  var rows = [];
  var lastFetchAt = 0;
  var lastFetchPos = null;
  var fetchSeq = 0;
  var layer = null;
  var timer = null;
  var started = false;

  function now() {
    return Date.now();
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

  function bearingDeg(a, b) {
    var r = Math.PI / 180;
    var y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
    var x =
      Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function arrowFor(deg) {
    return ARROWS[Math.round(deg / 45) % 8];
  }

  function fmtDist(km) {
    return km < 1 ? Math.round(km * 1000) + ' m' : km.toFixed(1) + ' km';
  }

  function bboxFor(lat, lng, km) {
    var dLat = km / 111.32;
    var dLng = km / (111.32 * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
    return { south: lat - dLat, west: lng - dLng, north: lat + dLat, east: lng + dLng };
  }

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

  function modLabel(m) {
    var raw = String((m && m.name) || '');
    var name =
      raw.indexOf('_') !== -1 || raw === raw.toUpperCase()
        ? raw
            .toLowerCase()
            .replace(/_/g, ' ')
            .replace(/\b\w/g, function (c) {
              return c.toUpperCase();
            })
        : raw;
    var r = String((m && m.rarity) || '').trim().toUpperCase().replace(/ /g, '_');
    var short = r === 'COMMON' ? 'C' : r === 'RARE' ? 'R' : r === 'VERY_RARE' ? 'VR' : '';
    return short ? short + ' ' + name : name;
  }

  /** Icon key for a mod, or null when the set has no icon for that type/rarity (then the label shows). */
  function modIconKey(m) {
    var name = String((m && m.name) || '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
    var slug = MOD_SLUGS[name];
    if (!slug) return null;
    var key = slug + '_' + String((m && m.rarity) || '').trim().toLowerCase().replace(/\s+/g, '_');
    return MOD_ICON_KEYS[key] ? key : null;
  }

  function modsHtml(mods) {
    if (mods === null || mods === undefined) return '?';
    if (!mods.length) return 'none';
    var out = [];
    for (var i = 0; i < mods.length; i++) {
      var m = mods[i] || {};
      var label = modLabel(m);
      var tip = m.owner ? label + ' · ' + m.owner : label;
      var key = modIconKey(m);
      if (key) {
        out.push(
          '<img src="' + ICON_BASE + key + '.svg" alt="' + escapeHtml(label) + '" title="' + escapeHtml(tip) +
            '" style="width:18px;height:18px;vertical-align:middle;margin-right:2px" loading="lazy">'
        );
      } else {
        out.push('<span title="' + escapeHtml(tip) + '" style="font-size:11px">' + escapeHtml(label) + '</span>');
      }
    }
    return out.join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function mapsUrl(r) {
    return 'https://www.google.com/maps/dir/?api=1&destination=' + r.lat.toFixed(6) + ',' + r.lng.toFixed(6) + '&travelmode=walking';
  }

  // ---------------------------------------------------------------- config -----------------------
  function load() {
    try {
      var raw = window.localStorage.getItem(LS);
      if (raw) cfg = Object.assign({}, DEFAULTS, JSON.parse(raw));
      var sharedRaw = window.localStorage.getItem(SURVEY_LS);
      if (sharedRaw) {
        var shared = JSON.parse(sharedRaw);
        if (!cfg.token && shared && shared.token) cfg.token = shared.token;
        if ((!cfg.apiBase || cfg.apiBase === DEFAULT_API) && shared && shared.apiBase) cfg.apiBase = shared.apiBase;
      }
    } catch (e) {
      cfg = Object.assign({}, DEFAULTS);
    }
    if (!cfg.apiBase) cfg.apiBase = DEFAULT_API;
  }

  function save() {
    try {
      window.localStorage.setItem(LS, JSON.stringify(cfg));
    } catch (e) {
      /* settings are small; a full quota just means they are not persisted */
    }
  }

  function loadCache() {
    try {
      var raw = window.localStorage.getItem(LS_CACHE);
      if (!raw) return;
      var c = JSON.parse(raw);
      if (!c || !Array.isArray(c.rows) || !c.at || now() - c.at > CACHE_TTL_MS) return;
      rows = c.rows;
      lastFetchAt = c.at;
      lastFetchPos = c.pos && isFinite(c.pos.lat) && isFinite(c.pos.lng) ? { lat: c.pos.lat, lng: c.pos.lng } : null;
    } catch (e) {
      /* a corrupt cache is simply ignored */
    }
  }

  function saveCache() {
    try {
      window.localStorage.setItem(
        LS_CACHE,
        JSON.stringify({ at: lastFetchAt, pos: lastFetchPos, rows: rows.slice(0, 30) })
      );
    } catch (e) {
      /* cache is a convenience; never let it break the panel */
    }
  }

  function readConfig() {
    var get = function (id) {
      var el = document.getElementById(id);
      return el && el.value !== undefined ? String(el.value).trim() : null;
    };
    var api = get('pnsense-api');
    var token = get('pnsense-token');
    var min = get('pnsense-level');
    var faction = get('pnsense-faction');
    var mods = get('pnsense-mods');
    var radius = get('pnsense-radius');
    if (api !== null) cfg.apiBase = api || DEFAULT_API;
    if (token !== null) cfg.token = token;
    if (min !== null && isFinite(Number(min))) cfg.minLevel = Number(min);
    if (faction !== null) cfg.faction = faction === 'all' ? '' : faction;
    if (mods !== null) cfg.mods = mods === 'any' ? '' : mods;
    if (radius !== null && isFinite(Number(radius))) cfg.radiusKm = Number(radius);
    save();
    return cfg;
  }

  // ---------------------------------------------------------------- relay query ------------------
  function here() {
    if (pos) return pos;
    if (window.map && typeof window.map.getCenter === 'function') {
      var c = window.map.getCenter();
      if (c && isFinite(c.lat) && isFinite(c.lng)) return { lat: c.lat, lng: c.lng };
    }
    return null;
  }

  function nearbyUrl(p) {
    var bb = bboxFor(p.lat, p.lng, Number(cfg.radiusKm) || 3);
    var mods = MOD_NAMES[cfg.mods] || [];
    return (
      cfg.apiBase.replace(/\/+$/, '') +
      '/v1/survey?south=' + bb.south +
      '&west=' + bb.west +
      '&north=' + bb.north +
      '&east=' + bb.east +
      '&min_level=' + encodeURIComponent(cfg.minLevel) +
      '&faction=' + encodeURIComponent(cfg.faction || '') +
      '&limit=' + LIMIT +
      '&max_age_hours=24' +
      '&mods=' + encodeURIComponent(mods.join(','))
    );
  }

  function tooSoon(p, force) {
    if (force || !lastFetchAt || !lastFetchPos) return false;
    if (now() - lastFetchAt >= EVERY_MS) return false;
    return distanceKm(p, lastFetchPos) * 1000 < MOVE_M;
  }

  function applyRows(list, p) {
    var out = [];
    var max = Number(cfg.radiusKm) || 3;
    var want = MOD_NAMES[cfg.mods] || [];
    var minLv = Number(cfg.minLevel);
    for (var i = 0; i < (list || []).length; i++) {
      var r = list[i];
      if (!r || typeof r.lat !== 'number' || typeof r.lng !== 'number') continue;
      if (isFinite(minLv) && typeof r.level === 'number' && r.level < minLv) continue;
      if (want.length) {
        var hit = false;
        for (var k = 0; k < (r.mods || []).length; k++) {
          if (want.indexOf(normMod(r.mods[k] && r.mods[k].name)) !== -1) hit = true;
        }
        if (!hit) continue;
      }
      var d = distanceKm(p, r);
      if (d > max) continue;
      var br = bearingDeg(p, r);
      out.push({
        guid: r.guid,
        name: r.portal_name || '(unnamed)',
        lat: r.lat,
        lng: r.lng,
        level: r.level,
        team: r.team,
        mods: r.mods,
        owner: r.owner || '',
        distKm: d,
        bearing: br,
        arrow: arrowFor(br),
        ageSeconds: r.age_seconds,
      });
    }
    out.sort(function (a, b) {
      return a.distKm - b.distKm;
    });
    return out;
  }

  function scheduleNext() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      refresh(true);
    }, EVERY_MS);
  }

  function refresh(force) {
    var p = here();
    if (!p) return Promise.resolve(false);
    if (!cfg.token) {
      say('No token yet: fill it below (or once in Portal Survey).');
      return Promise.resolve(false);
    }
    if (typeof document !== 'undefined' && document.hidden) return Promise.resolve(false); // background tab
    if (tooSoon(p, force)) return Promise.resolve(false);
    var seq = ++fetchSeq;
    say('asking relay...');
    return fetch(nearbyUrl(p), { headers: { 'x-ops-token': cfg.token } })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (body) {
        if (seq !== fetchSeq) return false; // a newer request already won
        rows = applyRows(body && body.portals, p);
        lastFetchAt = now();
        lastFetchPos = { lat: p.lat, lng: p.lng };
        saveCache();
        drawLayer();
        paint();
        scheduleNext();
        return true;
      })
      .catch(function (err) {
        say('relay failed: ' + ((err && err.message) || err));
        return false;
      });
  }

  // ---------------------------------------------------------------- position ---------------------
  function locate() {
    var geo = window.navigator && window.navigator.geolocation;
    if (!geo || typeof geo.watchPosition !== 'function') {
      posSource = 'map centre (no GPS)';
      return refresh(true);
    }
    try {
      geo.watchPosition(
        function (posn) {
          var c = posn && posn.coords;
          if (!c || !isFinite(c.latitude) || !isFinite(c.longitude)) return;
          pos = { lat: c.latitude, lng: c.longitude };
          posSource = 'gps ±' + Math.round(c.accuracy || 0) + ' m';
          refresh(false);
        },
        function () {
          pos = null;
          posSource = 'map centre (GPS denied)';
          refresh(true);
        },
        { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 }
      );
    } catch (e) {
      pos = null;
      posSource = 'map centre (GPS error)';
      refresh(true);
    }
    return Promise.resolve(true);
  }

  // ---------------------------------------------------------------- UI ---------------------------
  function say(text) {
    thisPlugin.stats.status = text;
    var el = document.getElementById('pnsense-status');
    if (el) el.textContent = text;
    return text;
  }

  function openPortal(guid) {
    var r = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].guid === guid) r = rows[i];
    if (!r) return null;
    if (window.map && typeof window.map.setView === 'function') {
      var z = typeof window.map.getZoom === 'function' ? window.map.getZoom() : 16;
      window.map.setView([r.lat, r.lng], Math.max(z, 16));
    }
    var details = window.IITC && IITC.portal && IITC.portal.details;
    if (!details || typeof details.request !== 'function') return null;
    var fresh = typeof details.isFresh === 'function' ? details.isFresh(guid) : false;
    if (window.portals && window.portals[guid] && IITC.portal.display && typeof IITC.portal.display.renderDetails === 'function') {
      if (typeof IITC.portal.display.select === 'function') IITC.portal.display.select(guid, 'portal-sense');
      IITC.portal.display.renderDetails(guid);
    }
    if (!fresh) return details.request(guid);
    return Promise.resolve();
  }

  function listHtml() {
    if (!rows.length) return '<p style="font-size:12px;opacity:.7">No surveyed portals in range yet — widen the radius, or ask a relay operator to open (click) those portals once.</p>';
    var html = ['<table style="font-size:12px;border-collapse:collapse;width:100%">'];
    html.push('<tr><th style="text-align:right">Dist</th><th></th><th style="text-align:left">Portal</th><th>Faction</th><th>Lv</th><th style="text-align:left">Mods</th><th style="text-align:left">Owner</th><th></th></tr>');
    for (var i = 0; i < rows.length && i < 20; i++) {
      var r = rows[i];
      html.push(
        '<tr><td style="text-align:right;font-family:monospace;white-space:nowrap">' +
          fmtDist(r.distKm) +
          '</td><td style="font-size:14px">' +
          r.arrow +
          '</td><td style="text-align:left">' +
          escapeHtml(r.name) +
          '</td><td style="text-align:center">' +
          (TEAM[r.team] || r.team) +
          '</td><td style="text-align:center">' +
          (r.level < 0 ? '?' : r.level) +
          '</td><td style="text-align:left;max-width:160px">' +
          modsHtml(r.mods) +
          '</td><td style="text-align:left">' +
          escapeHtml(r.owner || '?') +
          '</td><td style="white-space:nowrap"><button class="pnsense-go" data-guid="' +
          escapeHtml(r.guid) +
          '">Go</button> <a href="' +
          mapsUrl(r) +
          '" target="_blank" rel="noreferrer">Maps</a></td></tr>'
      );
    }
    html.push('</table>');
    if (rows.length > 20) html.push('<p style="font-size:11px;opacity:.7">' + (rows.length - 20) + ' more in range</p>');
    return html.join('');
  }

  function paint() {
    var st = document.getElementById('pnsense-status');
    if (st && posSource) {
      var p = here();
      var head = p ? p.lat.toFixed(5) + ',' + p.lng.toFixed(5) + ' · ' + posSource : posSource;
      st.textContent = head + ' · ' + rows.length + ' in range · relay ' + (lastFetchAt ? ago(lastFetchAt) : 'never');
    }
    var out = document.getElementById('pnsense-out');
    if (out) out.innerHTML = listHtml();
  }

  function ago(ms) {
    if (!ms) return 'never';
    var s = Math.round((now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }

  function popupHtml(r) {
    return (
      '<b>' + escapeHtml(r.name) + '</b><br>' +
      fmtDist(r.distKm) + ' ' + r.arrow + ' · ' + (TEAM[r.team] || r.team) + ' P' + r.level + '<br>' +
      'Mods: ' + modsHtml(r.mods) + '<br>' +
      'Owner: ' + escapeHtml(r.owner || '?') + '<br>' +
      '<a href="' + mapsUrl(r) + '" target="_blank" rel="noreferrer">Maps (walking)</a>'
    );
  }

  function ensureLayer() {
    if (layer || !window.L || typeof window.L.layerGroup !== 'function') return layer;
    layer = window.L.layerGroup();
    if (typeof window.addLayerGroup === 'function') window.addLayerGroup('Portal Sense (nearby P8)', layer, false);
    return layer;
  }

  function drawLayer() {
    var lyr = ensureLayer();
    if (!lyr) return;
    if (typeof lyr.clearLayers === 'function') lyr.clearLayers();
    for (var i = 0; i < rows.length && i < TOP_MARKERS; i++) {
      var r = rows[i];
      if (!window.L || typeof window.L.circleMarker !== 'function') break;
      var marker = window.L.circleMarker([r.lat, r.lng], { radius: 8, color: '#f59e0b', weight: 2, fillOpacity: 0.85 });
      if (typeof marker.bindPopup === 'function') marker.bindPopup(popupHtml(r));
      if (typeof marker.addTo === 'function') marker.addTo(lyr);
      else if (typeof lyr.addLayer === 'function') lyr.addLayer(marker);
    }
    if (rows.length && window.layerChooser && typeof window.layerChooser.showLayer === 'function') {
      window.layerChooser.showLayer(lyr, true);
    }
  }

  function closePluginDialogs() {
    if (typeof $ !== 'function') return;
    var open = $('.ui-dialog-content');
    if (!open || !open.length) return;
    open.each(function () {
      if ($(this).data('ui-dialog')) $(this).dialog('close');
    });
  }

  function openPanel() {
    var html =
      '<div style="display:grid;grid-template-columns:auto 1fr auto 1fr;gap:6px 8px;align-items:center;font-size:12px">' +
      '<label for="pnsense-level">Min level</label><select id="pnsense-level">' +
      '<option value="8">P8</option><option value="7">P7</option><option value="6">P6</option></select>' +
      '<label for="pnsense-radius">Radius</label><select id="pnsense-radius">' +
      '<option value="1">1 km</option><option value="2">2 km</option><option value="3">3 km</option>' +
      '<option value="5">5 km</option><option value="10">10 km</option></select>' +
      '<label for="pnsense-faction">Faction</label><select id="pnsense-faction">' +
      '<option value="all">all</option><option value="res">RES</option><option value="enl">ENL</option>' +
      '<option value="mac">MAC</option><option value="none">neutral</option></select>' +
      '<label for="pnsense-mods">Mods</label><select id="pnsense-mods">' +
      '<option value="any">any</option><option value="farming">farming (HS / MH / ITO)</option>' +
      '<option value="heat sink">Heat Sink</option><option value="multi-hack">Multi-hack</option>' +
      '<option value="ito+">ITO EN (+)</option><option value="ito-">ITO EN (-)</option></select>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:auto 1fr;gap:6px 8px;align-items:center;font-size:12px;margin-top:8px;border-top:1px solid #ccc;padding-top:6px">' +
      '<label for="pnsense-api">Relay endpoint</label><input id="pnsense-api" value="' + escapeHtml(cfg.apiBase || '') + '" style="width:200px">' +
      '<label for="pnsense-token">Upload token</label><input id="pnsense-token" type="password" value="' + escapeHtml(cfg.token || '') + '" style="width:200px">' +
      '</div>' +
      '<p style="font-size:12px;margin:6px 0 0"><button id="pnsense-refresh">Refresh</button> ' +
      '<button id="pnsense-locate">Use my location</button></p>' +
      '<p id="pnsense-status" style="font-size:12px;margin:4px 0"></p>' +
      '<div id="pnsense-out" style="max-height:300px;overflow:auto;border-top:1px solid #ccc;padding-top:4px"></div>';

    window.dialog({
      title: 'Portal Sense v' + VERSION,
      html: html,
      width: 'auto',
      buttons: {
        'Apply': function () {
          readConfig();
          refresh(true);
        },
        Close: function () {
          readConfig();
          if (typeof $ === 'function') $(this).closest('.ui-dialog').dialog('close');
        },
      },
    });

    // reflect the saved config back into the freshly built controls
    var setVal = function (id, value) {
      var el = document.getElementById(id);
      if (el) el.value = value;
    };
    setVal('pnsense-level', String(cfg.minLevel));
    setVal('pnsense-radius', String(cfg.radiusKm));
    setVal('pnsense-faction', cfg.faction || 'all');
    setVal('pnsense-mods', cfg.mods || 'any');

    if (typeof $ === 'function') {
      $('#pnsense-refresh').on('click', function () {
        readConfig();
        refresh(true);
      });
      $('#pnsense-locate').on('click', function () {
        locate();
        refresh(true);
      });
      $('#pnsense-out').on('click', 'button.pnsense-go', function () {
        openPortal(this.getAttribute('data-guid'));
      });
    }
    paint();
  }

  // ---------------------------------------------------------------- setup ------------------------
  thisPlugin.stats = { status: '' };

  thisPlugin.setup = function () {
    if (started) return;
    started = true;
    load();
    loadCache();
    ensureLayer();

    if (window.IITC && IITC.toolbox) {
      IITC.toolbox.addButton({
        label: 'Sense',
        title: 'Portal Sense: nearest surveyed P8 around you',
        action: openPanel,
      });
    }

    if (window.IS_DEVICE_MOBILE && window.app && typeof window.app.addPane === 'function') {
      try {
        window.app.addPane('portal-sense', 'Portal Sense · nearby P8', 'layers');
        window.addHook('paneChanged', function (id) {
          if (id !== 'portal-sense') return;
          try {
            closePluginDialogs();
            openPanel();
          } catch (e) {
            thisPlugin.stats.status = 'panel error: ' + ((e && e.message) || e);
          }
          setTimeout(function () {
            if (window.show) window.show('map');
          }, 60);
        });
      } catch (e) {
        console.warn('portal-sense: pane registration failed - ' + ((e && e.message) || e));
      }
    }

    locate();
    if (document && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) refresh(false); // catch up once the phone comes back to the map
      });
    }
    // open the panel once the map is up, so an operator sees the nearest row without hunting menus
    setTimeout(openPanel, 900);
  };

  thisPlugin.state = function () {
    return { rows: rows, pos: pos, posSource: posSource, cfg: cfg, lastFetchAt: lastFetchAt };
  };
  thisPlugin.refresh = refresh;
  thisPlugin.locate = locate;
  thisPlugin.applyRows = applyRows;
  thisPlugin.nearbyUrl = nearbyUrl;
  thisPlugin.openPortal = openPortal;
  thisPlugin.openPanel = openPanel;
  thisPlugin.readConfig = readConfig;
  thisPlugin.distanceKm = distanceKm;
  thisPlugin.bearingDeg = bearingDeg;
  thisPlugin.arrowFor = arrowFor;
  thisPlugin.bboxFor = bboxFor;
  thisPlugin.fmtDist = fmtDist;
  thisPlugin.mapsUrl = mapsUrl;
  thisPlugin.modsHtml = modsHtml;
  thisPlugin.loadCache = loadCache;
  thisPlugin.saveCache = saveCache;
  thisPlugin.modIconKey = modIconKey;
  thisPlugin.VERSION = VERSION;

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
