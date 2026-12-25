import { RoleManager } from './roleManager.js?v=20261222a';
import { MapController } from './mapController.js?v=20261225b';
import { TimelineController } from './timelineController.js?v=20261222a';
import { RoutingController } from './routingController.js?v=20261224a';
import { TelemetryDrawer } from './telemetryDrawer.js?v=20261224f';
import { initFloodForgeTour } from './tourController.js?v=20261224f';
import { AppShellRouter } from './appShell.js?v=20261224f';

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast-banner');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

const roleMgr = new RoleManager({
  onThemeChange: theme => window.floodForgeAppShell?.syncThemeToFrames(theme),
});

const mapCtrl = new MapController({
  spatialMode: 'citizen',
  onRoadInspect: (info, openCard, fromRefresh) => telemetryDrawer.updateStreetAudit(info, openCard, fromRefresh),
  onManholeSelect: mh => (
    window.innerWidth <= 768
      ? telemetryDrawer.inspectManholeMobile(mh)
      : telemetryDrawer.openManholeCard(mh)
  ),
  onProblemPinSelect: (mh, opts) => telemetryDrawer.inspectManholeMobile(mh, opts),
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

  const mobDot = document.getElementById('mobile-summary-dot');
  if (mobDot) {
    mobDot.style.background = level === 'RED' ? 'var(--crimson)' : (level === 'AMBER' ? 'var(--amber)' : 'var(--emerald)');
  }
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
    mobileSheetState.syncSummary(label);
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
        mobileSheetState.syncSummary('My Current Location');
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

  document.querySelectorAll('#map-pin-filters .pin-filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#map-pin-filters .pin-filter-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      mapCtrl.setProblemFilter(chip.dataset.pinFilter || 'all');
    });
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

// Interchangeable Mobile Bottom Sheet Manager & Responsive Menu (<= 768px)
const VALID_MOBILE_SHEETS = new Set(['collapsed', 'location', 'route', 'telemetry', 'forecast']);
const mobileSheetState = {
  activeSheet: 'collapsed',

  set(nextSheet) {
    const target = VALID_MOBILE_SHEETS.has(nextSheet) ? nextSheet : 'collapsed';
    this.activeSheet = target;
    document.body.dataset.mobileSheet = target;

    const dockTitle = document.getElementById('mobile-dock-sheet-title');
    if (dockTitle) {
      dockTitle.textContent = target === 'route' ? '🧭 Find a Safe Route' : '📍 Your Location & Nearby Care';
    }

    if (window.innerWidth <= 768 && target !== 'telemetry') {
      const sc = document.getElementById('street-card');
      if (sc && !sc.hidden) {
        sc.hidden = true;
        mapCtrl.clearSelectedRoad?.();
      }
    }

    // Close mobile menu drawer whenever sheet changes
    const drawer = document.getElementById('mobile-nav-drawer');
    const menuBtn = document.getElementById('btn-mobile-menu');
    if (drawer && !drawer.hidden) {
      drawer.hidden = true;
      menuBtn?.setAttribute('aria-expanded', 'false');
    }

    // Update sticky 3-tab bottom nav highlights (Map | Route | Rewards)
    const activeTab = target === 'route' ? 'route' : 'map';
    document.querySelectorAll('#mobile-bottom-nav .mob-nav-item[data-mob-tab]').forEach(btn => {
      const isAct = btn.dataset.mobTab === activeTab;
      btn.classList.toggle('is-active', isAct);
      if (btn.tagName === 'BUTTON') {
        btn.setAttribute('aria-pressed', String(isAct));
      }
    });
  },

  syncSummary(areaLabel = null, safetyText = null) {
    const areaEl = document.getElementById('mobile-summary-area');
    const subEl = document.getElementById('mobile-summary-sub');
    if (areaEl && areaLabel) {
      areaEl.textContent = String(areaLabel).split(',')[0].trim();
    }
    if (subEl && safetyText) {
      subEl.textContent = safetyText;
    }
  },
};
window.floodForgeMobileSheet = mobileSheetState;

function initMobileShell() {
  mobileSheetState.set('collapsed');

  const menuBtn = document.getElementById('btn-mobile-menu');
  const drawer = document.getElementById('mobile-nav-drawer');
  const setDrawerOpen = open => {
    if (!drawer || !menuBtn) return;
    drawer.hidden = !open;
    menuBtn.setAttribute('aria-expanded', String(open));
  };

  menuBtn?.addEventListener('click', e => {
    e.stopPropagation();
    setDrawerOpen(Boolean(drawer?.hidden));
  });
  document.addEventListener('click', e => {
    if (drawer && !drawer.hidden && !e.target.closest('#mobile-nav-drawer') && !e.target.closest('#btn-mobile-menu')) {
      setDrawerOpen(false);
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && drawer && !drawer.hidden) setDrawerOpen(false);
  });

  // Sync city dropdown inside mobile menu with desktop selector
  const deskCity = document.getElementById('select-city');
  const mobCity = document.getElementById('mobile-select-city');
  if (deskCity && mobCity) {
    mobCity.value = deskCity.value;
    mobCity.addEventListener('change', () => {
      deskCity.value = mobCity.value;
      deskCity.dispatchEvent(new Event('change', { bubbles: true }));
      setDrawerOpen(false);
    });
    deskCity.addEventListener('change', () => {
      mobCity.value = deskCity.value;
    });
  }

  document.getElementById('btn-mobile-guide')?.addEventListener('click', () => {
    setDrawerOpen(false);
    document.getElementById('btn-welcome-guide')?.click();
  });
  document.getElementById('btn-mobile-tour')?.addEventListener('click', () => {
    setDrawerOpen(false);
    mobileSheetState.set('collapsed');
    document.getElementById('btn-interactive-tour')?.click();
  });
  const mobThemeBtn = document.getElementById('btn-mobile-theme');
  const syncMobThemeLabel = () => {
    if (!mobThemeBtn) return;
    const isDark = document.documentElement.dataset.theme === 'dark';
    mobThemeBtn.textContent = isDark ? '☀️ Switch to Light Mode' : '🌙 Switch to Dark Mode';
  };
  syncMobThemeLabel();
  mobThemeBtn?.addEventListener('click', () => {
    document.getElementById('btn-theme-toggle')?.click();
    syncMobThemeLabel();
    setDrawerOpen(false);
  });
  document.getElementById('btn-mobile-report')?.addEventListener('click', () => {
    setDrawerOpen(false);
    telemetryDrawer.openReportModal();
  });
  document.getElementById('btn-mobile-report-fab')?.addEventListener('click', () => {
    telemetryDrawer.openReportModal();
  });

  // Collapsed bar quick triggers
  document.getElementById('btn-mobile-summary-loc')?.addEventListener('click', () => mobileSheetState.set('location'));
  document.getElementById('btn-mobile-expand-location')?.addEventListener('click', () => mobileSheetState.set('location'));
  document.getElementById('btn-mobile-safe-hospital')?.addEventListener('click', () => {
    routingCtrl.routeToNearestHospital();
    if (mapCtrl.hospitals?.length) {
      mobileSheetState.set('route');
    }
  });
  document.getElementById('btn-mobile-pill-forecast')?.addEventListener('click', () => mobileSheetState.set('forecast'));

  // Sheet close & grab triggers
  document.getElementById('btn-mobile-close-dock')?.addEventListener('click', () => mobileSheetState.set('collapsed'));
  document.getElementById('btn-mobile-sheet-grab')?.addEventListener('click', () => mobileSheetState.set('collapsed'));
  document.getElementById('btn-mobile-close-forecast')?.addEventListener('click', () => mobileSheetState.set('collapsed'));

  // Sticky Bottom Nav tabs
  document.querySelectorAll('#mobile-bottom-nav button[data-mob-tab]').forEach(btn => {
    btn.addEventListener('click', e => {
      if (e.__ffSwitchedFromOverlay) return;
      const tab = btn.dataset.mobTab;
      if (tab === 'map') {
        mobileSheetState.set(mobileSheetState.activeSheet === 'location' ? 'collapsed' : 'location');
      } else if (tab === 'route') {
        mobileSheetState.set(mobileSheetState.activeSheet === 'route' ? 'collapsed' : 'route');
      } else if (tab === 'forecast') {
        mobileSheetState.set(mobileSheetState.activeSheet === 'forecast' ? 'collapsed' : 'forecast');
      }
    });
  });

  // Keep mobile summary synced when neighborhood changes programmatically
  const origSetLoc = mapCtrl.setUserLocation.bind(mapCtrl);
  mapCtrl.setUserLocation = (lat, lon, label, pan) => {
    origSetLoc(lat, lon, label, pan);
    mobileSheetState.syncSummary(label || 'Chennai');
  };
}

const appShell = new AppShellRouter({
  onViewChange: (next, prev) => {
    if (next === 'map') {
      // Refresh credits/overlays softly when returning from Rewards or Admin
      if (prev === 'rewards' || prev === 'admin') {
        telemetryDrawer.refreshRewardsWallet();
        telemetryDrawer.refreshMyActivity();
      }
      if (prev === 'admin') {
        mapCtrl.loadAdminOverlays();
      }
      setTimeout(() => mapCtrl.map?.invalidateSize?.(), 60);
    }
  },
});
window.floodForgeAppShell = appShell;

// Boot Citizen Safe Map & Single-Screen App Shell
window.FloodForgeBootSplash?.setProgress(48, 'Loading local street network & hospitals...');
roleMgr.init();
mapCtrl.init();
timelineCtrl.init();
routingCtrl.init();
telemetryDrawer.init();
initShellControls();
initMobileShell();
appShell.init();
initFloodForgeTour({
  portal: 'citizen',
  mapController: mapCtrl,
  onToast: showToast,
});
