// FloodForge Municipal Command Center — Operational Nowcasting & Dispatch UI

const BASEMAPS = {
  roadmap: L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', { maxZoom: 20, updateWhenIdle: true, keepBuffer: 2, attribution: '&copy; Google Maps' }),
  hybrid: L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', { maxZoom: 20, updateWhenIdle: true, keepBuffer: 2, attribution: '&copy; Google Maps Satellite' }),
};

let activeBasemapKey = 'roadmap';

const map = L.map('admin-map', {
  center: [13.0450, 80.2300],
  zoom: 13,
  minZoom: 9,
  maxZoom: 20,
  layers: [BASEMAPS.roadmap],
  zoomControl: false,
  preferCanvas: true,
  renderer: L.canvas({ padding: 0.4, tolerance: 10 }),
});
const AdminRelocateControl = L.Control.extend({
  options: { position: 'bottomright' },
  onAdd: () => {
    const wrap = L.DomUtil.create('div', 'leaflet-control ff-recenter-control');
    const btn = L.DomUtil.create('button', 'ff-recenter-btn', wrap);
    btn.type = 'button';
    btn.id = 'btn-recenter-admin';
    btn.title = 'Re-center on My Location';
    btn.setAttribute('aria-label', 'Re-center on My Location');
    btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><circle cx="12" cy="12" r="8" stroke-opacity="0.35"/></svg>`;
    L.DomEvent.disableClickPropagation(wrap);
    L.DomEvent.on(btn, 'click', () => {
      map.flyTo([13.0450, 80.2300], 13, { duration: 0.6 });
      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          pos => {
            const { latitude, longitude } = pos.coords;
            if (latitude >= 12.85 && latitude <= 13.25 && longitude >= 80.10 && longitude <= 80.35) {
              map.flyTo([latitude, longitude], 14, { duration: 0.6 });
            }
          },
          () => { },
          { enableHighAccuracy: false, timeout: 3500, maximumAge: 60000 }
        );
      }
    });
    return wrap;
  },
});
new AdminRelocateControl().addTo(map);
L.control.zoom({ position: 'bottomright' }).addTo(map);

// Operational Layer Groups (all vectors share map's single Canvas renderer)
const wardLayerGroup = L.layerGroup().addTo(map);
const roadLayerGroup = L.layerGroup().addTo(map);
const manholeLayerGroup = L.layerGroup().addTo(map);
const cloudLayer = window.FloodForgeCloudLayer ? new window.FloodForgeCloudLayer() : null;
const nowcastLayerGroup = cloudLayer ? L.layerGroup([cloudLayer]).addTo(map) : L.layerGroup().addTo(map);
const nowcastTracksGroup = L.layerGroup().addTo(map);
const dispatchLayerGroup = L.featureGroup().addTo(map);
const hospitalLayerGroup = L.layerGroup().addTo(map);
let allHospitalsGeo = null;
let hospitalsLastZoomTier = null;

// Application State
let adminOverview = { manholes: {} };
let blockedManholes = [];
let roadSubLayers = [];
let roadGeoLayer = null;
let hoveredRoadLayer = null;
let floodedHotspots = [];
let latestNowcast = null;
let simParams = { rainIntensity: 25, durationMin: 60, drainFactor: 0.5 };
let simWardId = null;
let simBackendAbort = null;
const wardGeoFeaturesById = new Map();
let simTimer = null;
let mhAbort = null;
let mhTimer = null;
let sidebarFilterQuery = '';
let selectedInspectorManhole = null;
let selectedChartRoadFeature = null;
let chartHoverIdx = -1;
let chartRafPending = false;
let lastChartPoints = [];

// Timeline Scrubber State (0 to 3 Hours)
const TIMELINE_HORIZONS = [0, 15, 30, 60, 90, 120, 180];
let timelineStepIdx = 0;
let timelinePlayTimer = null;
let nowcastAbort = null;
let routeAbort = null;

// Dispatch A* State
let dispatchPickMode = null; // 'start' | 'end' | null
let dispatchStart = null;
let dispatchEnd = null;
let dispatchStartMarker = null;
let dispatchEndMarker = null;
let dispatchSafePoly = null;
let dispatchNormalPoly = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('admin-toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

// --- Theme & Basemap Switchers ---
(function initThemeToggle() {
  const saved = localStorage.getItem('floodforge-theme') === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', saved);
  const btn = document.getElementById('btn-theme-toggle');
  if (btn) {
    btn.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('floodforge-theme', next);
      scheduleCouplingChartDraw();
    });
  }
})();

document.querySelectorAll('.bm-btn[data-bm]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.bm;
    if (!BASEMAPS[key] || key === activeBasemapKey) return;
    map.removeLayer(BASEMAPS[activeBasemapKey]);
    BASEMAPS[key].addTo(map);
    BASEMAPS[key].bringToBack();
    activeBasemapKey = key;
    document.querySelectorAll('.bm-btn[data-bm]').forEach(b => b.classList.toggle('active', b === btn));
  });
});

// --- Sidebar Collapse Edge Handle ---
const drawerEl = document.getElementById('admin-drawer');
const edgeDrawerBtn = document.getElementById('btn-edge-drawer');
edgeDrawerBtn.addEventListener('click', () => {
  const collapsed = drawerEl.classList.toggle('collapsed');
  document.body.classList.toggle('drawer-collapsed', collapsed);
  edgeDrawerBtn.textContent = collapsed ? '›' : '‹';
  edgeDrawerBtn.setAttribute('aria-expanded', String(!collapsed));
});

// --- Underline Tabs & KPI Shortcuts ---
function switchAdminTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach(b => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach(p => {
    const active = p.id === `panel-${tabName}`;
    p.hidden = !active;
    p.classList.toggle('active', active);
  });
  if (tabName === 'sim') {
    scheduleCouplingChartDraw();
  }
  if (window.innerWidth <= 768 && ['sim', 'alerts', 'dispatch', 'layers'].includes(tabName)) {
    setAdminMobileSheet(tabName);
  }
}

let admMobileSheet = 'collapsed';
function setAdminMobileSheet(next) {
  const valid = ['collapsed', 'sim', 'alerts', 'dispatch', 'layers', 'forecast', 'inspector'];
  const target = valid.includes(next) ? next : 'collapsed';
  admMobileSheet = target;
  document.body.dataset.admSheet = target;

  const titles = {
    sim: '🌧️ Rain & Silt Simulation',
    alerts: '🚨 Critical Alerts & Triage',
    dispatch: '🚑 A* Emergency Dispatch',
    layers: '🗂️ Command Map Layers',
  };
  const ttl = document.getElementById('adm-mobile-sheet-title');
  if (ttl && titles[target]) ttl.textContent = titles[target];

  if (['sim', 'alerts', 'dispatch', 'layers'].includes(target)) {
    document.querySelectorAll('.tab-btn').forEach(b => {
      const active = b.dataset.tab === target;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach(p => {
      const active = p.id === `panel-${target}`;
      p.hidden = !active;
      p.classList.toggle('active', active);
    });
    if (target === 'sim') scheduleCouplingChartDraw();
  }

  document.querySelectorAll('#adm-mobile-dock-bar .adm-mob-tab').forEach(btn => {
    const isAct = btn.dataset.admSheet === target;
    btn.classList.toggle('is-active', isAct);
    btn.setAttribute('aria-pressed', String(isAct));
  });
}

(function bindAdminMobileShell() {
  setAdminMobileSheet('collapsed');
  document.getElementById('btn-adm-mobile-close-sheet')?.addEventListener('click', () => setAdminMobileSheet('collapsed'));
  document.getElementById('btn-adm-sheet-grab')?.addEventListener('click', () => setAdminMobileSheet('collapsed'));
  document.getElementById('btn-adm-mobile-close-forecast')?.addEventListener('click', () => setAdminMobileSheet('collapsed'));
  document.getElementById('btn-adm-mobile-close-insp')?.addEventListener('click', () => setAdminMobileSheet('collapsed'));
  document.getElementById('btn-adm-mob-quick-sim')?.addEventListener('click', () => setAdminMobileSheet('sim'));
  document.getElementById('btn-adm-mobile-layers')?.addEventListener('click', () => {
    setAdminMobileSheet(admMobileSheet === 'layers' ? 'sim' : 'layers');
  });
  document.querySelectorAll('#adm-mobile-dock-bar .adm-mob-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.admSheet;
      setAdminMobileSheet(admMobileSheet === t ? 'collapsed' : t);
    });
  });
})();

document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => switchAdminTab(b.dataset.tab)));
document.querySelectorAll('[data-kpi-tab]').forEach(c => c.addEventListener('click', () => switchAdminTab(c.dataset.kpiTab)));

// --- Next Critical Alert Quick-Jump ---
let alertCycleIdx = 0;
document.getElementById('btn-next-alert').addEventListener('click', () => {
  switchAdminTab('alerts');
  const queue = [];
  blockedManholes.forEach(m => queue.push({ kind: 'manhole', item: m, lat: m.lat, lon: m.lon }));
  floodedHotspots.forEach(h => queue.push({ kind: 'road', item: h, lat: h.lat, lon: h.lon }));

  if (!queue.length) {
    showToast('No critical flooded roads or blocked manholes detected');
    return;
  }
  const pick = queue[alertCycleIdx % queue.length];
  alertCycleIdx += 1;
  map.flyTo([pick.lat, pick.lon], 16, { duration: 0.6 });
  if (pick.kind === 'manhole') {
    inspectManholeInCard(pick.item);
    showToast(`Critical Manhole Alert: ${pick.item.id} (${pick.item.street || 'Corridor'})`);
  } else {
    showRoadInInspector({
      name: pick.item.name,
      elevation_msl: pick.item.elevation_msl,
      pipe_dia_mm: 350,
      depth_cm: pick.item.depth_cm,
    }, true);
    showToast(`Critical Flooded Road: ${pick.item.name} (${pick.item.depth_cm} cm)`);
  }
});

// --- Hydrological Simulation & Depth Engine ---
function hasNearbyBlockedManhole(coords) {
  if (!blockedManholes.length || !coords || !coords.length) return false;
  const mid = coords[Math.floor(coords.length / 2)];
  const rLon = mid[0];
  const rLat = mid[1];
  for (let i = 0; i < blockedManholes.length; i++) {
    const mh = blockedManholes[i];
    if (Math.abs(mh.lat - rLat) < 0.0022 && Math.abs(mh.lon - rLon) < 0.0022) return true;
  }
  return false;
}

function styleForAdminDepth(depthCM, zoomedIn = map.getZoom() >= 14) {
  if (depthCM > 7.0) return { color: '#DC2626', weight: zoomedIn ? 3.2 : 2.3, opacity: zoomedIn ? 0.94 : 0.88 };
  if (depthCM >= 1.5) return { color: '#D97706', weight: zoomedIn ? 2.4 : 1.7, opacity: zoomedIn ? 0.84 : 0.75 };
  if (!zoomedIn) return { color: '#10B981', weight: 3.5, opacity: 0.012 };
  return { color: '#10B981', weight: 1.4, opacity: 0.34 };
}

function updateAdminRoadZoomLod() {
  if (!roadSubLayers.length) return;
  const zoomedIn = map.getZoom() >= 14;
  for (let i = 0; i < roadSubLayers.length; i++) {
    const { feat, layer } = roadSubLayers[i];
    if (layer === hoveredRoadLayer) continue;
    const d = feat.properties?._liveDepth ?? 0;
    layer.setStyle(styleForAdminDepth(d, zoomedIn));
  }
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if ((yi > lat) !== (yj > lat)) {
      const denom = (yj - yi) || 1e-12;
      const xHit = ((xj - xi) * (lat - yi)) / denom + xi;
      if (lon < xHit) inside = !inside;
    }
  }
  return inside;
}

function pointInPolygonRings(lon, lat, rings) {
  if (!rings || !rings.length || !pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h++) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

function isPointInWardEntry(lon, lat, entry) {
  if (!entry || !entry.bbox) return false;
  const [minLon, minLat, maxLon, maxLat] = entry.bbox;
  if (lon < minLon || lon > maxLon || lat < minLat || lat > maxLat) return false;
  const geom = entry.geometry;
  if (!geom) return true;
  if (geom.type === 'Polygon') return pointInPolygonRings(lon, lat, geom.coordinates);
  if (geom.type === 'MultiPolygon') {
    for (let p = 0; p < geom.coordinates.length; p++) {
      if (pointInPolygonRings(lon, lat, geom.coordinates[p])) return true;
    }
  }
  return false;
}

function isRoadInSelectedWard(feat) {
  if (!simWardId) return true;
  const p = feat.properties || {};
  if (p.ward_id !== undefined && p.ward_id !== null) {
    return parseInt(p.ward_id, 10) === simWardId;
  }
  const entry = wardGeoFeaturesById.get(simWardId);
  if (!entry) return true;
  const coords = feat.geometry?.coordinates;
  if (!coords || !coords.length) return false;
  const mid = coords[Math.floor(coords.length / 2)];
  return isPointInWardEntry(mid[0], mid[1], entry);
}

function computeRoadStyle(feat) {
  const p = feat.properties || {};
  const { rainIntensity, durationMin, drainFactor } = simParams;
  const inWard = isRoadInSelectedWard(feat);
  const effectiveRain = inWard ? rainIntensity : 0.0;
  const elev = Math.max(1.0, parseFloat(p.elevation_msl || 4.0));
  const runoffCoeff = parseFloat(p.runoff_coeff || 0.75);

  const roadArea = 1200.0;
  const runoffRateLps = (effectiveRain / 3600.0) * roadArea * runoffCoeff;
  const dia = parseInt(p.pipe_dia_mm || 350, 10);
  const baseIntake = dia >= 1200 ? 32.0 : (dia >= 900 ? 20.0 : (dia >= 600 ? 12.0 : 6.0));
  const localDrain = hasNearbyBlockedManhole(feat.geometry?.coordinates) ? Math.min(drainFactor, 0.15) : drainFactor;
  const gravityMult = elev < 3.5 ? 0.40 : (elev < 6.5 ? 0.75 : 1.15);
  const drainRateLps = baseIntake * localDrain * gravityMult;

  const netInflow = Math.max(0.0, runoffRateLps - drainRateLps);
  const poolingMult = 1.0 + (1.8 / Math.pow(elev, 0.65));
  const totalPooledLiters = netInflow * (durationMin * 60.0) * poolingMult;
  const depthCM = Math.round((totalPooledLiters / roadArea) * 0.1 * 10) / 10;

  p._liveDepth = depthCM;
  p._effectiveLps = Math.round(drainRateLps * 10) / 10;

  return styleForAdminDepth(depthCM, map.getZoom() >= 14);
}

function refreshAdminFloodCounters() {
  if (!roadSubLayers.length) return;
  let floodedCount = 0;
  const hotspots = [];
  for (let i = 0; i < roadSubLayers.length; i++) {
    const { feat } = roadSubLayers[i];
    const d = feat.properties._liveDepth || 0;
    if (d > 7.0) {
      floodedCount += 1;
      if (hotspots.length < 30) {
        const coords = feat.geometry?.coordinates || [];
        const mid = coords[Math.floor(coords.length / 2)];
        if (mid) {
          hotspots.push({
            name: feat.properties.name || 'Urban Corridor',
            depth_cm: d,
            elevation_msl: feat.properties.elevation_msl || 4.0,
            lat: mid[1],
            lon: mid[0],
          });
        }
      }
    }
  }
  hotspots.sort((a, b) => b.depth_cm - a.depth_cm);
  floodedHotspots = hotspots;
  document.getElementById('kpi-flooded').textContent = floodedCount.toLocaleString();
  document.getElementById('hdr-adm-flooded').textContent = `${floodedCount.toLocaleString()} High-Risk`;
  const mobSub = document.getElementById('adm-mob-sum-sub');
  if (mobSub) {
    mobSub.textContent = `${floodedCount.toLocaleString()} flooded · ${(blockedManholes || []).length} blocked inlets`;
  }
  renderFloodedStreetsList();
}

let lastAdminSimKey = '';
async function syncBackendAdminSimulation(rainIntensity, durationMin, drainFactor, wardId) {
  if (simBackendAbort) simBackendAbort.abort();
  simBackendAbort = new AbortController();
  try {
    await fetch('/api/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: simBackendAbort.signal,
      body: JSON.stringify({
        rain_intensity: rainIntensity,
        duration_min: durationMin,
        drain_factor: drainFactor,
        ward_id: wardId,
        sparse: true,
      }),
    });
    if (adminWardsLoaded && document.getElementById('lyr-wards')?.checked) {
      await refreshAdminWardSummary();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      // Non-fatal; canvas simulation remains live
    }
  }
}

function recalculateAdminSimulation(overrideRain = null, delayMs = 250) {
  clearTimeout(simTimer);
  simTimer = setTimeout(() => {
    const rainIntensity = overrideRain !== null ? Number(overrideRain) : parseFloat(document.getElementById('adm-input-rain').value);
    const durationMin = parseFloat(document.getElementById('adm-input-duration').value);
    const drainFactor = Math.max(0.05, 1.0 - (parseFloat(document.getElementById('adm-input-silt').value) / 100.0) * 0.9);
    const nextKey = `${rainIntensity}|${durationMin}|${drainFactor.toFixed(3)}|${simWardId || 'city'}`;
    if (nextKey === lastAdminSimKey) return;
    lastAdminSimKey = nextKey;
    simParams = { rainIntensity, durationMin, drainFactor };

    if (roadSubLayers.length) {
      for (let i = 0; i < roadSubLayers.length; i++) {
        const { feat, layer } = roadSubLayers[i];
        const st = computeRoadStyle(feat);
        if (layer !== hoveredRoadLayer) layer.setStyle(st);
      }
      refreshAdminFloodCounters();
    }

    if (dispatchStart && dispatchEnd) requestAdminDispatchRoute();
    scheduleCouplingChartDraw();
    syncBackendAdminSimulation(rainIntensity, durationMin, drainFactor, simWardId);
  }, delayMs);
}

function setAdminSimWard(wardId, options = {}) {
  const { flyTo = true, openTab = false, uiSelectMode = null } = options;
  const parsed = wardId ? parseInt(wardId, 10) : null;
  simWardId = (parsed && parsed > 0) ? parsed : null;

  const btnCity = document.getElementById('btn-scope-city');
  const btnWard = document.getElementById('btn-scope-ward');
  const sel = document.getElementById('adm-sim-ward');
  const resetBtn = document.getElementById('btn-sim-city-reset');
  const noteEl = document.getElementById('adm-sim-scope-note');
  const focusLbl = document.getElementById('coupling-corridor-lbl');
  const wardMode = uiSelectMode !== null ? uiSelectMode : Boolean(simWardId);

  if (btnCity) btnCity.classList.toggle('active', !wardMode);
  if (btnWard) btnWard.classList.toggle('active', wardMode);
  if (sel) {
    sel.hidden = !wardMode;
    sel.value = simWardId ? String(simWardId) : '';
  }
  if (resetBtn) resetBtn.hidden = !simWardId;

  const wardBaseStyle = { color: '#475569', weight: 1, dashArray: '4 4', fillColor: '#64748B', fillOpacity: 0.04 };
  if (selectedAdminWardLayer) {
    selectedAdminWardLayer.setStyle(wardBaseStyle);
    selectedAdminWardLayer = null;
  }

  if (simWardId) {
    // Ensure a meaningful storm intensity when operator targets a ward during clear sky
    const rainInput = document.getElementById('adm-input-rain');
    const sync = document.getElementById('adm-live-sync');
    if (rainInput && parseFloat(rainInput.value) < 5) {
      rainInput.value = '40';
      document.getElementById('adm-val-rain').textContent = '40 mm/hr';
      if (sync) sync.checked = false;
    } else if (sync && sync.checked) {
      sync.checked = false;
    }

    const entry = wardGeoFeaturesById.get(simWardId);
    const meta = entry?.props || {};
    const zoneLabel = meta.zone_name ? ` (${meta.zone_name})` : '';
    if (noteEl) {
      noteEl.textContent = `Targeted Rain Scope: Ward #${simWardId}${zoneLabel}. Roads outside this ward stay dry (0.0 cm).`;
      noteEl.hidden = false;
    }
    if (focusLbl && !selectedChartRoadFeature) {
      focusLbl.textContent = `Focus: Ward #${simWardId}${zoneLabel}`;
    }
    if (entry?.layer) {
      if (!map.hasLayer(wardLayerGroup)) {
        const lyrCb = document.getElementById('lyr-wards');
        if (lyrCb) lyrCb.checked = true;
        map.addLayer(wardLayerGroup);
      }
      entry.layer.setStyle({ color: '#1D4ED8', weight: 2.5, dashArray: '', fillColor: '#3B82F6', fillOpacity: 0.14 });
      selectedAdminWardLayer = entry.layer;
      if (flyTo) {
        map.fitBounds(entry.layer.getBounds(), { padding: [70, 70], maxZoom: 15 });
      }
    }
    if (openTab) switchAdminTab('sim');
    const mobTtl = document.getElementById('adm-mob-sum-title');
    if (mobTtl) mobTtl.textContent = `Ward #${simWardId}${zoneLabel}`;
    showToast(`Simulating rain inside Ward #${simWardId}${zoneLabel}`);
  } else {
    const mobTtl = document.getElementById('adm-mob-sum-title');
    if (mobTtl) mobTtl.textContent = 'City Simulation · Complete City';
    if (noteEl) {
      noteEl.textContent = '';
      noteEl.hidden = true;
    }
    if (focusLbl && !selectedChartRoadFeature) {
      focusLbl.textContent = 'Focus: City Critical Corridor';
    }
    if (flyTo && !wardMode) {
      showToast('Simulation scope reset to Complete City (74,425 corridors)');
    }
  }

  lastAdminSimKey = '';
  recalculateAdminSimulation(null, 20);
}

