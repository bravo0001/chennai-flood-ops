import { RoleManager } from './roleManager.js?v=20261222a';
import { MapController } from './mapController.js?v=20261222a';
import { TimelineController } from './timelineController.js?v=20261222a';
import { RoutingController } from './routingController.js?v=20261222a';
import { TelemetryDrawer } from './telemetryDrawer.js?v=20261222a';
import { initFloodForgeTour } from './tourController.js?v=20261222a';

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast-banner');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

const roleMgr = new RoleManager();

const mapCtrl = new MapController({
  spatialMode: 'citizen',
  onRoadInspect: (info, openCard, fromRefresh) => telemetryDrawer.updateStreetAudit(info, openCard, fromRefresh),
  onManholeSelect: mh => telemetryDrawer.openManholeCard(mh),
  onContextAction: (lat, lon) => {
    routingCtrl.handleMapPickIfActive(lat, lon);
  },
  onNearbyUpdate: data => {
    telemetryDrawer.updateNearbyHospitalsCard(data);
    telemetryDrawer.refreshRewardsWallet(false);
    window.FloodForgeBootSplash?.setProgress(72, 'Loaded local hospitals & 2 km drain network...');
  },
  onDataReady: kind => {
    if (kind === 'roads') {
      const skel = document.getElementById('loading-skeleton');
      if (skel) skel.hidden = true;
      window.FloodForgeBootSplash?.hide();
      recalculateSimulation();
    }
  },
});

const timelineCtrl = new TimelineController({
  mapController: mapCtrl,
  onHorizonApply: (horizonMin, estRain) => {
    if (horizonMin > 0 && estRain !== null) {
      recalculateSimulation(estRain);
    } else {
      recalculateSimulation();
    }
  },
  onNowcastUpdate: nc => {
    updatePlainAreaStatus(nc);
    const peakRain = Number(nc?.summary?.peak_rain_mm_hr ?? 0);
    const activeRain = Math.max(0, Math.min(150, Math.round(peakRain)));
    if (timelineCtrl.stepIdx === 0) {
      recalculateSimulation(activeRain);
    }
  },
});

const routingCtrl = new RoutingController({
  mapController: mapCtrl,
  timelineController: timelineCtrl,
  onToast: showToast,
});

const telemetryDrawer = new TelemetryDrawer({
  mapController: mapCtrl,
  routingController: routingCtrl,
  onDrainageOverride: () => recalculateSimulation(),
  onToast: showToast,
});

// Plain-English Area Status Pill in Header
function updatePlainAreaStatus(nc) {
  const pill = document.getElementById('citizen-area-status');
  const txt = document.getElementById('area-status-text');
  if (!pill || !txt) return;

  const peakRain = Number(nc?.summary?.peak_rain_mm_hr ?? 0);
  const cloudPct = Number(nc?.cloud_cover_pct ?? 0);
  const fetchedIst = nc?.fetched_at_ist ? ` · Updated ${nc.fetched_at_ist}` : '';
  const imdLevel = ((nc?.imd_chennai?.nowcast_bulletin?.warning_level) || 'GREEN').toUpperCase();

  let level = 'GREEN';
  let summary = `Clear Sky • ${Math.round(cloudPct)}% Cloud Cover (Live)`;

  if (imdLevel === 'RED' || peakRain >= 35) {
    level = 'RED';
    summary = 'Area Status: Heavy Rain Alert • Avoid Low Roads';
  } else if (imdLevel === 'AMBER' || peakRain >= 12) {
    level = 'AMBER';
    summary = 'Area Status: Rain Alert • Watch for Waterlogging';
  } else if (peakRain >= 1.5) {
    level = 'GREEN';
    summary = 'Area Status: Mostly Clear • Light Rain Expected';
  } else if (cloudPct >= 15) {
    level = 'GREEN';
    summary = `Area Status: Passable • ${Math.round(cloudPct)}% Cloud Cover (Live)`;
  }

  pill.dataset.level = level;
  pill.title = `${nc?.data_source || 'Live Open-Meteo Spatial Grid'}${fetchedIst}`;
  txt.textContent = summary;
}

// Debounced simulation recalculation (250ms debounce prevents rapid-scrubbing races)
let simDebounceTimer = null;
function recalculateSimulation(overrideRain = null, delayMs = 250) {
  clearTimeout(simDebounceTimer);
  simDebounceTimer = setTimeout(async () => {
    const horizonMin = timelineCtrl.horizons[timelineCtrl.stepIdx] || 0;
    const livePeak = Number(timelineCtrl.latestNowcast?.summary?.peak_rain_mm_hr ?? 5);
    const rainIntensity = overrideRain !== null ? Number(overrideRain) : Math.max(0, livePeak);

    const localHotspots = mapCtrl.applySimulation({ rainIntensity, durationMin: 60, drainFactor: 0.5 });
    telemetryDrawer.updateHotspotsList(localHotspots);
    mapCtrl.refreshSelectedRoad();

    const serverHotspots = await mapCtrl.fetchSimulatedHazards({
      rainIntensity,
      durationMin: 60,
      drainFactor: 0.5,
      useNowcast: horizonMin > 0,
      horizonMin,
    });
    if (serverHotspots) {
      telemetryDrawer.updateHotspotsList(serverHotspots);
      mapCtrl.refreshSelectedRoad();
    }
    if (routingCtrl.startCoords && routingCtrl.endCoords) {
      routingCtrl.requestSafeRoute();
    }
  }, delayMs);
}

