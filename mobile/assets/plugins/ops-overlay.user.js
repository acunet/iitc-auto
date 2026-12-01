// ==UserScript==
// @id             iitc-plugin-ops-overlay
// @name           IITC plugin: Ops Overlay
// @category       Misc
// @version        0.5.0
// @namespace      https://github.com/acunet/iitc-plugins-enl
// @description    Draw what the ops backend knows onto the map: where the threat faction's XMP attacks reach, battle-beacon countdowns, and portals with recent tandem (bag-account) patterns.
// @match          https://intel.ingress.com/*
// @match          https://intel-x.ingress.com/*
// @grant          none
// ==/UserScript==

// Ops Overlay — read-only map layer fed by iitc-ops-server (GET /v1/overlay).
// No requests to intel.ingress.com; the only traffic is to your own backend. Nothing is fetched until
// an endpoint and token are configured.

function wrapper(plugin_info) {
  if (typeof window.plugin !== 'function') window.plugin = function () {};
  var thisPlugin = (window.plugin.opsOverlay = function () {});

  var VERSION = '0.5.0';
  var LS_KEY = 'plugin-ops-overlay-settings';
  var LAYER_NAME = 'Ops Overlay';
  var started = false;

  var DEFAULTS = {
    enabled: true,
    apiBase: 'https://ops.example.com',
    token: '',
    refreshSeconds: 60,
    sinceMinutes: 60, // how far back the backend looks for beacons and tandem hits
    minHits: 3, // a single 30 s coincidence is not a badge
    showBeacons: false, // nothing reports beacons any more (tactical-relay is COMM-only)
    showTandem: true,
    showTargets: true,
    showActivity: true, // dot per portal with recent activity
    showPressure: true, // one circle per ~1.1 km cell, coloured by the dominant faction
    showCoverage: true, // XMP reach of the threat faction's attacks: where a portal does not survive
    coverageSinceMinutes: 1440, // a day: an hour of one city at 168 m resolution is a handful of blobs
    threatFaction: 'res', // res | enl | both — whose attacks are the threat
    reachMeters: 168, // L8 XMP reach; every circle in that layer is this number plus the patch spread
    showReach: true, // the dotted ring one more reach out: a portal outside it was out of range
    agents: '', // comma-separated allow-list; empty = every agent the relays ever saw
    showSurvey: false, // surveyed portals from /v1/survey: who holds the L8 here, and how old that is
    surveyMinLevel: 8, // the tactical question is "their L8"; 0 shows everything surveyed
    surveyFaction: 'enemy', // enemy | enl | res | all — whose portals to draw
    surveyEverySeconds: 180, // a survey snapshot moves in hours, not minutes: polling it like COMM wastes tokens
    surveyMaxAgeHours: 72, // older rows are drawn hollow: a week-old L8 may already be gone
    targetColor: '#4fc3f7',
    beaconColor: '#ff5c5c',
    tandemColor: '#ffb020',
  };

  // ------------------------------------------------------------------ pure (unit-tested) ---

  function loadSettings() {
    var cfg = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      var saved = JSON.parse(window.localStorage.getItem(LS_KEY) || '{}');
      for (var k in saved) if (saved.hasOwnProperty(k)) cfg[k] = saved[k];
    } catch (e) {
      /* corrupt storage must not break the plugin */
    }
    return cfg;
  }

  function mmss(ms) {
    if (ms == null || isNaN(ms)) return '';
    var s = Math.round(ms / 1000);
    if (s <= 0) return 'DUE';
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  function bboxOf(bounds) {
    // Leaflet's getBounds() gives west/south/east/north; the API wants minLng,minLat,maxLng,maxLat.
    return [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]
      .map(function (v) {
        return Number(v).toFixed(6);
      })
      .join(',');
  }

  function labelHtml(text, color) {
    return (
      '<span style="display:inline-block;padding:1px 4px;border:1px solid ' + color + ';border-radius:3px;' +
      'background:rgba(0,0,0,.65);color:' + color + ';font:11px/1.3 sans-serif;white-space:nowrap">' + text + '</span>'
    );
  }

  var TEAM_COLORS = { ENLIGHTENED: '#4caf50', RESISTANCE: '#2196f3' };

  function teamColor(team) {
    return TEAM_COLORS[team] || '#9e9e9e';
  }

  var THREAT_FACTIONS = [
    ['res', 'Resistance'],
    ['enl', 'Enlightened'],
    ['both', 'both sides'],
  ];

  var SURVEY_FACTIONS = [
    ['enemy', 'theirs (RES/MAC)'],
    ['all', 'everyone'],
    ['enl', 'ENL'],
    ['res', 'RES'],
  ];

  function surveyFactionOptions(current) {
    var out = '';
    for (var i = 0; i < SURVEY_FACTIONS.length; i++) {
      out +=
        '<option value="' + SURVEY_FACTIONS[i][0] + '"' +
        (String(current) === SURVEY_FACTIONS[i][0] ? ' selected' : '') +
        '>' + SURVEY_FACTIONS[i][1] + '</option>';
    }
    return out;
  }

  function factionOptions(current) {
    var out = '';
    for (var i = 0; i < THREAT_FACTIONS.length; i++) {
      out +=
        '<option value="' + THREAT_FACTIONS[i][0] + '"' +
        (String(current) === THREAT_FACTIONS[i][0] ? ' selected' : '') +
        '>' + THREAT_FACTIONS[i][1] + '</option>';
    }
    return out;
  }

  function dotHtml(color) {
    return (
      '<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:' + color +
      ';border:1px solid rgba(0,0,0,.7)"></span>'
    );
  }

  function ago(then, now) {
    var s = Math.round((now - then) / 1000);
    if (isNaN(s)) return '';
    if (s < 90) return s + 's ago';
    if (s < 5400) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // --------------------------------------------------------------------------- survey layer ---
  // A surveyed portal is a statement about the past, so the marker says how old it is and a stale row is
  // drawn hollow. Team id in the survey table: 0 none, 1 RES, 2 ENL, 3 machina.
  var SURVEY_TEAMS = { 0: '#9e9e9e', 1: '#2196f3', 2: '#4caf50', 3: '#ff5c5c' };

  function surveyLabel(row) {
    var lv = Number(row.level);
    return (lv >= 0 ? 'L' + lv : 'L?') + (String(row.team) === '2' ? '' : '');
  }

  function surveyStyle(row, cfg) {
    // a timestamp slightly ahead of the server is normal (clock drift); a real future date is not, and
    // it must not make a row look "infinitely fresh", so the age is compared on its absolute value
    var ageHours = Math.abs(Number(row.age_seconds) || 0) / 3600;
    var maxAge = Number(cfg.surveyMaxAgeHours || 72);
    var stale = ageHours > maxAge;
    return {
      color: SURVEY_TEAMS[Number(row.team)] || '#9e9e9e',
      stale: stale,
      ageHours: ageHours,
      // hollow when stale: the fill IS the "this is still true" signal, so its absence has to be visible
      fill: !stale,
      fillOpacity: stale ? 0.15 : 0.45,
    };
  }

  // ------------------------------------------------------------------------------- setup ---

  thisPlugin.setup = function () {
    if (started) return; // bootPlugins + iitcLoaded can both fire
    started = true;

    var cfg = loadSettings();
    var stats = { fetches: 0, fail: 0, renders: 0, skipped: 0, notModified: 0, lastError: '', lastOk: 0, targets: 0, tandem: 0, activity: 0, pressure: 0, coverage: 0, coverageTotal: 0, beacons: 0, relaysAlive: 0, relaysSeen: 0 };
    var markers = []; // {marker, target, name} for countdown updates
    var lastBody = null; // last good payload, so a map refresh can re-anchor without another poll
    var lastDigest = null; // payload identity, so an unchanged poll does not rebuild every marker
    var refreshTimer = null;
    var lastEtag = '';

    var layer = L.layerGroup();
    window.layerChooser.addOverlay(layer, LAYER_NAME);

    // Its own overlay: a survey is a static snapshot, so the user toggles it independently of the
    // live COMM layers. Registered off, revealed after the first successful load.
    var surveyLayer = L.layerGroup();
    window.layerChooser.addOverlay(surveyLayer, 'Portal Survey (backend)', { default: false });
    var surveyTimer = null;
    var surveyLoaded = false;
    var surveyDigest = '';
    var lastSurveyBody = null;

    function send(path) {
      var headers = { 'X-Ops-Token': cfg.token };
      // `cache: 'no-store'` stops the browser from revalidating on its own, so the ETag is sent by hand:
      // an unchanged poll then costs headers instead of the whole payload.
      if (lastEtag) headers['If-None-Match'] = lastEtag;
      return fetch(String(cfg.apiBase).replace(/\/+$/, '') + path, {
        headers: headers,
        credentials: 'omit',
        cache: 'no-store',
      }).then(function (res) {
        if (res.status === 304) return { notModified: true };
        if (!res.ok) throw new Error('HTTP ' + res.status);
        lastEtag = (res.headers && res.headers.get && res.headers.get('ETag')) || '';
        return res.json().then(function (body) {
          return { body: body };
        });
      });
    }

    function clear() {
      layer.clearLayers();
      markers = [];
    }

    // watch rows only carry a portal name; the map is where the coordinates live
    function portalByName() {
      var out = {};
      var portals = window.portals || {};
      for (var guid in portals) {
        if (!portals.hasOwnProperty(guid)) continue;
        var data = portals[guid] && portals[guid].options && portals[guid].options.data;
        if (data && data.title) out[data.title] = portals[guid];
      }
      return out;
    }

    function popup(lines) {
      return lines.filter(Boolean).map(esc).join('<br>');
    }

    function render(body) {
      lastBody = body;
      clear();
      // relay liveness: 15 min of silence reads as down, because a relay beats every 5 min
      var relays = (body && body.relays) || [];
      stats.relaysSeen = relays.length;
      stats.relaysAlive = relays.filter(function (r) {
        return Number(r.silent_seconds) <= 900;
      }).length;
      stats.targets = 0;
      stats.tandem = 0;
      stats.activity = 0;
      stats.pressure = 0;
      stats.coverage = 0;
      stats.coverageTotal = 0;
      stats.beacons = 0;
      var nowMs = Date.now();

      var pressure = (body && body.pressure) || [];
      if (cfg.showPressure) {
        // Intensity is relative to the busiest cell on screen: a fixed 15% fill made every cell an
        // identical faint ring, which read as "no heat map at all".
        var maxTotal = 1;
        for (var m = 0; m < pressure.length; m++) maxTotal = Math.max(maxTotal, Number(pressure[m].total) || 0);
        for (var c = 0; c < pressure.length; c++) {
          var cell = pressure[c];
          if (cell.lat == null || cell.lng == null) continue;
          var heat = Math.min(1, Math.sqrt((Number(cell.total) || 0) / maxTotal)); // sqrt: area, not radius, tracks the count
          var radius = 150 + 900 * heat;
          var colour = teamColor(cell.dominant);
          // a soft halo under a brighter core: two overlapping fills read as a heat blob, one flat
          // circle reads as a drawn ring
          L.circle([cell.lat, cell.lng], {
            radius: radius * 1.7,
            stroke: false,
            fillColor: colour,
            fillOpacity: 0.08 + 0.22 * heat,
            interactive: false,
          }).addTo(layer);
          L.circle([cell.lat, cell.lng], {
            radius: radius,
            stroke: false,
            fillColor: colour,
            fillOpacity: 0.18 + 0.5 * heat,
            interactive: true,
          })
            .addTo(layer)
            .bindPopup(popup(['pressure: ' + (cell.dominant || 'NEUTRAL'), 'ENL ' + (cell.enl || 0) + ' · RES ' + (cell.res || 0), 'total actions ' + (cell.total || 0)]));
          stats.pressure++;
        }
      }

      var coverage = (body && body.coverage) || [];
      var reach = Math.max(10, Number(cfg.reachMeters) || 168);
      // the backend returns the busiest patches up to a cap: without this the ones it dropped would
      // read as clear ground, which is the one mistake this layer must not make
      stats.coverageTotal = coverage.length ? Number(coverage[0].total) || coverage.length : 0;
      if (cfg.showCoverage) {
        var patchMax = 1;
        for (var q = 0; q < coverage.length; q++) patchMax = Math.max(patchMax, Number(coverage[q].hits) || 0);
        for (var k = 0; k < coverage.length; k++) {
          var patch = coverage[k];
          if (patch.lat == null || patch.lng == null) continue;
          // The patch centre is the mean of the attacks in its ~165 m cell and spread_m is how far the
          // furthest one sits from it, so reach + spread contains every hit the backend saw. A coarser
          // grid would widen this circle instead of quietly under-reporting where they were.
          var hitRadius = reach + (Number(patch.spread_m) || 0);
          var patchHeat = Math.min(1, Math.sqrt((Number(patch.hits) || 0) / patchMax));
          var patchColour = teamColor(patch.team);
          if (cfg.showReach) {
            // inside this ring a portal can still be shot from a spot the data saw them fire from
            L.circle([patch.lat, patch.lng], {
              radius: hitRadius + reach,
              color: patchColour,
              weight: 1,
              dashArray: '4,6',
              fill: false,
              opacity: 0.6,
              interactive: false,
            }).addTo(layer);
          }
          L.circle([patch.lat, patch.lng], {
            radius: hitRadius,
            stroke: false,
            fillColor: patchColour,
            fillOpacity: 0.12 + 0.35 * patchHeat,
            interactive: true,
          })
            .addTo(layer)
            .bindPopup(
              popup([
                (patch.team === 'RESISTANCE' ? 'RES' : patch.team === 'ENLIGHTENED' ? 'ENL' : '?') +
                  ' attacks · ' + (Number(patch.hits) || 0) + ' in ' + cfg.coverageSinceMinutes + ' min',
                (Number(patch.agents) || 0) + (Number(patch.agents) === 1 ? ' agent' : ' agents') +
                  ' · last ' + ago(Date.parse(patch.last_at), nowMs),
                'fired from within ' + Math.round(hitRadius) + ' m · out of range beyond ' +
                  Math.round(hitRadius + reach) + ' m',
              ])
            );
          stats.coverage++;
        }
      }

      var activity = (body && body.activity) || [];
      if (cfg.showActivity) {
        for (var a = 0; a < activity.length; a++) {
          var ev = activity[a];
          if (ev.lat == null || ev.lng == null) continue;
          var when = Date.parse(ev.recorded_at);
          L.marker([ev.lat, ev.lng], {
            icon: L.divIcon({ className: 'ops-overlay-dot', html: dotHtml(teamColor(ev.team)), iconSize: null }),
            interactive: true,
            keyboard: false,
          })
            .addTo(layer)
            .bindPopup(popup([ev.portal_name, String(ev.action_type || '').toUpperCase() + ' — ' + (ev.agent_name || '?'), ago(when, nowMs) + (isNaN(when) ? '' : ' · ' + new Date(when).toLocaleTimeString())]));
          stats.activity++;
        }
      }

      var targets = (body && body.targets) || [];
      if (cfg.showTargets) {
        var byName = portalByName();
        for (var t = 0; t < targets.length; t++) {
          var tgt = targets[t];
          var pm = byName[tgt.match_name];
          if (!pm) continue; // the watch name is not on screen: nothing to anchor a marker to
          var ll = pm.getLatLng();
          var tm = L.marker([ll.lat, ll.lng], {
            icon: L.divIcon({ className: 'ops-overlay-icon', html: labelHtml('◎ ' + tgt.ops_name, cfg.targetColor), iconSize: null }),
            interactive: true,
            keyboard: false,
          }).addTo(layer);
          tm.bindPopup(popup([tgt.match_name, 'ops: ' + tgt.ops_name, (tgt.action_types || []).join(', ') || 'all actions']));
          stats.targets++;
        }
      }

      var beacons = (body && body.beacons) || [];
      if (cfg.showBeacons) {
        for (var i = 0; i < beacons.length; i++) {
          var b = beacons[i];
          if (b.lat == null || b.lng == null) continue;
          var target = b.seconds_left == null ? null : Date.now() + b.seconds_left * 1000;
          var marker = L.marker([b.lat, b.lng], {
            icon: L.divIcon({ className: 'ops-overlay-icon', html: labelHtml('BB ' + (target ? mmss(target - Date.now()) : '?'), cfg.beaconColor), iconSize: null }),
            interactive: true,
            keyboard: false,
          }).addTo(layer);
          marker.bindPopup(popup([b.portal_name || b.portal_guid, b.cluster_name, b.next_checkpoint && 'checkpoint ' + b.next_checkpoint]));
          markers.push({ marker: marker, target: target });
          stats.beacons++;
        }
      }

      var tandem = (body && body.tandem_portals) || [];
      if (cfg.showTandem) {
        for (var j = 0; j < tandem.length; j++) {
          var p = tandem[j];
          if (p.lat == null || p.lng == null) continue;
          var badge = L.marker([p.lat, p.lng], {
            icon: L.divIcon({ className: 'ops-overlay-icon', html: labelHtml('⚡' + p.hits, cfg.tandemColor), iconSize: null }),
            interactive: true,
            keyboard: false,
          }).addTo(layer);
          badge.bindPopup(popup([p.portal_name, (p.pairs || []).join(', '), 'tandem hits: ' + p.hits, p.last_seen && 'last ' + p.last_seen]));
          stats.tandem++;
        }
      }
    }

    // ------------------------------------------------------------- survey (own poll) ---
    // The survey answers a different question from the COMM layers ("who holds the L8 here"), it moves
    // in hours instead of minutes, and it must survive a map move without another request. Hence its
    // own layer, its own two-minute poll, and a redraw from the cached body on mapDataRefreshEnd.
    function renderSurvey(body) {
      lastSurveyBody = body;
      surveyLayer.clearLayers();
      var rows = (body && body.portals) || [];
      var nowMs = Date.now();
      stats.survey = 0;
      stats.surveyStale = 0;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (row.lat == null || row.lng == null) continue;
        var style = surveyStyle(row, cfg);
        var stale = style.stale;
        if (stale) stats.surveyStale++;
        L.circleMarker([row.lat, row.lng], {
          radius: 4 + Math.max(0, Number(row.level) || 0) * 0.9,
          color: style.color,
          weight: stale ? 1 : 2,
          opacity: stale ? 0.55 : 0.95,
          fillColor: style.color,
          fillOpacity: style.fillOpacity,
          className: 'ops-survey-marker',
        })
          .addTo(surveyLayer)
          .bindPopup(
            popup([
              row.portal_name || row.guid,
              (Number(row.level) >= 0 ? 'L' + row.level : 'level not surveyed') + ' · ' +
                ({ 0: 'neutral', 1: 'RES', 2: 'ENL', 3: 'MACHINA' }[Number(row.team)] || '?'),
              'links ' + (row.links == null ? '?' : row.links) + (row.health == null ? '' : ' · hp ' + row.health + '%'),
              'surveyed ' + ago(nowMs - Math.abs(Number(row.age_seconds) || 0) * 1000, nowMs) +
                (stale ? ' — drawn hollow, may be gone' : ''),
              row.uploaded_by ? 'by ' + row.uploaded_by : null,
            ])
          );
        stats.survey++;
      }
      stats.surveyTotal = rows.length;
      stats.surveyTruncated = !!(body && body.truncated);
    }

    function loadSurvey(force) {
      if (surveyTimer) {
        clearTimeout(surveyTimer);
        surveyTimer = null;
      }
      var every = Math.max(30, Number(cfg.surveyEverySeconds) || 180) * 1000;
      if (!cfg.enabled || !cfg.apiBase || !cfg.token || !cfg.showSurvey) {
        surveyLayer.clearLayers();
        lastSurveyBody = null;
        stats.survey = 0;
        surveyTimer = setTimeout(function () {
          loadSurvey();
        }, 5000); // waiting for config: retry slowly, never spin
        return;
      }
      var bounds = window.map.getBounds();
      var query =
        '/v1/survey?south=' + bounds.getSouth().toFixed(6) +
        '&west=' + bounds.getWest().toFixed(6) +
        '&north=' + bounds.getNorth().toFixed(6) +
        '&east=' + bounds.getEast().toFixed(6) +
        '&min_level=' + encodeURIComponent(cfg.surveyMinLevel) +
        '&faction=' + encodeURIComponent(cfg.surveyFaction || 'enemy') +
        '&limit=2000';
      stats.surveyFetches = (stats.surveyFetches || 0) + 1;
      send(query)
        .then(function (result) {
          if (result.notModified) return;
          var body = result.body;
          var digest = JSON.stringify((body && body.portals) || []);
          if (digest !== surveyDigest || force) {
            renderSurvey(body);
            surveyDigest = digest;
          }
          stats.lastSurveyError = '';
          // A load that came back with nothing must not leave an empty overlay switched on and
          // unexplained: only reveal the layer once there is something to see, and say so otherwise.
          if (stats.survey > 0 && !surveyLoaded) {
            surveyLoaded = true;
            window.layerChooser.showLayer(surveyLayer, true);
          } else if (stats.survey === 0 && surveyLoaded) {
            stats.lastSurveyError = 'no surveyed portals in this view (survey an area first, then zoom here)';
          }
        })
        .catch(function (err) {
          stats.lastSurveyError = String((err && err.message) || err);
          console.warn('ops-overlay: survey fetch failed — ' + stats.lastSurveyError);
        })
        .then(function () {
          surveyTimer = setTimeout(function () {
            loadSurvey();
          }, every);
        });
    }

    function tick() {
      for (var i = 0; i < markers.length; i++) {
        var m = markers[i];
        if (m.target == null) continue;
        m.marker.setIcon(
          L.divIcon({ className: 'ops-overlay-icon', html: labelHtml('BB ' + mmss(m.target - Date.now()), cfg.beaconColor), iconSize: null })
        );
      }
    }

    function refresh() {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (cfg.enabled && cfg.apiBase && cfg.token) {
        var bounds = window.map.getBounds();
        var query =
          '/v1/overlay?bbox=' + bboxOf(bounds) + '&since=' + cfg.sinceMinutes + '&min_hits=' + cfg.minHits +
            '&agents=' + encodeURIComponent(cfg.agents || '') +
            // the coverage layer reads its own window and threat faction, always explicit
            '&coverage_since=' + Math.max(15, Number(cfg.coverageSinceMinutes) || 1440) +
            '&faction=' + encodeURIComponent(cfg.threatFaction || 'res');
        stats.fetches++;
        send(query)
          .then(function (result) {
            if (result.notModified) {
              stats.notModified++;
              stats.lastOk = Date.now();
              stats.lastError = '';
              return;
            }
            var body = result.body;
            // Rebuilding markers is the expensive part on a phone. The backend caches its payload, so
            // an unchanged poll comes back byte-identical: skip the redraw instead of flickering.
            var digest = JSON.stringify([body.targets, body.activity, body.pressure, body.coverage, body.beacons, body.tandem_portals]);
            if (digest !== lastDigest) {
              render(body);
              lastDigest = digest;
              stats.renders++;
            } else {
              lastBody = body;
              stats.skipped++;
            }
            stats.lastOk = Date.now();
            stats.lastError = '';
          })
          .catch(function (err) {
            // keep the last good markers on screen: a failed poll must not blank the map
            stats.fail++;
            stats.lastError = String((err && err.message) || err);
            console.warn('ops-overlay: refresh failed — ' + stats.lastError);
          })
          .then(function () {
            refreshTimer = setTimeout(refresh, Math.max(5, cfg.refreshSeconds) * 1000);
          });
      } else {
        refreshTimer = setTimeout(refresh, 5000); // waiting for config, do not spin
      }
    }

    setInterval(tick, 1000); // the layer holds a handful of labels; one tick per second is cheap
    window.addHook('mapDataRefreshEnd', function () {
      // a map refresh usually means new portals: re-anchor the target markers from the payload we
      // already have instead of spending another request
      if (lastBody) render(lastBody);
      else if (cfg.enabled && cfg.token) refresh();
      // the survey is drawn from absolute coordinates, so a map move only needs a redraw, not a poll
      if (lastSurveyBody) renderSurvey(lastSurveyBody);
    });
    refresh();
    loadSurvey();

    // ------------------------------------------------------------------ UI ---

    function statusHtml() {
      var rows = [
        ['Endpoint', cfg.apiBase || '(empty)'],
        ['Token', cfg.token ? 'set' : 'EMPTY — nothing is fetched'],
        ['Layer', LAYER_NAME],
        ['Markers', stats.targets + ' target / ' + stats.tandem + ' tandem / ' + stats.activity + ' dot / ' +
          stats.pressure + ' cell / ' + stats.coverage + ' attack patch / ' + stats.beacons + ' beacon'],
        [
          'Coverage',
          'threat ' + String(cfg.threatFaction || 'res').toUpperCase() + ' · ' + cfg.coverageSinceMinutes +
            ' min · XMP reach ' + cfg.reachMeters + ' m' + (cfg.showCoverage ? '' : ' (hidden)') +
            (stats.coverageTotal > stats.coverage
              ? ' · showing the busiest ' + stats.coverage + ' of ' + stats.coverageTotal +
                ' patches: the rest are off the map, so zoom in before trusting a gap'
              : ''),
        ],
        ['Agents', cfg.agents ? cfg.agents : 'all (no filter)'],
        [
          'Survey',
          !cfg.showSurvey
            ? 'hidden'
            : (stats.survey || 0) + ' circled (' + (stats.surveyStale || 0) + ' stale)' +
              (stats.surveyTruncated ? ' · truncated: zoom in to see the rest' : '') +
              (stats.lastSurveyError ? ' · ' + stats.lastSurveyError : ''),
        ],
        [
          'Relays',
          stats.relaysSeen
            ? stats.relaysAlive + ' alive / ' + stats.relaysSeen + ' in 30m' +
              (stats.relaysAlive < stats.relaysSeen ? ' — a silent relay means holes in the data' : '')
            : 'no heartbeat yet (needs relay 0.2.0+)',
        ],
        ['Polls', stats.fetches + ' (failed ' + stats.fail + ', 304 x' + stats.notModified + ')'],
        ['Last ok', stats.lastOk ? new Date(stats.lastOk).toLocaleTimeString() : '—'],
        ['Last error', stats.lastError || '—'],
      ];
      var html = '<table style="width:100%">';
      for (var i = 0; i < rows.length; i++) {
        html += '<tr><th style="text-align:left">' + rows[i][0] + '</th><td>' + esc(rows[i][1]) + '</td></tr>';
      }
      return html + '</table>';
    }

  // A pane switch replaces the whole screen, but a jQuery UI dialog is not tied to a pane: without
  // this the previous plugin's config stays on top and the new pane looks empty/ignored.
  function closePluginDialogs() {
    if (typeof $ !== 'function') return;
    var open = $('.ui-dialog-content');
    if (!open || !open.length) return;
    open.each(function () {
      if ($(this).data('ui-dialog')) $(this).dialog('close');
    });
  }

    function openConfig() {
      var width = window.IS_DEVICE_MOBILE ? 360 : 480;
      var html =
        '<div style="max-width:' + width + 'px">' +
        statusHtml() +
        '<p><b>Endpoint</b><br><input id="opl-api" style="width:100%" value="' + esc(cfg.apiBase) + '"></p>' +
        '<p><b>X-Ops-Token</b><br><input id="opl-token" style="width:100%" type="password" value="' + esc(cfg.token) + '"></p>' +
        '<p><b>Refresh seconds</b> <input id="opl-refresh" size="3" value="' + esc(cfg.refreshSeconds) + '"> ' +
        '<b>Lookback min</b> <input id="opl-since" size="3" value="' + esc(cfg.sinceMinutes) + '"> ' +
        '<b>Min hits</b> <input id="opl-hits" size="2" value="' + esc(cfg.minHits) + '"></p>' +
        '<p><label><input id="opl-targets" type="checkbox" ' + (cfg.showTargets ? 'checked' : '') + '> ops targets</label> ' +
        '<label><input id="opl-activity" type="checkbox" ' + (cfg.showActivity ? 'checked' : '') + '> activity dots</label> ' +
        '<label><input id="opl-pressure" type="checkbox" ' + (cfg.showPressure ? 'checked' : '') + '> pressure cells</label> ' +
        '<label><input id="opl-beacons" type="checkbox" ' + (cfg.showBeacons ? 'checked' : '') + '> beacon countdown</label> ' +
        '<label><input id="opl-tandem" type="checkbox" ' + (cfg.showTandem ? 'checked' : '') + '> tandem badges</label></p>' +
        '<p><label><input id="opl-coverage" type="checkbox" ' + (cfg.showCoverage ? 'checked' : '') + '> attack coverage</label> ' +
        '<label><input id="opl-reachring" type="checkbox" ' + (cfg.showReach ? 'checked' : '') + '> reach ring</label> ' +
        '<b>Threat</b> <select id="opl-faction">' + factionOptions(cfg.threatFaction) + '</select></p>' +
        '<p><b>Coverage window min</b> <input id="opl-cosince" size="5" value="' + esc(cfg.coverageSinceMinutes) + '"> ' +
        '<b>XMP reach m</b> <input id="opl-reachm" size="4" value="' + esc(cfg.reachMeters) + '"><br>' +
        '<span style="opacity:.7">Every patch is a place the threat faction fired from: an XMP hits what is ' +
        'within reach of the agent, so a portal outside the dotted ring is out of range of every position the ' +
        'data saw them attack from. The window is what makes it readable: one hour is a few blobs, a week is a picture.</span></p>' +
        '<p><b>Only these agents</b><br><input id="opl-agents" style="width:100%" value="' + esc(cfg.agents || '') +
        '" placeholder="Acunet, Foo — empty = every agent"><br>' +
        '<span style="opacity:.7">Filters activity dots, pressure cells and attack patches on the backend. ' +
        'Clear it to see the whole city again; naming one attacker turns the patches into that agent\'s footprint.</span></p>' +
        '<p style="border-top:1px solid #666;padding-top:6px"><b>Survey layer</b><br>' +
        '<label><input id="opl-survey" type="checkbox" ' + (cfg.showSurvey ? 'checked' : '') + '> draw surveyed portals</label></p>' +
        '<p><b>Min level</b> <input id="opl-survmin" size="2" value="' + esc(cfg.surveyMinLevel) + '"> ' +
        '<b>Whose</b> <select id="opl-survfac">' + surveyFactionOptions(cfg.surveyFaction) + '</select> ' +
        '<b>Every s</b> <input id="opl-survevery" size="4" value="' + esc(cfg.surveyEverySeconds) + '"> ' +
        '<b>Stale after h</b> <input id="opl-survage" size="3" value="' + esc(cfg.surveyMaxAgeHours) + '"><br>' +
        '<span style="opacity:.7">Reads <code>/v1/survey</code> for the current view: a circle per surveyed portal, ' +
        'coloured by faction and sized by level. A row older than the stale limit is drawn hollow and says so in ' +
        'its popup — a week-old L8 may already be gone, so treat the outline as a lead, not a fact.</span></p>' +
        '<p style="opacity:.7">Read-only: this plugin draws backend intel, it never reports anything.</p>' +
        '</div>';

      dialog({
        id: 'ops-overlay-dialog',
        title: 'Ops Overlay v' + VERSION,
        html: html,
        width: width,
        buttons: {
          save: {
            text: 'Save',
            click: function () {
              var $d = $(this).closest('.ui-dialog');
              var get = function (id) {
                return $('#' + id, $d).val();
              };
              cfg.apiBase = String(get('opl-api') || '').trim().replace(/\/+$/, '');
              cfg.token = String(get('opl-token') || '').trim();
              cfg.refreshSeconds = Math.max(5, parseInt(get('opl-refresh'), 10) || 60);
              cfg.sinceMinutes = Math.max(1, parseInt(get('opl-since'), 10) || 60);
              cfg.minHits = Math.max(1, parseInt(get('opl-hits'), 10) || 3);
              // names are comma separated; strip spaces so a paste of "A, B" works
              cfg.agents = String(get('opl-agents') || '')
                .split(/[,\s]+/)
                .filter(Boolean)
                .join(', ');
              cfg.showTargets = $('#opl-targets', $d).prop('checked');
              cfg.showActivity = $('#opl-activity', $d).prop('checked');
              cfg.showPressure = $('#opl-pressure', $d).prop('checked');
              cfg.showCoverage = $('#opl-coverage', $d).prop('checked');
              cfg.showReach = $('#opl-reachring', $d).prop('checked');
              cfg.threatFaction = String(get('opl-faction') || 'res');
              cfg.coverageSinceMinutes = Math.max(15, parseInt(get('opl-cosince'), 10) || 1440);
              cfg.reachMeters = Math.max(10, parseInt(get('opl-reachm'), 10) || 168);
              cfg.showBeacons = $('#opl-beacons', $d).prop('checked');
              cfg.showTandem = $('#opl-tandem', $d).prop('checked');
              cfg.showSurvey = $('#opl-survey', $d).prop('checked');
              cfg.surveyMinLevel = Math.min(8, Math.max(-1, parseInt(get('opl-survmin'), 10)));
              if (isNaN(cfg.surveyMinLevel)) cfg.surveyMinLevel = 8;
              cfg.surveyFaction = String(get('opl-survfac') || 'enemy');
              cfg.surveyEverySeconds = Math.max(30, parseInt(get('opl-survevery'), 10) || 180);
              cfg.surveyMaxAgeHours = Math.max(1, parseInt(get('opl-survage'), 10) || 72);
              window.localStorage.setItem(LS_KEY, JSON.stringify(cfg));
              refresh();
              surveyDigest = ''; // re-render even if the payload is the same: the style settings changed
              loadSurvey(true);
              $(this).dialog('close');
            },
          },
          now: {
            text: 'Refresh now',
            click: function () {
              refresh();
            },
          },
          close: { text: 'Close', click: function () { $(this).dialog('close'); } },
        },
      });
    }

    if (window.IITC && window.IITC.toolbox && window.IITC.toolbox.addButton) {
      IITC.toolbox.addButton({ id: 'ops-overlay-btn', label: 'Ops Layer', title: LAYER_NAME, action: openConfig });
    }
    // Mobile: the app's own menu is fixed, so a drawer pane is the only entry point. Picking a pane
    // runs window.show(id) -> hideall(), which hides the map: the pane itself has no view, so the
    // plugin must draw its own UI from the paneChanged hook and then hand the screen back to the map.
    if (window.IS_DEVICE_MOBILE && window.app && typeof window.app.addPane === 'function') {
      try {
        window.app.addPane('ops-overlay', 'Ops Layer', 'layers');
        window.addHook('paneChanged', function (id) {
          if (id !== 'ops-overlay') return;
          try {
            closePluginDialogs();
            openConfig();
          } catch (e) {
            stats.lastError = 'config dialog: ' + ((e && e.message) || e);
            console.warn('ops-overlay: ' + stats.lastError);
          }
          setTimeout(function () {
            if (window.show) window.show('map');
          }, 60);
        });
      } catch (e) {
        console.warn('ops-overlay: pane registration failed — ' + ((e && e.message) || e));
      }
    }

    thisPlugin.state = function () {
      return { cfg: cfg, stats: stats, markers: markers.length };
    };
    thisPlugin.refresh = refresh;
    thisPlugin.render = render;
    thisPlugin.layer = layer;
    thisPlugin.surveyLayer = surveyLayer;
    thisPlugin.renderSurvey = renderSurvey;
    thisPlugin.loadSurvey = loadSurvey;
    console.log('ops-overlay: ready (v' + VERSION + ')');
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