document.getElementById('btn-scope-city')?.addEventListener('click', () => {
  setAdminSimWard(null, { flyTo: Boolean(simWardId), uiSelectMode: false });
});
document.getElementById('btn-scope-ward')?.addEventListener('click', () => {
  loadAdminWardBoundaries();
  if (simWardId) {
    setAdminSimWard(simWardId, { flyTo: false, uiSelectMode: true });
  } else {
    document.getElementById('btn-scope-city')?.classList.remove('active');
    document.getElementById('btn-scope-ward')?.classList.add('active');
    const sel = document.getElementById('adm-sim-ward');
    if (sel) {
      sel.hidden = false;
      sel.focus();
    }
  }
});
document.getElementById('adm-sim-ward')?.addEventListener('change', e => {
  const val = e.target.value;
  setAdminSimWard(val || null, { flyTo: Boolean(val), uiSelectMode: true });
});
document.getElementById('btn-sim-city-reset')?.addEventListener('click', () => {
  setAdminSimWard(null, { flyTo: true, uiSelectMode: false });
});

document.addEventListener('click', e => {
  const btn = e.target.closest?.('.ward-sim-btn');
  if (!btn) return;
  const wid = parseInt(btn.dataset.simWardId, 10);
  if (!wid) return;
  map.closePopup();
  setAdminSimWard(wid, { flyTo: true, openTab: true, uiSelectMode: true });
});

