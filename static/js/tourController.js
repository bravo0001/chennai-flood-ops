/**
 * FloodForge Interactive Product Tour (Driver.js v1.3.1)
 * Supports both Citizen Safe Map (/) and Municipal Admin Command (/admin).
 */

export const TOUR_STORAGE_KEY = 'floodforge_tour_completed';
export const WELCOME_STORAGE_KEY = 'floodforge_welcome_seen';

function ensurePanelExpanded(el) {
  if (!el) return;
  const leftDock = el.closest('#left-command-dock');
  if (leftDock && leftDock.classList.contains('collapsed')) {
    leftDock.classList.remove('collapsed');
    document.body.classList.remove('left-collapsed');
    const handle = document.getElementById('btn-edge-left-dock');
    if (handle) {
      handle.setAttribute('aria-expanded', 'true');
      handle.textContent = '‹';
    }
  }
  const adminDrawer = el.closest('#admin-drawer');
  if (adminDrawer && adminDrawer.classList.contains('collapsed')) {
    adminDrawer.classList.remove('collapsed');
    const handle = adminDrawer.querySelector('.edge-handle');
    if (handle) {
      handle.setAttribute('aria-expanded', 'true');
      handle.textContent = '‹';
    }
  }
}

function firstAvailableSelector(selectors, fallbackSelector = null) {
  for (const sel of selectors) {
    if (!sel) continue;
    if (document.querySelector(sel)) return sel;
  }
  return fallbackSelector;
}