function openStreetViewModal(lat, lon, label = '') {
  if (!mapCtrl.isInsideChennai(lat, lon)) {
    showToast('Street View is available for streets inside Chennai');
    return;
  }
  const modal = document.getElementById('streetview-modal');
  const iframe = document.getElementById('sv-iframe');
  const lbl = document.getElementById('sv-location-label');
  const ext = document.getElementById('sv-external-link');
  lbl.textContent = label || 'Chennai Street';
  iframe.src = `https://maps.google.com/maps?q=&layer=c&cbll=${lat.toFixed(6)},${lon.toFixed(6)}&cbp=11,0,0,0,0&output=svembed`;
  ext.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat.toFixed(6)},${lon.toFixed(6)}`;
  modal.hidden = false;
}

function initShellControls() {
  const leftDock = document.getElementById('left-command-dock');
  const edgeLeftBtn = document.getElementById('btn-edge-left-dock');
  edgeLeftBtn?.addEventListener('click', () => {
    const collapsed = leftDock.classList.toggle('collapsed');
    document.body.classList.toggle('left-collapsed', collapsed);
    edgeLeftBtn.textContent = collapsed ? '›' : '‹';
    edgeLeftBtn.setAttribute('aria-expanded', String(!collapsed));
  });

  const locSel = document.getElementById('select-locality');
  locSel?.addEventListener('change', () => {
    const [la, lo] = locSel.value.split(',').map(Number);
    const label = locSel.options[locSel.selectedIndex].text.trim();
    mapCtrl.setUserLocation(la, lo, label, true);
  });

  document.getElementById('btn-recenter-zone')?.addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('Location detection is unavailable in this browser');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      pos => {
        if (!mapCtrl.isInsideChennai(pos.coords.latitude, pos.coords.longitude)) {
          showToast('Your GPS is outside Chennai — staying on selected neighborhood');
          return;
        }
        mapCtrl.setUserLocation(pos.coords.latitude, pos.coords.longitude, 'My Current Location', true);
        showToast('Updated map to your current location');
      },
      () => showToast('Location access blocked — pick a neighborhood from the list')
    );
  });

  mapCtrl.onOutOfBounds = msg => showToast(msg);
  mapCtrl.onReportSpotPicked = (lat, lon) => telemetryDrawer.openReportModal(null, { lat, lon });
  mapCtrl.onStreetViewRequest = (lat, lon, label) => openStreetViewModal(lat, lon, label);
  mapCtrl.onNowcastLayerShow = () => timelineCtrl.renderStepOverlay();

  // Floating Top-Right Map Layers Pill & Popover
  const layersBtn = document.getElementById('btn-map-layers');
  const layersPopover = document.getElementById('map-layers-popover');
  const closeLayersBtn = document.getElementById('btn-close-layers');
  const setLayersPopoverOpen = open => {
    if (!layersBtn || !layersPopover) return;
    layersPopover.hidden = !open;
    layersBtn.setAttribute('aria-expanded', String(open));
  };
  layersBtn?.addEventListener('click', e => {
    e.stopPropagation();
    setLayersPopoverOpen(layersPopover.hidden);
  });
  closeLayersBtn?.addEventListener('click', () => setLayersPopoverOpen(false));
  document.addEventListener('click', e => {
    if (layersPopover && !layersPopover.hidden && !e.target.closest('#layers-fab-wrap')) {
      setLayersPopoverOpen(false);
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && layersPopover && !layersPopover.hidden) {
      setLayersPopoverOpen(false);
    }
  });

  const svBtn = document.getElementById('btn-street-view');
  const svModal = document.getElementById('streetview-modal');
  svBtn?.addEventListener('click', () => {
    const next = !mapCtrl.streetViewMode;
    mapCtrl.setStreetViewMode(next);
    svBtn.setAttribute('aria-pressed', String(next));
    if (next) {
      showToast('Street View ON: Tap any street to view 360°');
    } else {
      svModal.hidden = true;
      document.getElementById('sv-iframe').src = 'about:blank';
    }
  });
  document.getElementById('btn-close-sv')?.addEventListener('click', () => {
    svModal.hidden = true;
    document.getElementById('sv-iframe').src = 'about:blank';
  });
  window.openFloodForgeStreetView = openStreetViewModal;
}

// Boot Citizen Safe Map
window.FloodForgeBootSplash?.setProgress(48, 'Loading local street network & hospitals...');
roleMgr.init();
mapCtrl.init();
timelineCtrl.init();
routingCtrl.init();
telemetryDrawer.init();
initShellControls();
initFloodForgeTour({
  portal: 'citizen',
  mapController: mapCtrl,
  onToast: showToast,
});