['adm-input-rain', 'adm-input-duration', 'adm-input-silt'].forEach(id => {
  document.getElementById(id).addEventListener('input', e => {
    if (id === 'adm-input-rain') {
      document.getElementById('adm-val-rain').textContent = `${e.target.value} mm/hr`;
      const sync = document.getElementById('adm-live-sync');
      if (sync && sync.checked) sync.checked = false;
    }
    if (id === 'adm-input-duration') document.getElementById('adm-val-duration').textContent = `${e.target.value} min`;
    if (id === 'adm-input-silt') document.getElementById('adm-val-silt').textContent = `${e.target.value}%`;
    scheduleCouplingChartDraw();
    recalculateAdminSimulation(null, 250);
  });
});

document.getElementById('adm-live-sync').addEventListener('change', e => {
  if (e.target.checked && latestNowcast) applyLiveNowcastToControls(latestNowcast);
  scheduleCouplingChartDraw();
});

// --- Inspector Panel (Street & Manhole) ---
function showRoadInInspector(info, openMobileSheet = false) {
  selectedInspectorManhole = null;
  document.getElementById('adm-mh-actions').hidden = true;
  const histBox = document.getElementById('adm-mh-history-box');
  if (histBox) histBox.hidden = true;
  document.getElementById('insp-title').textContent = 'Street Hydraulic Inspector';
  document.getElementById('adm-road-name').textContent = info.name;
  document.getElementById('adm-road-elev').textContent = `${info.elevation_msl} m MSL`;
  const depth = info.depth_cm ?? 0.0;
  const statusLbl = depth > 7.0 ? 'FLOODED' : (depth >= 1.5 ? 'CAUTION' : 'CLEAR');
  document.getElementById('adm-road-meta').textContent = `Pipe: ${info.pipe_dia_mm || 350}mm · Depth: ${depth} cm (${statusLbl})`;
  if (openMobileSheet && window.innerWidth <= 768) setAdminMobileSheet('inspector');
}

async function loadInspectorHistory(mhId) {
  const box = document.getElementById('adm-mh-history-box');
  const sumEl = document.getElementById('adm-mh-history-sum');
  const metaEl = document.getElementById('adm-mh-history-meta');
  const listEl = document.getElementById('adm-mh-history-list');
  if (!box || !mhId) return;
  box.hidden = false;
  if (listEl) listEl.innerHTML = '<span>Loading timeline...</span>';
  try {
    const h = await fetch(`/api/manholes/${encodeURIComponent(mhId)}/history`).then(r => (r.ok ? r.json() : null));
    if (!h) return;
    const tc = Number(h.total_complaints || 0);
    const lr = h.last_reported_at || 'N/A';
    const af = h.avg_resolution_hours != null ? `${h.avg_resolution_hours} hrs` : 'Pending';
    if (sumEl) sumEl.textContent = `Complaint History (Reported ${tc} time${tc === 1 ? '' : 's'})`;
    if (metaEl) metaEl.textContent = `Last raised: ${lr} · Avg fix time: ${af}`;
    if (listEl) {
      const evs = h.history || [];
      listEl.innerHTML = evs.length
        ? evs.slice().reverse().slice(0, 8).map(ev =>
            `<div class="adm-hist-ev"><b>${escapeHtml(ev.event_type)}</b> · ${escapeHtml(ev.timestamp)}${ev.notes ? ` — ${escapeHtml(ev.notes)}` : ''}</div>`
          ).join('')
        : '<span>No past complaint events logged.</span>';
    }
  } catch {}
}

function inspectManholeInCard(mh) {
  selectedInspectorManhole = mh;
  document.getElementById('insp-title').textContent = `Inlet ${mh.id}`;
  document.getElementById('adm-road-name').textContent = mh.street || 'Urban Inlet';
  document.getElementById('adm-road-elev').textContent = `${mh.elevation_msl || 4.0} m MSL`;
  document.getElementById('adm-road-meta').textContent = `Status: ${mh.status}${mh.verified ? ' (Verified)' : ''} · ${mh.report_notes || 'Stormwater chamber'}`;
  document.getElementById('adm-mh-actions').hidden = false;
  loadInspectorHistory(mh.id);
  if (window.innerWidth <= 768) setAdminMobileSheet('inspector');
}

document.getElementById('btn-insp-verify').addEventListener('click', () => {
  if (selectedInspectorManhole) adminVerifyManhole(selectedInspectorManhole.id);
});
document.getElementById('btn-insp-clear').addEventListener('click', () => {
  if (selectedInspectorManhole) adminClearManhole(selectedInspectorManhole.id);
});

// --- Admin Overview, Citizen Reports Triage & Photo Thumbnails ---
async function refreshAdminOverview() {
  try {
    const res = await fetch('/api/admin/overview').then(r => r.json());
    adminOverview = res;
    const mh = res.manholes || {};
    blockedManholes = mh.blocked_manholes || [];

    document.getElementById('kpi-corridors').textContent = (res.roads_count || 74425).toLocaleString();
    document.getElementById('kpi-blocked').textContent = (mh.blocked_count || 0).toLocaleString();
    document.getElementById('kpi-reports').textContent = blockedManholes.length.toLocaleString();

    renderCitizenReportsList();
    renderResolvedAuditsList(mh.resolved_audits || []);
    scheduleCouplingChartDraw();
    lastAdminSimKey = '';
    recalculateAdminSimulation();
  } catch (err) {
    console.error('Admin overview err:', err);
  }
}

function matchesSearchFilter(...fields) {
  if (!sidebarFilterQuery) return true;
  return fields.some(f => String(f || '').toLowerCase().includes(sidebarFilterQuery));
}

function renderCitizenReportsList() {
  const filtered = blockedManholes.filter(i => matchesSearchFilter(i.id, i.street, i.report_notes));
  document.getElementById('count-reports').textContent = filtered.length;
  const el = document.getElementById('list-citizen-reports');

  if (!filtered.length) {
    el.innerHTML = `<li class="empty-hint">No active blocked manhole or citizen reports.</li>`;
    return;
  }

  el.innerHTML = filtered.map(item => {
    const confs = Number(item.confirmations || 1);
    const isCommVerified = Boolean(item.verified || item.community_status === 'COMMUNITY_VERIFIED' || confs >= 3);
    const verBadge = isCommVerified
      ? `<span class="badge-tag badge-verified">COMMUNITY VERIFIED (${confs})</span>`
      : `<span class="badge-tag badge-unverified">PENDING (${confs}/3)</span>`;
    const reporterTxt = escapeHtml(item.reporter_name || 'Verified Citizen');
    const repCount = Number(item.total_complaints || 1);
    const lastRaised = escapeHtml(item.last_reported_at || item.last_reported || 'Recent');
    const avgFix = item.avg_resolution_hours != null ? `${item.avg_resolution_hours} hrs` : 'Pending';
    const couponCue = !isCommVerified
      ? `<div class="coupon-unlock-pill">🪙 +50 Civic Credits on Verify · 👍 ${confs} confirmation${confs === 1 ? '' : 's'}</div>`
      : '';
    return `
      <li class="entity-item">
        <div class="entity-head">
          <span>🚨 ${escapeHtml(item.id)}</span>
          ${verBadge}
        </div>
        <div class="entity-meta">
          <b>👤 ${reporterTxt}</b> · Verified Citizen<br>
          ${escapeHtml(item.street || 'Urban Corridor')}${item.last_reported ? ` · ${escapeHtml(item.last_reported)}` : ''}<br>
          ${escapeHtml(item.report_notes || 'Waterlogging / Choke reported')}
          <div class="adm-hist-inline">Reported <b>${repCount}</b>× · Last: ${lastRaised} · Avg fix: <b>${avgFix}</b></div>
          <details class="adm-history-box" data-hist-id="${escapeHtml(item.id)}">
            <summary>Complaint History Timeline</summary>
            <div class="adm-hist-list"><small>Expanding timeline...</small></div>
          </details>
          ${couponCue}
        </div>
        ${item.has_image ? `<div class="report-thumb-wrap" data-thumb-id="${escapeHtml(item.id)}"><small style="color:var(--accent-cyan);">Loading photo...</small></div>` : ''}
        <div class="entity-actions">
          <button type="button" class="mini-btn" onclick="adminFlyTo(${item.lat}, ${item.lon}, 17)">Locate</button>
          <button type="button" class="mini-btn mini-btn-amber" onclick="adminVerifyManhole('${item.id}')">Verify &amp; Recalibrate</button>
          <button type="button" class="mini-btn mini-btn-green" onclick="adminClearManhole('${item.id}')">Mark Cleared</button>
          <button type="button" class="mini-btn" style="color:#B91C1C;border-color:#FECACA;" onclick="adminRejectManhole('${item.id}')">Reject</button>
        </div>
      </li>
    `;
  }).join('');

  // Lazy-fetch thumbnail images for reports that attached photo evidence
  el.querySelectorAll('[data-thumb-id]').forEach(async box => {
    const id = box.dataset.thumbId;
    try {
      const d = await fetch(`/api/manholes/${encodeURIComponent(id)}`).then(r => r.json());
      if (d && d.image_url) {
        box.innerHTML = `<img src="${d.image_url}" alt="Evidence ${escapeHtml(id)}" class="report-thumb" />`;
      } else {
        box.remove();
      }
    } catch {
      box.remove();
    }
  });

  // Lazy-load complaint timeline when admin expands a report's history box
  el.querySelectorAll('details[data-hist-id]').forEach(det => {
    det.addEventListener('toggle', async () => {
      if (!det.open || det.dataset.loaded) return;
      det.dataset.loaded = '1';
      const list = det.querySelector('.adm-hist-list');
      try {
        const h = await fetch(`/api/manholes/${encodeURIComponent(det.dataset.histId)}/history`).then(r => r.json());
        const evs = h?.history || [];
        list.innerHTML = evs.length
          ? evs.slice().reverse().slice(0, 8).map(ev =>
              `<div class="adm-hist-ev"><b>${escapeHtml(ev.event_type)}</b> · ${escapeHtml(ev.timestamp)}${ev.notes ? ` — ${escapeHtml(ev.notes)}` : ''}</div>`
            ).join('')
          : '<span>No past history logged.</span>';
      } catch {
        list.innerHTML = '<span>Unable to load timeline.</span>';
      }
    });
  });
}

function renderFloodedStreetsList() {
  const filtered = floodedHotspots.filter(h => matchesSearchFilter(h.name));
  document.getElementById('count-flooded-list').textContent = filtered.length;
  const el = document.getElementById('list-flooded-streets');
  el.innerHTML = filtered.length
    ? filtered.slice(0, 15).map((h, i) => `
        <li class="entity-item" style="border-left-color:#F59E0B;">
          <div class="entity-head">
            <span>${i + 1}. ${escapeHtml(h.name)}</span>
            <span class="mono" style="color:#FCA5A5;">${h.depth_cm} cm</span>
          </div>
          <div class="entity-meta">Elevation: ${h.elevation_msl} m MSL</div>
          <div class="entity-actions">
            <button type="button" class="mini-btn" onclick="adminFlyTo(${h.lat}, ${h.lon}, 16)">Locate Street</button>
          </div>
        </li>
      `).join('')
    : `<li class="empty-hint">No flooded streets (&gt;7 cm) under current simulation.</li>`;
}