export function initFloodForgeTour({
  portal = 'citizen',
  mapController = null,
  onToast = null,
} = {}) {
  const triggerBtn = document.getElementById('btn-interactive-tour');
  let activeDriver = null;

  function markCompleted() {
    try {
      localStorage.setItem(TOUR_STORAGE_KEY, '1');
    } catch {
      /* ignore storage errors */
    }
  }

  function prepareForStepMeta(stepMeta) {
    if (!stepMeta) return;
    if (window.innerWidth <= 768 && window.floodForgeMobileSheet) {
      const sel = stepMeta.targetSelector || '';
      if (sel.includes('routing')) window.floodForgeMobileSheet.set('route');
      else if (sel.includes('timeline')) window.floodForgeMobileSheet.set('forecast');
      else if (sel.includes('street-card')) window.floodForgeMobileSheet.set('telemetry');
      else if (sel.includes('open-report')) window.floodForgeMobileSheet.set('location');
      else window.floodForgeMobileSheet.set('collapsed');
    }
    if (portal === 'admin' && stepMeta.adminTab) {
      const tabBtn = document.querySelector(`.tab-btn[data-tab="${stepMeta.adminTab}"]`);
      if (tabBtn && !tabBtn.classList.contains('active')) {
        tabBtn.click();
      }
    }
    if (stepMeta.ensureSampleStreet) {
      const card = document.getElementById('street-card');
      if (card && card.hidden && mapController?.selectSampleStreetNearUser) {
        mapController.selectSampleStreetNearUser();
      }
    }
    if (stepMeta.targetSelector) {
      const targetEl = document.querySelector(stepMeta.targetSelector);
      ensurePanelExpanded(targetEl);
      if (targetEl && typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      }
    }
  }

  function buildStepConfigs() {
    if (portal === 'admin') {
      const adminSteps = [
        {
          element: null,
          popover: {
            title: '🌊 Welcome to FloodForge Command',
            description:
              'A 100% software-first hyperlocal flood nowcasting & emergency dispatch engine. Powered by verified ISRO MOSDAC satellite motion, Open-Meteo steering winds, RMC Chennai bulletins, DEM terrain, and GCC drainage GIS.',
            side: 'over',
            align: 'center',
          },
        },
        {
          element: firstAvailableSelector(['.portal-switch'], '.cmd-header'),
          meta: { targetSelector: '.portal-switch' },
          popover: {
            title: '🧭 Citizen Map vs. Municipal Admin',
            description:
              'Switch instantaneously between the Citizen Safe Map (2 km calm navigation) and this Municipal Command Center (city-wide 74,425 road corridors, storm simulation & dispatch).',
            side: 'bottom',
            align: 'end',
          },
        },
        {
          element: firstAvailableSelector(['.cmd-telemetry-bar', '#admin-map']),
          meta: { targetSelector: '.cmd-telemetry-bar' },
          popover: {
            title: '📍 City-Wide Spatial Index',
            description:
              'Admin mode streams viewport manholes from 223,276 GCC assets and 1,224 healthcare nodes via cKDTree spatial indexing—while Citizen View isolates a <120 KB 2 km safety perimeter.',
            side: 'bottom',
            align: 'center',
          },
        },
        {
          element: firstAvailableSelector(['#panel-dispatch', '#admin-drawer']),
          meta: { adminTab: 'dispatch', targetSelector: '#panel-dispatch' },
          popover: {
            title: '🚑 Elevation-Aware A* Dispatch Routing',
            description:
              'Choose Ambulance, Rescue Truck, or Passenger Car profiles and pick origins/destinations on the map. A* dynamically penalizes inundated streets so response vehicles avoid submerged corridors.',
            side: 'right',
            align: 'start',
          },
        },
        {
          element: firstAvailableSelector(['.bottom-timeline-bar', '.timeline-card']),
          meta: { targetSelector: '.bottom-timeline-bar' },
          popover: {
            title: '⏱️ 0–3 Hour Nowcast Timeline (0m to +180m)',
            description:
              'Scrub or play through +15m to +180m forecasts. Lagrangian cloud advection fuses ISRO MOSDAC vectors with Open-Meteo winds to project rising street depths ahead of impact.',
            side: 'top',
            align: 'center',
          },
        },
        {
          element: firstAvailableSelector(['#admin-road-card'], '#admin-map'),
          meta: { targetSelector: '#admin-road-card' },
          popover: {
            title: '🛣️ Street Hydraulic Audit & Manhole Control',
            description:
              'Hover or click any corridor or GCC-MH-XXXXXX manhole to inspect elevation (m MSL), pipe intake, and depth—or force-verify citizen blockage reports to recalibrate runoff instantly.',
            side: 'left',
            align: 'end',
          },
        },
        {
          element: firstAvailableSelector(['#panel-sim', '#admin-drawer']),
          meta: { adminTab: 'sim', targetSelector: '#panel-sim' },
          popover: {
            title: '🌧️ Municipal Storm & Silt Simulation',
            description:
              'Stress-test cloudbursts by adjusting Rainfall Intensity (mm/hr), Storm Duration, and Drainage Silt %, or click "Next Critical Alert" in the top bar to jump straight to severe hotspots.',
            side: 'right',
            align: 'start',
          },
        },
      ];
      return adminSteps.filter(s => !s.element || document.querySelector(s.element));
    }

    const citizenSteps = [
      {
        element: firstAvailableSelector(['#citizen-area-status', '.tactical-header']),
        meta: { targetSelector: '#citizen-area-status' },
        popover: {
          title: '🌦️ Live Area Status & City Selector',
          description:
            'Displays real-time spatial weather conditions, live cloud cover percentage, and flood warnings across Chennai (or switch cities anytime from the top-left selector).',
          side: 'bottom',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#btn-recenter', '#citizen-zone-card', '#left-command-dock']),
        meta: { targetSelector: '#btn-recenter' },
        popover: {
          title: '📍 2 km Safety Zone & GPS Re-Center Button',
          description:
            'Your map isolates local drains, flood hazards, and open hospitals inside a 2 km neighborhood safety ring. Tap this GPS target button anytime to re-center on your location.',
          side: 'left',
          align: 'end',
        },
      },
      {
        element: firstAvailableSelector(['#routing-widget-card', '#left-command-dock']),
        meta: { targetSelector: '#routing-widget-card' },
        popover: {
          title: '🚑 Safe Evacuation & Hospital Routing',
          description:
            'Search any Start & Destination—or tap "Route to Nearest Safe Hospital"—to compute an elevation-aware A* route that automatically detours around flooded corridors.',
          side: 'right',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#layers-fab-wrap', '#btn-map-layers']),
        meta: { targetSelector: '#layers-fab-wrap' },
        popover: {
          title: '🗂️ Floating Map Layers Control',
          description:
            'Toggle Flooded Roads, Nearby Drains & Manholes, Hospitals, and Live Rain Clouds (which render via a continuous bilinear canvas and fade gently when zooming down to street view).',
          side: 'left',
          align: 'start',
        },
      },
      {
        element: firstAvailableSelector(['#street-card', '#map']),
        meta: { targetSelector: '#street-card', ensureSampleStreet: true },
        popover: {
          title: '📊 Street Telemetry & Hydraulic Audit Card',
          description:
            'Tap any road to inspect Sea Level Elev (m MSL), Water Flow, Surface Material, Inlet Intake (L/sec), Water Depth, and Est. Clearance Time—or exclude/report the street right from here.',
          side: 'left',
          align: 'start',
        },
      },
      {
        element: firstAvailableSelector(['.bottom-timeline-bar', '.timeline-card']),
        meta: { targetSelector: '.bottom-timeline-bar' },
        popover: {
          title: '⏱️ 0–3 Hour Forecast Scrubber (Now to 3 hrs)',
          description:
            'Scrub forward up to 180 minutes (or press Play) to watch projected cloud advection and see road water depths update live before you travel.',
          side: 'top',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#btn-open-report-modal', '#left-command-dock']),
        meta: { targetSelector: '#btn-open-report-modal' },
        popover: {
          title: '📸 On-Site Camera Reporting (50 m Geofence)',
          description:
            'Citizens standing within 50 m of a blocked drain capture a live camera photo (gallery uploads blocked) to trigger immediate municipal dispatch and A* traffic rerouting.',
          side: 'right',
          align: 'end',
        },
      },
      {
        element: firstAvailableSelector(['#btn-rewards-wallet', '.header-right', '.portal-switch']),
        meta: { targetSelector: '.header-right' },
        popover: {
          title: '🎁 Verified Citizen Credits & Municipal Admin',
          description:
            'Sign in once to earn +50 Civic Credits per verified report and redeem single-use coupons at shops within 2 km—or switch to Municipal Admin for full city simulation controls.',
          side: 'bottom',
          align: 'end',
        },
      },
    ];

    return citizenSteps.filter(s => !s.element || document.querySelector(s.element));
  }

  function startTour(manualTrigger = false) {
    const driverFactory = window.driver?.js?.driver;
    if (typeof driverFactory !== 'function') {
      if (manualTrigger && onToast) {
        onToast('Tour library unavailable offline.');
      }
      return;
    }

    if (activeDriver) {
      try {
        activeDriver.destroy();
      } catch {
        /* ignore cleanup errors */
      }
    }

    const steps = buildStepConfigs();
    if (!steps.length) return;
    const cleanSteps = steps.map(({ meta, ...driverStep }) => driverStep);

    const driverObj = driverFactory({
      showProgress: true,
      progressText: 'Step {{current}} of {{total}}',
      animate: true,
      allowClose: true,
      allowKeyboardControl: true,
      overlayOpacity: 0.55,
      stagePadding: 8,
      stageRadius: 10,
      popoverClass: 'ff-tour-popover',
      nextBtnText: 'Next →',
      prevBtnText: '← Previous',
      doneBtnText: 'Finish Tour',
      showButtons: ['next', 'previous', 'close'],
      steps: cleanSteps,
      onHighlightStarted: (_el, _step, { state }) => {
        const idx = typeof state?.activeIndex === 'number' ? state.activeIndex : 0;
        prepareForStepMeta(steps[idx]?.meta);
      },
      onNextClick: (_el, _step, { state }) => {
        const nextIdx = (typeof state?.activeIndex === 'number' ? state.activeIndex : 0) + 1;
        if (nextIdx >= steps.length) {
          markCompleted();
          driverObj.destroy();
          return;
        }
        prepareForStepMeta(steps[nextIdx]?.meta);
        requestAnimationFrame(() => driverObj.moveNext());
      },
      onPrevClick: (_el, _step, { state }) => {
        const prevIdx = (typeof state?.activeIndex === 'number' ? state.activeIndex : 0) - 1;
        if (prevIdx < 0) return;
        prepareForStepMeta(steps[prevIdx]?.meta);
        requestAnimationFrame(() => driverObj.movePrevious());
      },
      onCloseClick: () => {
        markCompleted();
        driverObj.destroy();
      },
      onDestroyed: () => {
        markCompleted();
        activeDriver = null;
      },
    });

    activeDriver = driverObj;
    prepareForStepMeta(steps[0]?.meta);
    driverObj.drive(0);
  }

  triggerBtn?.addEventListener('click', () => startTour(true));

  // --- First-Time Visitor Welcome & Complete Feature Overview Modal ---
  const welcomeBackdrop = document.getElementById('welcome-overview-backdrop');
  const brandWelcomeBtn = document.getElementById('btn-brand-welcome');
  const guideBtn = document.getElementById('btn-welcome-guide');
  const closeWelcomeBtn = document.getElementById('btn-close-welcome-modal');
  const continueBtn = document.getElementById('btn-welcome-continue');
  const startTourFromWelcomeBtn = document.getElementById('btn-welcome-start-tour');

  function markWelcomeSeen() {
    try {
      localStorage.setItem(WELCOME_STORAGE_KEY, 'true');
    } catch {
      /* ignore storage errors */
    }
  }

  function openWelcomeModal() {
    if (welcomeBackdrop) welcomeBackdrop.hidden = false;
  }

  function closeWelcomeModal({ markTourDone = false } = {}) {
    markWelcomeSeen();
    if (markTourDone) markCompleted();
    if (welcomeBackdrop) welcomeBackdrop.hidden = true;
  }

  brandWelcomeBtn?.addEventListener('click', openWelcomeModal);
  guideBtn?.addEventListener('click', openWelcomeModal);
  closeWelcomeBtn?.addEventListener('click', () => closeWelcomeModal({ markTourDone: true }));
  continueBtn?.addEventListener('click', () => closeWelcomeModal({ markTourDone: true }));
  welcomeBackdrop?.addEventListener('click', e => {
    if (e.target === welcomeBackdrop) closeWelcomeModal({ markTourDone: true });
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && welcomeBackdrop && !welcomeBackdrop.hidden) {
      closeWelcomeModal({ markTourDone: true });
    }
  });
  startTourFromWelcomeBtn?.addEventListener('click', () => {
    closeWelcomeModal({ markTourDone: false });
    startTour(true);
  });

  function initWelcomeAndAutoTour() {
    const bootSplash = document.getElementById('ff-boot-splash');
    if (bootSplash && !bootSplash.hidden) {
      let fired = false;
      const resume = () => {
        if (fired) return;
        fired = true;
        window.removeEventListener('ff:boot-ready', resume);
        clearTimeout(t);
        initWelcomeAndAutoTour();
      };
      window.addEventListener('ff:boot-ready', resume, { once: true });
      const t = setTimeout(resume, 4500);
      return;
    }

    if (window.innerWidth <= 768) {
      return;
    }

    if (portal === 'citizen' && welcomeBackdrop) {
      let welcomeSeen = false;
      try {
        welcomeSeen = Boolean(localStorage.getItem(WELCOME_STORAGE_KEY));
      } catch {
        welcomeSeen = false;
      }
      if (!welcomeSeen) {
        openWelcomeModal();
        return;
      }
    }

    let alreadyCompleted = false;
    try {
      alreadyCompleted = Boolean(localStorage.getItem(TOUR_STORAGE_KEY));
    } catch {
      alreadyCompleted = true;
    }
    if (alreadyCompleted) return;

    const scheduleLaunch = () => {
      setTimeout(() => {
        try {
          if (!localStorage.getItem(TOUR_STORAGE_KEY)) {
            startTour(false);
          }
        } catch {
          /* ignore */
        }
      }, 800);
    };

    const skeleton = document.getElementById('loading-skeleton');
    if (portal === 'citizen' && skeleton && !skeleton.hidden) {
      let launched = false;
      const runOnce = () => {
        if (launched) return;
        launched = true;
        observer.disconnect();
        clearTimeout(fallbackTimer);
        scheduleLaunch();
      };
      const observer = new MutationObserver(() => {
        if (skeleton.hidden) runOnce();
      });
      observer.observe(skeleton, { attributes: true, attributeFilter: ['hidden'] });
      const fallbackTimer = setTimeout(runOnce, 3500);
    } else if (mapController && !mapController.map) {
      setTimeout(scheduleLaunch, 400);
    } else {
      scheduleLaunch();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initWelcomeAndAutoTour, { once: true });
  } else {
    initWelcomeAndAutoTour();
  }

  window.FloodForgeTour = {
    start: () => startTour(true),
    reset: () => {
      try {
        localStorage.removeItem(TOUR_STORAGE_KEY);
      } catch {
        /* ignore */
      }
    },
  };

  return window.FloodForgeTour;
}