window.adminFlyTo = function (lat, lon, zoom = 16) {
  map.flyTo([lat, lon], zoom, { duration: 0.6 });
};

window.adminVerifyManhole = async function (mhId) {
  const res = await fetch(`/api/admin/manholes/${encodeURIComponent(mhId)}/verify`, { method: 'POST' }).then(r => r.json());
  const credited = res.awarded_credits?.[0];
  showToast(credited ? `Verified ${mhId} · +${credited.credits} Civic Credits awarded to ${credited.citizen_name}` : (res.message || `Verified ${mhId} & recalibrated runoff`));
  await refreshAdminOverview();
  refreshManholesViewport();
};

window.adminRejectManhole = async function (mhId) {
  const reason = window.prompt('Rejection reason (e.g., Photo unclear / Duplicate report / Outside 50m geofence):', 'Photo unclear');
  if (reason === null) return;
  const res = await fetch(`/api/admin/manholes/${encodeURIComponent(mhId)}/reject`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: reason.trim() || 'Photo unclear' }),
  }).then(r => r.json());
  showToast(res.message || `Rejected ${mhId}`);
  await refreshAdminOverview();
  refreshManholesViewport();
};

window.adminClearManhole = function (mhId) {
  openAdminResolveModal(mhId);
};

// --- Municipal Field Crew "After-Fix" Proof Modal (50m Geofence + Live Camera) ---
let admResolveTarget = null;
let admCrewCoords = null;
let admCamStream = null;
let admCapturedAfterDataUrl = null;
let admResolveBound = false;

function stopAdminCam() {
  if (window.FloodForgeCameraProof && admCamStream) {
    window.FloodForgeCameraProof.stopStream(admCamStream);
  }
  admCamStream = null;
}

function getEffectiveCrewTelemetry() {
  const demoOn = document.getElementById('chk-adm-demo-gps')?.checked;
  if (!admResolveTarget) return { ok: false, distM: null, lat: null, lon: null, demo: !!demoOn };
  if (demoOn) {
    return {
      ok: true,
      distM: 11.4,
      lat: Number(admResolveTarget.lat),
      lon: Number(admResolveTarget.lon),
      demo: true,
    };
  }
  if (!admCrewCoords) return { ok: false, distM: null, lat: null, lon: null, demo: false };
  const d = window.FloodForgeCameraProof.haversineMeters(
    admCrewCoords.lat,
    admCrewCoords.lon,
    Number(admResolveTarget.lat),
    Number(admResolveTarget.lon),
  );
  return {
    ok: d <= 50.0,
    distM: d,
    lat: admCrewCoords.lat,
    lon: admCrewCoords.lon,
    demo: false,
  };
}

function updateAdminGeofenceUI() {
  const badge = document.getElementById('adm-resolve-geofence-badge');
  const capBtn = document.getElementById('btn-adm-capture-photo');
  const submitBtn = document.getElementById('btn-confirm-resolve');
  if (!badge || !capBtn || !submitBtn) return;

  const tel = getEffectiveCrewTelemetry();
  if (tel.distM == null) {
    badge.className = 'geofence-badge geo-far';
    badge.textContent = 'Waiting for field crew GPS signal (enable Admin Demo GPS Override for indoor check)...';
    capBtn.disabled = true;
    submitBtn.disabled = true;
    return;
  }

  const distLabel = tel.distM < 1000 ? `${Math.round(tel.distM)} m` : `${(tel.distM / 1000).toFixed(2)} km`;
  if (tel.ok) {
    badge.className = 'geofence-badge geo-ok';
    badge.textContent = tel.demo
      ? `Field Crew Verified (${distLabel} from drain · Admin Demo GPS Override)`
      : `On-Site Field Crew Verified (${distLabel} from drain · ≤ 50 m)`;
    capBtn.disabled = !!admCapturedAfterDataUrl;
    submitBtn.disabled = !admCapturedAfterDataUrl;
  } else {
    badge.className = 'geofence-badge geo-far';
    badge.textContent = `Too Far (${distLabel} away — Crew must be within 50 m to verify clearance)`;
    capBtn.disabled = true;
    submitBtn.disabled = true;
  }
}

function closeAdminResolveModal() {
  stopAdminCam();
  const backdrop = document.getElementById('admin-resolve-backdrop');
  if (backdrop) backdrop.hidden = true;
  admResolveTarget = null;
  admCapturedAfterDataUrl = null;
}

function bindAdminResolveEvents() {
  if (admResolveBound) return;
  admResolveBound = true;

  document.getElementById('btn-close-resolve-modal')?.addEventListener('click', closeAdminResolveModal);
  document.getElementById('btn-cancel-resolve-modal')?.addEventListener('click', closeAdminResolveModal);
  document.getElementById('admin-resolve-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'admin-resolve-backdrop') closeAdminResolveModal();
  });

  document.getElementById('chk-adm-demo-gps')?.addEventListener('change', updateAdminGeofenceUI);

  document.getElementById('btn-adm-capture-photo')?.addEventListener('click', () => {
    if (!admResolveTarget || !window.FloodForgeCameraProof) return;
    const videoEl = document.getElementById('adm-after-video');
    const previewEl = document.getElementById('adm-after-preview');
    const retakeBtn = document.getElementById('btn-adm-retake-photo');
    const tel = getEffectiveCrewTelemetry();
    if (!tel.ok || !videoEl || !videoEl.videoWidth) {
      showToast('Move within 50 m of drain or wait for live camera feed');
      return;
    }
    const stamped = window.FloodForgeCameraProof.stampWatermark(
      videoEl,
      videoEl.videoWidth,
      videoEl.videoHeight,
      {
        mhId: `${admResolveTarget.id} AFTER-FIX`,
        lat: tel.lat,
        lon: tel.lon,
        distanceM: tel.distM,
      },
    );
    admCapturedAfterDataUrl = stamped;
    previewEl.src = stamped;
    previewEl.hidden = false;
    videoEl.hidden = true;
    if (retakeBtn) retakeBtn.hidden = false;
    document.getElementById('adm-cam-status').textContent = 'After-fix proof watermarked';
    updateAdminGeofenceUI();
  });

  document.getElementById('btn-adm-retake-photo')?.addEventListener('click', () => {
    admCapturedAfterDataUrl = null;
    document.getElementById('adm-after-preview').hidden = true;
    const videoEl = document.getElementById('adm-after-video');
    const fbWrap = document.getElementById('adm-after-fallback-wrap');
    if (admCamStream) {
      if (videoEl) videoEl.hidden = false;
      if (fbWrap) fbWrap.hidden = true;
      document.getElementById('adm-cam-status').textContent = 'Live camera active';
    } else {
      if (videoEl) videoEl.hidden = true;
      if (fbWrap) fbWrap.hidden = false;
      document.getElementById('adm-cam-status').textContent = 'Camera fallback mode';
    }
    document.getElementById('btn-adm-retake-photo').hidden = true;
    updateAdminGeofenceUI();
  });

  document.getElementById('btn-confirm-resolve')?.addEventListener('click', async () => {
    if (!admResolveTarget) return;
    const tel = getEffectiveCrewTelemetry();
    if (!tel.ok || !admCapturedAfterDataUrl) {
      showToast('Capture live After-Fix photo within 50 m before resolving');
      return;
    }
    const submitBtn = document.getElementById('btn-confirm-resolve');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Verifying...';
    const mhId = admResolveTarget.id;
    const notes = (document.getElementById('adm-resolve-notes')?.value || '').trim();
    try {
      const resp = await fetch('/api/manhole/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: mhId,
          notes: notes || 'Field crew verified drain clearance',
          reporter_lat: tel.lat,
          reporter_lon: tel.lon,
          distance_m: Number(tel.distM.toFixed(1)),
          capture_mode: 'live_camera',
          demo_override: tel.demo,
          proof_image_base64: admCapturedAfterDataUrl,
        }),
      });
      const res = await resp.json();
      if (!resp.ok) {
        showToast(res.message || res.detail || 'Resolution rejected by 50m geofence policy');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Verify Clearance & Restore Capacity';
        return;
      }
      if (selectedInspectorManhole && selectedInspectorManhole.id === mhId) {
        document.getElementById('adm-mh-actions').hidden = true;
        selectedInspectorManhole = null;
      }
      closeAdminResolveModal();
      const credited = res.awarded_credits?.[0];
      showToast(credited ? `${mhId} cleared · +${credited.credits} Civic Credits awarded to ${credited.citizen_name}` : (res.message || `${mhId} verified cleared & capacity restored`));
      await refreshAdminOverview();
      refreshManholesViewport();
    } catch (err) {
      console.error('Resolve err:', err);
      showToast('Failed to submit field resolution');
      submitBtn.disabled = false;
      submitBtn.textContent = 'Verify Clearance & Restore Capacity';
    }
  });
}

async function openAdminResolveModal(mhId) {
  bindAdminResolveEvents();
  admCapturedAfterDataUrl = null;
  admCrewCoords = null;

  const fromList = blockedManholes.find(m => m.id === mhId);
  admResolveTarget = fromList ? { ...fromList } : (selectedInspectorManhole && selectedInspectorManhole.id === mhId ? { ...selectedInspectorManhole } : { id: mhId, lat: 13.0827, lon: 80.2707, street: 'Chennai Corridor' });

  const backdrop = document.getElementById('admin-resolve-backdrop');
  const subEl = document.getElementById('adm-resolve-sub');
  const beforeImg = document.getElementById('adm-before-img');
  const beforeEmpty = document.getElementById('adm-before-empty');
  const beforeMeta = document.getElementById('adm-before-meta');
  const videoEl = document.getElementById('adm-after-video');
  const previewEl = document.getElementById('adm-after-preview');
  const fallbackWrap = document.getElementById('adm-after-fallback-wrap');
  const camStatus = document.getElementById('adm-cam-status');
  const retakeBtn = document.getElementById('btn-adm-retake-photo');
  const demoChk = document.getElementById('chk-adm-demo-gps');
  const notesInput = document.getElementById('adm-resolve-notes');
  const submitBtn = document.getElementById('btn-confirm-resolve');

  if (subEl) subEl.textContent = `${admResolveTarget.id} · ${admResolveTarget.street || 'Stormwater Inlet'}`;
  if (demoChk) demoChk.checked = false;
  if (notesInput) notesInput.value = '';
  if (submitBtn) submitBtn.textContent = 'Verify Clearance & Restore Capacity';
  if (previewEl) { previewEl.hidden = true; previewEl.src = ''; }
  if (videoEl) videoEl.hidden = false;
  if (retakeBtn) retakeBtn.hidden = true;
  if (fallbackWrap) { fallbackWrap.innerHTML = ''; fallbackWrap.hidden = true; }
  if (beforeImg) beforeImg.hidden = true;
  if (beforeEmpty) { beforeEmpty.hidden = false; beforeEmpty.textContent = 'Loading citizen before photo...'; }
  if (beforeMeta) beforeMeta.textContent = 'Reported: --';
  if (backdrop) backdrop.hidden = false;

  updateAdminGeofenceUI();

  // Fetch authoritative manhole record (coords + before_photo_url)
  try {
    const detail = await fetch(`/api/manholes/${encodeURIComponent(mhId)}`).then(r => r.json());
    if (detail && detail.lat && detail.lon) {
      admResolveTarget = { ...admResolveTarget, ...detail };
      if (subEl) subEl.textContent = `${admResolveTarget.id} · ${admResolveTarget.street || 'Stormwater Inlet'}`;
    }
    const photoSrc = detail.before_photo_url || detail.image_url;
    if (photoSrc && beforeImg && beforeEmpty) {
      beforeImg.src = photoSrc;
      beforeImg.hidden = false;
      beforeEmpty.hidden = true;
    } else if (beforeEmpty) {
      beforeEmpty.textContent = 'No citizen before photo attached';
    }
    if (beforeMeta) {
      const bm = detail.before_meta || {};
      const distTxt = bm.distance_m != null ? ` · ${bm.distance_m} m` : '';
      beforeMeta.textContent = `Reported: ${bm.timestamp || detail.last_reported || '--'}${distTxt}`;
    }
  } catch {
    if (beforeEmpty) beforeEmpty.textContent = 'No citizen before photo attached';
  }

  // Request live GPS
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      pos => {
        admCrewCoords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        updateAdminGeofenceUI();
      },
      () => updateAdminGeofenceUI(),
      { enableHighAccuracy: true, timeout: 6000 },
    );
  }

  // Start rear live camera with camera-only capture fallback
  stopAdminCam();
  if (window.FloodForgeCameraProof) {
    const res = await window.FloodForgeCameraProof.startLiveCamera({
      videoEl,
      fallbackWrapEl: fallbackWrap,
      statusEl: camStatus,
      onFallbackImage: (imgEl, w, h) => {
        const tel = getEffectiveCrewTelemetry();
        if (!tel.ok) {
          showToast('Crew GPS must be within 50 m (or enable Admin Demo GPS Override)');
          return;
        }
        const stamped = window.FloodForgeCameraProof.stampWatermark(imgEl, w, h, {
          mhId: `${admResolveTarget.id} AFTER-FIX`,
          lat: tel.lat,
          lon: tel.lon,
          distanceM: tel.distM,
        });
        admCapturedAfterDataUrl = stamped;
        previewEl.src = stamped;
        previewEl.hidden = false;
        videoEl.hidden = true;
        fallbackWrap.hidden = true;
        if (retakeBtn) retakeBtn.hidden = false;
        updateAdminGeofenceUI();
      },
    });
    admCamStream = res.stream;
  }
}

function renderResolvedAuditsList(audits) {
  const listEl = document.getElementById('list-resolved-audits');
  const countEl = document.getElementById('count-resolved-list');
  if (!listEl || !countEl) return;
  const filtered = (audits || []).filter(a => matchesSearchFilter(a.id, a.street, a.resolution_notes));
  countEl.textContent = filtered.length;
  if (!filtered.length) {
    listEl.innerHTML = `<li class="empty-hint">No field-verified clearance audits recorded yet.</li>`;
    return;
  }
  listEl.innerHTML = filtered.slice(0, 8).map(a => {
    const beforeHtml = a.before_photo_url
      ? `<div class="audit-thumb-box"><span>Before</span><img src="${escapeHtml(a.before_photo_url)}" alt="Before ${escapeHtml(a.id)}" /></div>`
      : `<div class="audit-thumb-box"><span>Before</span><div class="empty-hint" style="padding:10px;">No photo</div></div>`;
    const afterHtml = a.after_photo_url
      ? `<div class="audit-thumb-box"><span>After Cleared</span><img src="${escapeHtml(a.after_photo_url)}" alt="After ${escapeHtml(a.id)}" /></div>`
      : `<div class="audit-thumb-box"><span>After Cleared</span><div class="empty-hint" style="padding:10px;">No photo</div></div>`;
    return `
      <li class="entity-item" style="border-left-color:var(--accent-emerald);">
        <div class="entity-head">
          <span>✅ ${escapeHtml(a.id)}</span>
          <span class="badge-tag badge-verified">CLEARED</span>
        </div>
        <div class="entity-meta">
          ${escapeHtml(a.street || 'Stormwater Inlet')} · ${escapeHtml(a.resolved_at || '')}<br>
          ${escapeHtml(a.resolution_notes || 'Cleared & verified')}
        </div>
        <div class="audit-pair-thumbs">${beforeHtml}${afterHtml}</div>
      </li>
    `;
  }).join('');
}

// --- Road Network & Viewport Manholes ---
const adminLoadedRoadFids = new Set();
let adminRoadsAbort = null;
let adminRoadsTimer = null;
let adminBootSplashHidden = false;
let hoverInspRaf = null;
let pendingHoverInfo = null;

function scheduleHoverInspector(info) {
  pendingHoverInfo = info;
  if (hoverInspRaf) return;
  hoverInspRaf = requestAnimationFrame(() => {
    hoverInspRaf = null;
    if (pendingHoverInfo) showRoadInInspector(pendingHoverInfo);
  });
}

function scheduleAdminRoadsRefresh() {
  clearTimeout(adminRoadsTimer);
  adminRoadsTimer = setTimeout(() => {
    if (adminBootSplashHidden && map.getZoom() < 13) return;
    refreshAdminRoadsViewport();
  }, 240);
}

function refreshAdminRoadsViewport() {
  if (adminRoadsAbort) adminRoadsAbort.abort();
  adminRoadsAbort = new AbortController();

  const b = map.getBounds().pad(0.15);
  const zoom = Math.round(map.getZoom());
  const qs = new URLSearchParams({
    min_lat: b.getSouth().toFixed(6),
    min_lon: b.getWest().toFixed(6),
    max_lat: b.getNorth().toFixed(6),
    max_lon: b.getEast().toFixed(6),
    zoom: String(zoom),
    max_features: '1800',
    include_flooded: '1',
  });

  fetch(`/api/roads/viewport?${qs.toString()}`, { signal: adminRoadsAbort.signal })
    .then(r => r.json())
    .then(data => {
      if (roadSubLayers.length > 4500) {
        roadLayerGroup.clearLayers();
        roadSubLayers = [];
        adminLoadedRoadFids.clear();
        roadGeoLayer = null;
      }

      const incoming = (data.features || []).filter(feat => {
        const fid = Number.isInteger(feat.id) ? feat.id : null;
        if (fid !== null) {
          if (adminLoadedRoadFids.has(fid)) return false;
          adminLoadedRoadFids.add(fid);
        }
        return true;
      });

      if (incoming.length) {
        const layerBatch = L.geoJSON({ type: 'FeatureCollection', features: incoming }, {
          smoothFactor: 1.5,
          style: computeRoadStyle,
          onEachFeature: (feat, layer) => {
            feat._ffFid = Number.isInteger(feat.id) ? feat.id : roadSubLayers.length;
            roadSubLayers.push({ feat, layer });
            layer.on('mouseover', () => {
              if (hoveredRoadLayer) hoveredRoadLayer.setStyle(styleForAdminDepth(hoveredRoadLayer.feature?.properties?._liveDepth ?? 0));
              hoveredRoadLayer = layer;
              layer.setStyle({ color: '#06B6D4', weight: 5, opacity: 1.0 });
              const p = feat.properties || {};
              scheduleHoverInspector({
                name: p.name || p.highway || 'Urban Corridor',
                elevation_msl: p.elevation_msl || 4.0,
                pipe_dia_mm: p.pipe_dia_mm || 350,
                depth_cm: p._liveDepth || 0.0,
              });
            });
            layer.on('mouseout', () => {
              if (hoveredRoadLayer === layer) {
                layer.setStyle(styleForAdminDepth(feat.properties?._liveDepth ?? 0));
                hoveredRoadLayer = null;
              }
            });
            layer.on('click', e => {
              L.DomEvent.stopPropagation(e);
              if (handleDispatchMapPick(e.latlng.lat, e.latlng.lng)) return;
              selectedChartRoadFeature = feat;
              const p = feat.properties || {};
              const focusLbl = document.getElementById('coupling-corridor-lbl');
              const resetBtn = document.getElementById('btn-coupling-reset');
              if (focusLbl) focusLbl.textContent = `Street: ${p.name || 'Urban Corridor'}`;
              if (resetBtn) resetBtn.hidden = false;
              scheduleCouplingChartDraw();
              showRoadInInspector({
                name: p.name || p.highway || 'Urban Corridor',
                elevation_msl: p.elevation_msl || 4.0,
                pipe_dia_mm: p.pipe_dia_mm || 350,
                depth_cm: p._liveDepth || 0.0,
              }, true);
            });
          },
        });
        if (!roadGeoLayer) {
          roadGeoLayer = layerBatch.addTo(roadLayerGroup);
        } else {
          layerBatch.eachLayer(l => roadGeoLayer.addLayer(l));
        }
        refreshAdminFloodCounters();
      }

      if (!adminBootSplashHidden) {
        adminBootSplashHidden = true;
        window.FloodForgeBootSplash?.hide();
      }
    })
    .catch(err => {
      if (err.name !== 'AbortError') {
        console.error('Roads err:', err);
        if (!adminBootSplashHidden) {
          adminBootSplashHidden = true;
          window.FloodForgeBootSplash?.hide();
        }
      }
    });
}

function scheduleManholesRefresh() {
  clearTimeout(mhTimer);
  mhTimer = setTimeout(refreshManholesViewport, 180);
}

function refreshManholesViewport() {
  if (!document.getElementById('lyr-manholes').checked) return;
  if (mhAbort) mhAbort.abort();
  mhAbort = new AbortController();

  const b = map.getBounds().pad(0.15);
  const zoom = Math.round(map.getZoom());
  const qs = new URLSearchParams({
    min_lat: b.getSouth().toFixed(6),
    min_lon: b.getWest().toFixed(6),
    max_lat: b.getNorth().toFixed(6),
    max_lon: b.getEast().toFixed(6),
    zoom: String(zoom),
    limit: '1500',
  });

  fetch(`/api/manholes/viewport?${qs.toString()}`, { signal: mhAbort.signal, priority: 'low' })
    .then(r => r.json())
    .then(data => {
      manholeLayerGroup.clearLayers();
      if (data.mode === 'clusters' && Array.isArray(data.clusters)) {
        data.clusters.forEach(c => {
          const lbl = c.count >= 1000 ? `${(c.count / 1000).toFixed(c.count >= 10000 ? 0 : 1)}k` : String(c.count);
          const cm = L.marker([c.lat, c.lon], {
            icon: L.divIcon({ html: `<div><span>${lbl}</span></div>`, className: 'marker-cluster mh-cluster', iconSize: L.point(32, 32) }),
          });
          cm.on('click', e => {
            L.DomEvent.stopPropagation(e);
            map.setView([c.lat, c.lon], Math.min(18, Math.max(zoom + 2, 15)));
          });
          manholeLayerGroup.addLayer(cm);
        });
      } else if (data.mode === 'points' && Array.isArray(data.manholes)) {
        const radius = zoom >= 17 ? 4.5 : 3.5;
        data.manholes.forEach(mh => {
          const dot = L.circleMarker([mh.lat, mh.lon], {
            radius,
            color: '#0F172A',
            weight: 1.0,
            fillColor: '#F59E0B',
            fillOpacity: 0.9,
          });
          dot.on('click', e => {
            L.DomEvent.stopPropagation(e);
            if (!handleDispatchMapPick(mh.lat, mh.lon)) inspectManholeInCard(mh);
          });
          manholeLayerGroup.addLayer(dot);
        });
      }

      if (Array.isArray(data.blocked)) {
        data.blocked.forEach(mh => {
          const bm = L.marker([mh.lat, mh.lon], {
            icon: L.divIcon({ className: 'manhole-icon mh-blocked', iconSize: [12, 12], iconAnchor: [6, 6] }),
            zIndexOffset: 500,
          });
          bm.on('click', e => {
            L.DomEvent.stopPropagation(e);
            if (!handleDispatchMapPick(mh.lat, mh.lon)) inspectManholeInCard(mh);
          });
          manholeLayerGroup.addLayer(bm);
        });
      }
    })
    .catch(err => { if (err.name !== 'AbortError') console.error('Manhole viewport err:', err); });
}

function renderAdminHospitalsCanvas() {
  if (!allHospitalsGeo) return;
  const zoom = map.getZoom();
  const tier = zoom >= 13 ? 'detail' : 'major';
  if (hospitalsLastZoomTier === tier && hospitalLayerGroup.getLayers().length > 0) return;
  hospitalsLastZoomTier = tier;
  hospitalLayerGroup.clearLayers();

  const feats = allHospitalsGeo.features || [];
  const subset = tier === 'detail'
    ? feats
    : feats.filter((f, idx) => ((f.properties?.type || '').toLowerCase() === 'hospital') || idx % 6 === 0);

  subset.forEach(f => {
    const coords = f.geometry?.coordinates;
    if (!coords || coords.length < 2) return;
    const isHosp = (f.properties?.type || '').toLowerCase() === 'hospital';
    const marker = L.circleMarker([coords[1], coords[0]], {
      radius: tier === 'detail' ? (isHosp ? 5 : 3.5) : 4,
      fillColor: isHosp ? '#DC2626' : '#2563EB',
      color: '#FFFFFF',
      weight: 1.3,
      fillOpacity: 0.9,
    });
    marker.bindPopup(`<b>🏥 ${escapeHtml(f.properties?.name || 'Hospital')}</b>`);
    hospitalLayerGroup.addLayer(marker);
  });
}

function loadHospitalsOnce() {
  fetch('/api/hospitals', { priority: 'low' })
    .then(r => r.json())
    .then(data => {
      allHospitalsGeo = data;
      renderAdminHospitalsCanvas();
    })
    .catch(err => console.error('Hospitals err:', err));
}

// --- Live Nowcast & 0..120m Timeline Scrubber ---
function applyLiveNowcastToControls(nc) {
  const sum = nc.summary || {};
  const fv = nc.fused_vector || {};
  const imd = nc.imd_chennai;
  const cloudPct = Math.round(Number(nc.cloud_cover_pct ?? 0));
  const srcNote = nc.data_source || 'Live Grid';
  const updNote = nc.fetched_at_ist || 'Live';

  document.getElementById('hdr-adm-rain').textContent = `${sum.peak_rain_mm_hr ?? 0} mm/hr`;
  document.getElementById('hdr-adm-wind').textContent = `${fv.speed_kmh ?? '--'} km/h ${fv.compass ?? ''} · ${cloudPct}% Sky`;

  const imdEl = document.getElementById('hdr-adm-imd');
  if (imd && imd.nowcast_bulletin) {
    const lvl = (imd.nowcast_bulletin.warning_level || 'GREEN').toUpperCase();
    imdEl.dataset.level = lvl;
    imdEl.textContent = `RMC ${lvl}`;
    imdEl.title = `${srcNote} (Updated ${updNote}) | ${imd.nowcast_bulletin.summary_text || 'RMC Chennai Bulletin'}`;
  }

  const calNote = document.getElementById('adm-cal-note');
  if (calNote) {
    const rmcTxt = imd?.calibration ? `RMC ${imd.calibration.warning_level} Cal x${imd.calibration.runoff_multiplier}` : 'Live Calibration';
    calNote.textContent = `${srcNote} · ${updNote} · ${rmcTxt}`;
  }

  if (document.getElementById('adm-live-sync').checked) {
    const synced = Math.min(150, Math.max(0, Math.round(sum.peak_rain_mm_hr || 0)));
    document.getElementById('adm-input-rain').value = synced;
    document.getElementById('adm-val-rain').textContent = `${synced} mm/hr`;
    recalculateAdminSimulation();
  }
}

function renderNowcastStep() {
  nowcastTracksGroup.clearLayers();
  if (!latestNowcast) return;
  const horizon = TIMELINE_HORIZONS[timelineStepIdx];
  const originCells = latestNowcast.cloud_cells || latestNowcast.active_cells || [];
  const traj = latestNowcast.trajectory || [];

  let estRain = latestNowcast.summary?.current_rain_mm_hr ?? 0.0;
  if (horizon > 0) {
    const step = traj.find(s => s.horizon_min === horizon);
    if (step) {
      estRain = step.est_rain_mm_hr;
    }
  }
  document.getElementById('adm-tl-rain').textContent = `${Number(estRain).toFixed(1)} mm/hr`;
  document.getElementById('adm-tl-label').textContent = horizon === 0 ? 'Now (0m)' : `+${horizon}m`;

  if (document.getElementById('lyr-nowcast').checked) {
    if (cloudLayer) {
      cloudLayer.setNowcastData(latestNowcast, { lat: 13.0450, lon: 80.2300 });
      cloudLayer.setHorizonMinutes(horizon);
    }
    const paths = {};
    originCells.forEach(c => { paths[c.cell_id] = [[c.lat, c.lon]]; });
    traj.forEach(s => (s.projected_cells || []).forEach(p => { if (paths[p.cell_id]) paths[p.cell_id].push([p.lat, p.lon]); }));
    Object.values(paths).forEach(pts => {
      if (pts.length >= 2) L.polyline(pts, { color: '#1D4ED8', weight: 1.5, dashArray: '4, 5', opacity: 0.45, interactive: false }).addTo(nowcastTracksGroup);
    });
  }

  recalculateAdminSimulation(horizon > 0 ? estRain : null);
  scheduleCouplingChartDraw();
}

function setTimelineStep(idx) {
  timelineStepIdx = Math.max(0, Math.min(TIMELINE_HORIZONS.length - 1, idx));
  document.getElementById('adm-tl-slider').value = String(timelineStepIdx);
  document.querySelectorAll('#adm-tl-ticks .timeline-tick').forEach((t, i) => t.classList.toggle('active', i === timelineStepIdx));
  renderNowcastStep();
}

document.getElementById('adm-tl-slider').addEventListener('input', e => setTimelineStep(parseInt(e.target.value, 10)));
document.querySelectorAll('#adm-tl-ticks .timeline-tick').forEach(btn => {
  btn.addEventListener('click', () => setTimelineStep(parseInt(btn.dataset.stepIdx, 10)));
});
document.getElementById('btn-adm-tl-play').addEventListener('click', () => {
  const playBtn = document.getElementById('btn-adm-tl-play');
  if (timelinePlayTimer) {
    clearInterval(timelinePlayTimer);
    timelinePlayTimer = null;
    playBtn.textContent = '▶ Play';
    playBtn.classList.remove('playing');
  } else {
    playBtn.textContent = '⏸ Pause';
    playBtn.classList.add('playing');
    timelinePlayTimer = setInterval(() => setTimelineStep((timelineStepIdx + 1) % TIMELINE_HORIZONS.length), 1400);
  }
});

async function fetchAdminNowcast() {
  if (nowcastAbort) nowcastAbort.abort();
  nowcastAbort = new AbortController();
  try {
    latestNowcast = await fetch('/api/nowcast?lat=13.0827&lon=80.2707', { signal: nowcastAbort.signal }).then(r => r.json());
    applyLiveNowcastToControls(latestNowcast);
    renderNowcastStep();
  } catch (err) {
    if (err.name !== 'AbortError') console.error('Admin nowcast err:', err);
  }
}

// --- Emergency Dispatch A* Router ---
function toggleDispatchPick(mode) {
  dispatchPickMode = dispatchPickMode === mode ? null : mode;
  document.body.classList.toggle('pick-mode', Boolean(dispatchPickMode));
  document.getElementById('btn-adm-pick-start').classList.toggle('active', dispatchPickMode === 'start');
  document.getElementById('btn-adm-pick-end').classList.toggle('active', dispatchPickMode === 'end');
  const banner = document.getElementById('adm-pick-banner');
  if (dispatchPickMode) {
    banner.textContent = dispatchPickMode === 'start' ? 'Click on map to set Dispatch Origin' : 'Click on map to set Emergency Destination';
    banner.hidden = false;
    if (window.innerWidth <= 768) {
      setAdminMobileSheet('collapsed');
      showToast(banner.textContent);
    }
  } else {
    banner.hidden = true;
  }
}

function handleDispatchMapPick(lat, lon) {
  if (!dispatchPickMode) return false;
  const lbl = `Pin (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
  if (dispatchPickMode === 'start') setDispatchOrigin(lat, lon, lbl);
  else setDispatchDestination(lat, lon, lbl);
  toggleDispatchPick(null);
  if (window.innerWidth <= 768) setAdminMobileSheet('dispatch');
  return true;
}

function setDispatchOrigin(lat, lon, label = '') {
  dispatchStart = [lat, lon];
  document.getElementById('adm-route-start').value = label || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  if (dispatchStartMarker) dispatchLayerGroup.removeLayer(dispatchStartMarker);
  dispatchStartMarker = L.marker(dispatchStart).bindPopup('Dispatch Origin').addTo(dispatchLayerGroup);
  if (dispatchEnd) requestAdminDispatchRoute();
}

function setDispatchDestination(lat, lon, label = '') {
  dispatchEnd = [lat, lon];
  document.getElementById('adm-route-end').value = label || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  if (dispatchEndMarker) dispatchLayerGroup.removeLayer(dispatchEndMarker);
  dispatchEndMarker = L.marker(dispatchEnd).bindPopup('Emergency Destination').addTo(dispatchLayerGroup);
  if (dispatchStart) requestAdminDispatchRoute();
}

async function requestAdminDispatchRoute() {
  if (!dispatchStart || !dispatchEnd) {
    showToast('Set Origin and Destination first');
    return;
  }
  if (routeAbort) routeAbort.abort();
  routeAbort = new AbortController();
  const summaryEl = document.getElementById('adm-route-summary');
  summaryEl.hidden = false;
  summaryEl.innerHTML = 'Computing flood-safe dispatch corridor...';

  const vehicleProfile = document.getElementById('adm-vehicle-profile').value;
  try {
    const res = await fetch('/api/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: routeAbort.signal,
      body: JSON.stringify({
        start_lat: dispatchStart[0],
        start_lon: dispatchStart[1],
        end_lat: dispatchEnd[0],
        end_lon: dispatchEnd[1],
        rain_intensity: simParams.rainIntensity,
        duration_min: simParams.durationMin,
        drain_factor: simParams.drainFactor,
        vehicle_profile: vehicleProfile,
        ward_id: simWardId,
      }),
    }).then(r => r.json());

    if (dispatchNormalPoly) dispatchLayerGroup.removeLayer(dispatchNormalPoly);
    if (dispatchSafePoly) dispatchLayerGroup.removeLayer(dispatchSafePoly);

    if (res.status !== 'success') {
      summaryEl.innerHTML = `<span style="color:#EF4444;">${escapeHtml(res.message || 'Route unavailable')}</span>`;
      return;
    }

    const sCoords = res.safe_route.coordinates.map(c => [c[1], c[0]]);
    const nCoords = res.normal_route.coordinates.map(c => [c[1], c[0]]);
    dispatchSafePoly = L.polyline(sCoords, { color: '#06B6D4', weight: 6, opacity: 0.95 }).addTo(dispatchLayerGroup);
    dispatchNormalPoly = L.polyline(nCoords, { color: '#EF4444', weight: 3, dashArray: '6, 6', opacity: 0.85 }).addTo(dispatchLayerGroup);
    map.fitBounds(dispatchSafePoly.getBounds(), { padding: [55, 55] });

    const s = res.safe_route;
    const n = res.normal_route;
    summaryEl.innerHTML = `
      <div><b style="color:#06B6D4;">Safe (${escapeHtml(vehicleProfile)}):</b> ${s.distance_km} km · ~${s.est_time_min}m · Max ${s.max_depth_cm} cm</div>
      <div style="margin-top:4px; color:var(--text-muted);"><b>Standard:</b> ${n.distance_km} km · ${n.flooded_segments} flooded segments · Max ${n.max_depth_cm} cm</div>
    `;
  } catch (err) {
    if (err.name !== 'AbortError') {
      summaryEl.innerHTML = '<span style="color:#EF4444;">Dispatch route request failed</span>';
    }
  }
}

function bindDispatchAutocomplete(inputId, dropId, onSelect) {
  const input = document.getElementById(inputId);
  const drop = document.getElementById(dropId);
  let t = null;
  input.addEventListener('input', () => {
    clearTimeout(t);
    const q = input.value.trim();
    if (q.length < 3) { drop.hidden = true; return; }
    t = setTimeout(async () => {
      try {
        const items = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q + ' Chennai')}&limit=5`).then(r => r.json());
        drop.innerHTML = '';
        if (!items.length) { drop.hidden = true; return; }
        items.forEach(it => {
          const d = document.createElement('div');
          d.className = 'search-hit';
          const lbl = it.display_name.split(',').slice(0, 3).join(',');
          d.innerHTML = `<span>${escapeHtml(lbl)}</span><span class="search-tag">Chennai</span>`;
          d.addEventListener('click', () => {
            onSelect(parseFloat(it.lat), parseFloat(it.lon), lbl);
            drop.hidden = true;
          });
          drop.appendChild(d);
        });
        drop.hidden = false;
      } catch { }
    }, 280);
  });
}

bindDispatchAutocomplete('adm-route-start', 'adm-drop-start', setDispatchOrigin);
bindDispatchAutocomplete('adm-route-end', 'adm-drop-end', setDispatchDestination);
document.getElementById('btn-adm-pick-start').addEventListener('click', () => toggleDispatchPick('start'));
document.getElementById('btn-adm-pick-end').addEventListener('click', () => toggleDispatchPick('end'));
document.getElementById('btn-adm-dispatch').addEventListener('click', requestAdminDispatchRoute);
document.getElementById('adm-vehicle-profile').addEventListener('change', () => { if (dispatchStart && dispatchEnd) requestAdminDispatchRoute(); });
document.getElementById('btn-adm-clear-route').addEventListener('click', () => {
  dispatchStart = null;
  dispatchEnd = null;
  document.getElementById('adm-route-start').value = '';
  document.getElementById('adm-route-end').value = '';
  document.getElementById('adm-route-summary').hidden = true;
  dispatchLayerGroup.clearLayers();
  dispatchStartMarker = null;
  dispatchEndMarker = null;
  dispatchSafePoly = null;
  dispatchNormalPoly = null;
});

map.on('click', e => handleDispatchMapPick(e.latlng.lat, e.latlng.lng));

// --- Layer Switch Checkboxes ---
document.getElementById('lyr-roads').addEventListener('change', e => {
  if (e.target.checked) map.addLayer(roadLayerGroup);
  else map.removeLayer(roadLayerGroup);
});
document.getElementById('lyr-manholes').addEventListener('change', e => {
  if (e.target.checked) { map.addLayer(manholeLayerGroup); refreshManholesViewport(); }
  else map.removeLayer(manholeLayerGroup);
});
document.getElementById('lyr-hospitals').addEventListener('change', e => {
  if (e.target.checked) map.addLayer(hospitalLayerGroup);
  else map.removeLayer(hospitalLayerGroup);
});
document.getElementById('lyr-nowcast').addEventListener('change', e => {
  if (e.target.checked) {
    map.addLayer(nowcastLayerGroup);
    map.addLayer(nowcastTracksGroup);
    cloudLayer?.setVisible(true);
    renderNowcastStep();
  } else {
    cloudLayer?.setVisible(false);
    map.removeLayer(nowcastLayerGroup);
    map.removeLayer(nowcastTracksGroup);
  }
});
document.getElementById('lyr-wards')?.addEventListener('change', e => {
  if (e.target.checked) {
    map.addLayer(wardLayerGroup);
    loadAdminWardBoundaries();
  } else {
    map.removeLayer(wardLayerGroup);
  }
});

// --- Omnibox Search (Streets, Localities & GCC-MH-IDs) ---
const searchInput = document.getElementById('admin-search');
const searchDrop = document.getElementById('admin-search-results');
const clearSearchBtn = document.getElementById('btn-clear-search');
let searchTimer = null;

clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  sidebarFilterQuery = '';
  clearSearchBtn.hidden = true;
  searchDrop.hidden = true;
  renderCitizenReportsList();
  renderFloodedStreetsList();
});

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  sidebarFilterQuery = q.toLowerCase();
  renderCitizenReportsList();
  renderFloodedStreetsList();
  clearSearchBtn.hidden = !q;
  if (q.length < 2) { searchDrop.hidden = true; return; }

  if (q.toLowerCase().startsWith('gcc-mh-')) {
    fetch(`/api/manholes/${encodeURIComponent(q.toUpperCase())}`)
      .then(r => (r.ok ? r.json() : null))
      .then(mh => {
        if (!mh) return;
        searchDrop.innerHTML = '';
        const div = document.createElement('div');
        div.className = 'search-hit';
        div.innerHTML = `<span>🕳️ ${escapeHtml(mh.id)} (${escapeHtml(mh.street)})</span><span class="search-tag">${escapeHtml(mh.status)}</span>`;
        div.addEventListener('click', () => {
          map.flyTo([mh.lat, mh.lon], 18, { duration: 0.6 });
          inspectManholeInCard(mh);
          searchDrop.hidden = true;
        });
        searchDrop.appendChild(div);
        searchDrop.hidden = false;
      })
      .catch(() => { });
    return;
  }

  if (q.length >= 3) {
    searchTimer = setTimeout(async () => {
      try {
        const items = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q + ' Chennai')}&limit=5`).then(r => r.json());
        searchDrop.innerHTML = '';
        items.forEach(it => {
          const div = document.createElement('div');
          div.className = 'search-hit';
          const lbl = it.display_name.split(',').slice(0, 3).join(',');
          div.innerHTML = `<span>📍 ${escapeHtml(lbl)}</span><span class="search-tag">Chennai</span>`;
          div.addEventListener('click', () => {
            map.flyTo([parseFloat(it.lat), parseFloat(it.lon)], 16, { duration: 0.6 });
            searchDrop.hidden = true;
          });
          searchDrop.appendChild(div);
        });
        searchDrop.hidden = !items.length;
      } catch { }
    }, 280);
  }
});

// --- 0-180m Drainage Coupling Chart Renderer (<16ms Canvas) ---
function scheduleCouplingChartDraw() {
  if (chartRafPending) return;
  chartRafPending = true;
  requestAnimationFrame(() => {
    chartRafPending = false;
    renderDrainageCouplingChart();
  });
}

function computeCouplingSeries() {
  const horizons = [0, 15, 30, 45, 60, 90, 120, 180];
  const siltPct = parseFloat(document.getElementById('adm-input-silt')?.value || '50');
  const durationMin = parseFloat(document.getElementById('adm-input-duration')?.value || '60');
  const sliderRain = parseFloat(document.getElementById('adm-input-rain')?.value || '25');
  const liveSync = Boolean(document.getElementById('adm-live-sync')?.checked);
  const baseDrainFactor = Math.max(0.05, 1.0 - (siltPct / 100.0) * 0.9);

  // Use selected street parameters or representative low-lying Chennai feeder corridor
  const feat = selectedChartRoadFeature;
  const p = feat?.properties || {};
  const elev = Math.max(1.0, parseFloat(p.elevation_msl || 3.4));
  const runoffCoeff = parseFloat(p.runoff_coeff || 0.78);
  const dia = parseInt(p.pipe_dia_mm || 600, 10);
  const baseIntake = dia >= 1200 ? 32.0 : (dia >= 900 ? 20.0 : (dia >= 600 ? 12.0 : 6.0));
  const roadArea = 1200.0;
  const gravityMult = elev < 3.5 ? 0.40 : (elev < 6.5 ? 0.75 : 1.15);
  const poolingMult = 1.0 + (1.8 / Math.pow(elev, 0.65));

  const isStreetBlocked = feat ? hasNearbyBlockedManhole(feat.geometry?.coordinates) : false;
  const cityChokeFactor = feat
    ? (isStreetBlocked ? Math.min(baseDrainFactor, 0.08) : baseDrainFactor)
    : baseDrainFactor * Math.max(0.42, 1.0 - blockedManholes.length * 0.025);

  const drainRateLps = baseIntake * cityChokeFactor * gravityMult;
  const drainCapMmHr = Math.round(((drainRateLps * 3600.0) / (roadArea * runoffCoeff)) * 10) / 10;

  const nc = latestNowcast;
  const trajMap = new Map();
  if (nc) {
    trajMap.set(0, Number(nc.summary?.current_rain_mm_hr ?? 0));
    (nc.trajectory || []).forEach(s => trajMap.set(Number(s.horizon_min), Number(s.est_rain_mm_hr ?? 0)));
  }

  const ncPeak = nc ? Math.max(1.0, Number(nc.summary?.peak_rain_mm_hr || 0)) : sliderRain;
  const rows = horizons.map((h, idx) => {
    let rainMmHr = sliderRain;
    if (nc && trajMap.has(h)) {
      const rawNc = trajMap.get(h);
      if (liveSync) {
        rainMmHr = rawNc;
      } else {
        // Scale slider storm intensity dynamically along forecast profile
        const shape = Math.max(0.25, rawNc / ncPeak);
        rainMmHr = Math.round(sliderRain * Math.min(1.25, shape) * 10) / 10;
      }
    } else if (!nc) {
      const bell = [0.65, 0.85, 1.0, 1.05, 0.95, 0.75, 0.55, 0.35][idx];
      rainMmHr = Math.round(sliderRain * bell * 10) / 10;
    }

    const effDurationMin = Math.max(15, durationMin * (0.45 + 0.55 * (idx / (horizons.length - 1))));
    const runoffLps = (rainMmHr / 3600.0) * roadArea * runoffCoeff;
    const netInflow = Math.max(0.0, runoffLps - drainRateLps);
    const excessLiters = netInflow * (effDurationMin * 60.0) * (isStreetBlocked ? poolingMult * 1.45 : poolingMult);
    const surcharge = (isStreetBlocked && rainMmHr > 0) ? 4.5 : 0.0;
    const depthCm = Math.round(((excessLiters / roadArea) * 0.1 + surcharge) * 10) / 10;

    return {
      horizon: h,
      label: h === 0 ? 'Now' : `+${h}m`,
      rain: Math.round(rainMmHr * 10) / 10,
      cap: drainCapMmHr,
      depth: depthCm,
    };
  });

  return { rows, drainCapMmHr };
}

function renderDrainageCouplingChart() {
  const canvas = document.getElementById('coupling-chart-canvas');
  if (!canvas) return;
  const wrap = canvas.parentElement;
  const w = wrap ? wrap.clientWidth : 280;
  const h = wrap ? wrap.clientHeight : 108;
  if (w < 20 || h < 20) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const gridCol = isDark ? '#27272A' : '#F1F5F9';
  const axisCol = isDark ? '#A1A1AA' : '#64748B';

  const { rows, drainCapMmHr } = computeCouplingSeries();
  const capBadge = document.getElementById('coupling-cap-badge');
  if (capBadge) capBadge.textContent = `Cap: ${drainCapMmHr} mm/hr`;

  const padL = 24;
  const padR = 24;
  const padT = 8;
  const padB = 18;
  const plotW = Math.max(10, w - padL - padR);
  const plotH = Math.max(10, h - padT - padB);

  const maxRain = Math.max(40, drainCapMmHr * 1.25, ...rows.map(r => r.rain));
  const maxDepth = Math.max(15, ...rows.map(r => r.depth));

  ctx.clearRect(0, 0, w, h);

  // 1. Horizontal subtle gridlines (#F1F5F9 light)
  ctx.strokeStyle = gridCol;
  ctx.lineWidth = 1;
  for (let g = 0; g <= 3; g++) {
    const gy = padT + (plotH * g) / 3;
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(padL + plotW, gy);
    ctx.stroke();
  }

  // Left axis labels (mm/h) & Right axis labels (cm)
  ctx.font = '600 9px "JetBrains Mono", monospace';
  ctx.fillStyle = axisCol;
  ctx.textAlign = 'right';
  ctx.fillText(String(Math.round(maxRain)), padL - 3, padT + 7);
  ctx.fillText('0', padL - 3, padT + plotH);
  ctx.textAlign = 'left';
  ctx.fillText(`${Math.round(maxDepth)}c`, padL + plotW + 3, padT + 7);

  const n = rows.length;
  const stepX = plotW / n;
  const activeHorizon = TIMELINE_HORIZONS[timelineStepIdx] ?? 0;

  // 2. Projected Rainfall Bars (rgba(29, 78, 216, 0.22))
  lastChartPoints = [];
  rows.forEach((row, i) => {
    const cx = padL + stepX * (i + 0.5);
    const barW = Math.max(8, stepX * 0.56);
    const barH = (row.rain / maxRain) * plotH;
    const bx = cx - barW / 2;
    const by = padT + plotH - barH;
    const isActive = row.horizon === activeHorizon || i === chartHoverIdx;

    ctx.fillStyle = isActive ? 'rgba(29, 78, 216, 0.36)' : 'rgba(29, 78, 216, 0.22)';
    ctx.fillRect(bx, by, barW, barH);

    const dy = padT + plotH - (row.depth / maxDepth) * plotH;
    lastChartPoints.push({ ...row, x: cx, y: dy });

    // Axis labels (show cleanly without crowding)
    if (row.horizon === 0 || row.horizon === 30 || row.horizon === 60 || row.horizon === 120 || row.horizon === 180) {
      ctx.fillStyle = isActive ? (isDark ? '#FAFAFA' : '#0F172A') : axisCol;
      ctx.textAlign = 'center';
      const shortLbl = row.horizon === 0 ? 'Now' : (row.horizon === 120 ? '+2h' : (row.horizon === 180 ? '+3h' : row.label));
      ctx.fillText(shortLbl, cx, h - 4);
    }
  });

  // 3. Effective Drain Intake Capacity Dashed Line (#047857)
  const capY = Math.max(padT, Math.min(padT + plotH, padT + plotH - (drainCapMmHr / maxRain) * plotH));
  ctx.save();
  ctx.strokeStyle = isDark ? '#34D399' : '#047857';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, capY);
  ctx.lineTo(padL + plotW, capY);
  ctx.stroke();
  ctx.restore();

  // 4. Current Time Vertical Marker synced with Timeline Scrubber
  const activePt = lastChartPoints.find(pt => pt.horizon === activeHorizon);
  if (activePt) {
    ctx.save();
    ctx.strokeStyle = '#1D4ED8';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(activePt.x, padT);
    ctx.lineTo(activePt.x, padT + plotH);
    ctx.stroke();
    ctx.restore();
  }

  // 5. Road Water Depth Curve (#B91C1C if peak > 7cm, #B45309 if 1.5-7cm, #047857 otherwise)
  const peakDepth = Math.max(...rows.map(r => r.depth));
  const curveColor = peakDepth > 7.0 ? '#B91C1C' : (peakDepth >= 1.5 ? '#B45309' : '#047857');
  ctx.save();
  ctx.strokeStyle = curveColor;
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  lastChartPoints.forEach((pt, idx) => {
    if (idx === 0) ctx.moveTo(pt.x, pt.y);
    else {
      const prev = lastChartPoints[idx - 1];
      const midX = (prev.x + pt.x) * 0.5;
      ctx.quadraticCurveTo(prev.x, prev.y, midX, (prev.y + pt.y) * 0.5);
      if (idx === lastChartPoints.length - 1) ctx.lineTo(pt.x, pt.y);
    }
  });
  ctx.stroke();

  lastChartPoints.forEach((pt, i) => {
    ctx.fillStyle = i === chartHoverIdx || pt.horizon === activeHorizon ? '#FFFFFF' : curveColor;
    ctx.strokeStyle = curveColor;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, i === chartHoverIdx ? 3.8 : 2.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });
  ctx.restore();
}

(function bindCouplingChartInteractions() {
  const canvas = document.getElementById('coupling-chart-canvas');
  const tip = document.getElementById('coupling-chart-tooltip');
  const resetBtn = document.getElementById('btn-coupling-reset');
  const focusLbl = document.getElementById('coupling-corridor-lbl');

  resetBtn?.addEventListener('click', () => {
    selectedChartRoadFeature = null;
    if (focusLbl) focusLbl.textContent = 'Focus: City Critical Corridor';
    resetBtn.hidden = true;
    scheduleCouplingChartDraw();
  });

  canvas?.addEventListener('mousemove', e => {
    if (!lastChartPoints.length) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let bestIdx = 0;
    let bestDist = Infinity;
    lastChartPoints.forEach((pt, i) => {
      const d = Math.abs(mx - pt.x);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    });
    chartHoverIdx = bestIdx;
    const pt = lastChartPoints[bestIdx];
    if (tip && pt) {
      tip.innerHTML = `<b>${pt.label}</b> · Rain ${pt.rain} mm/h<br>Cap ${pt.cap} mm/h · Depth <b>${pt.depth} cm</b>`;
      tip.hidden = false;
    }
    scheduleCouplingChartDraw();
  });

  canvas?.addEventListener('mouseleave', () => {
    chartHoverIdx = -1;
    if (tip) tip.hidden = true;
    scheduleCouplingChartDraw();
  });

  window.addEventListener('resize', scheduleCouplingChartDraw);
})();

let adminWardsLoaded = false;
let adminWardSummaryMap = {};
let selectedAdminWardLayer = null;

async function refreshAdminWardSummary() {
  try {
    const res = await fetch('/api/wards/summary', { priority: 'low' });
    if (!res.ok) return;
    const data = await res.json();
    adminWardSummaryMap = data?.wards || {};
  } catch {}
}

async function loadAdminWardBoundaries() {
  if (adminWardsLoaded) {
    await refreshAdminWardSummary();
    return;
  }
  adminWardsLoaded = true;
  const baseStyle = { color: '#475569', weight: 1, dashArray: '4 4', fillColor: '#64748B', fillOpacity: 0.04 };
  try {
    const [wRes] = await Promise.all([fetch('/api/wards', { priority: 'low' }), refreshAdminWardSummary()]);
    if (!wRes.ok) return;
    const geo = await wRes.json();
    wardLayerGroup.clearLayers();
    wardGeoFeaturesById.clear();

    const computeBbox = geom => {
      let minLon = 180, minLat = 90, maxLon = -180, maxLat = -90;
      const scan = arr => {
        if (!Array.isArray(arr) || !arr.length) return;
        if (typeof arr[0] === 'number') {
          if (arr[0] < minLon) minLon = arr[0];
          if (arr[0] > maxLon) maxLon = arr[0];
          if (arr[1] < minLat) minLat = arr[1];
          if (arr[1] > maxLat) maxLat = arr[1];
          return;
        }
        for (let i = 0; i < arr.length; i++) scan(arr[i]);
      };
      scan(geom?.coordinates);
      return [minLon, minLat, maxLon, maxLat];
    };

    const sortedWards = [];
    const wLayer = L.geoJSON(geo, {
      smoothFactor: 1.5,
      style: () => baseStyle,
      onEachFeature: (feat, lyr) => {
        const p = feat.properties || {};
        const wid = parseInt(p.ward_id, 10);
        if (wid > 0) {
          wardGeoFeaturesById.set(wid, {
            props: p,
            geometry: feat.geometry,
            bbox: computeBbox(feat.geometry),
            layer: lyr,
          });
          sortedWards.push(p);
        }
        lyr.on('click', async e => {
          if (handleDispatchMapPick(e.latlng.lat, e.latlng.lng)) return;
          L.DomEvent.stopPropagation(e);
          if (selectedAdminWardLayer && selectedAdminWardLayer !== lyr) {
            selectedAdminWardLayer.setStyle(baseStyle);
          }
          selectedAdminWardLayer = lyr;
          lyr.setStyle({ color: '#1D4ED8', weight: 2.2, dashArray: '', fillColor: '#3B82F6', fillOpacity: 0.14 });
          await refreshAdminWardSummary();
          const s = adminWardSummaryMap[String(p.ward_id)] || {};
          const html = `
            <div style="font-family:Inter,sans-serif;font-size:12px;line-height:1.5;">
              <strong>Ward #${p.ward_id} — ${escapeHtml(p.zone_name || 'Chennai')}</strong><br>
              <span>Avg Depth: <b>${s.avg_depth_cm ?? 0} cm</b> (Max ${s.max_depth_cm ?? 0} cm)</span><br>
              <span>Flooded Streets: <b>${s.flooded_roads ?? 0}</b> / ${s.road_count ?? 0}</span><br>
              <span>Open Blocked Drains: <b>${s.blocked_manholes ?? 0}</b></span>
              <button type="button" class="ward-sim-btn" data-sim-ward-id="${p.ward_id}">Simulate Rain in Ward #${p.ward_id}</button>
            </div>
          `;
          lyr.bindPopup(html).openPopup(e.latlng);
        });
      },
    });
    wardLayerGroup.addLayer(wLayer);
    wLayer.bringToBack();

    const sel = document.getElementById('adm-sim-ward');
    if (sel && sortedWards.length) {
      sortedWards.sort((a, b) => (a.ward_id || 0) - (b.ward_id || 0));
      sel.innerHTML = '<option value="">Choose a GCC Ward (1–200)...</option>' +
        sortedWards.map(w => `<option value="${w.ward_id}">Ward #${w.ward_id} — ${escapeHtml(w.zone_name || w.ward_name || 'Chennai')}</option>`).join('');
      if (simWardId) sel.value = String(simWardId);
    }
  } catch (err) {
    adminWardsLoaded = false;
    console.error('Admin ward boundaries err:', err);
  }
}

// --- Boot Operational Command Center ---
window.FloodForgeBootSplash?.setProgress(52, 'Streaming viewport roads & drainage telemetry...');
map.on('moveend', () => {
  scheduleManholesRefresh();
  scheduleAdminRoadsRefresh();
});
map.on('zoomend', () => {
  updateAdminRoadZoomLod();
  renderAdminHospitalsCanvas();
});
scheduleCouplingChartDraw();
refreshAdminOverview();
refreshManholesViewport();
refreshAdminRoadsViewport();
fetchAdminNowcast();
setTimeout(() => {
  loadHospitalsOnce();
  if (document.getElementById('lyr-wards')?.checked) {
    loadAdminWardBoundaries();
  }
}, 220);
