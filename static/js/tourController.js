/**
 * FloodForge Interactive Product Tour (Driver.js v1.3.1)
 * Supports both Citizen Safe Map (/) and Municipal Admin Command (/admin).
 */

export const TOUR_STORAGE_KEY = 'floodforge_tour_completed';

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
    if (portal === 'admin' && stepMeta.adminTab) {
      const tabBtn = document.querySelector(`.tab-btn[data-tab="${stepMeta.adminTab}"]`);
      if (tabBtn && !tabBtn.classList.contains('active')) {
        tabBtn.click();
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
        element: null,
        popover: {
          title: '🌊 Welcome to FloodForge',
          description:
            'Your everyday flood-safe travel companion. Check local road safety, find flood-free directions to nearby open hospitals, and report waterlogging in seconds.',
          side: 'over',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#citizen-zone-card', '#left-command-dock']),
        meta: { targetSelector: '#citizen-zone-card' },
        popover: {
          title: '📍 Your Neighborhood & 2 km Safety Check',
          description:
            'Select your neighborhood or tap "Use My Location" to instantly check road safety, nearby open hospitals, and any reported drain issues within 2 km of you.',
          side: 'right',
          align: 'start',
        },
      },
      {
        element: firstAvailableSelector(['#routing-widget-card', '#left-command-dock']),
        meta: { targetSelector: '#routing-widget-card' },
        popover: {
          title: '🧭 Find Flood-Safe Directions',
          description:
            'Enter your Start and Destination (or tap "Route to Nearest Safe Hospital") and click "Get Safe Directions" to automatically detour around flooded streets.',
          side: 'right',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#citizen-hospitals-card', '#left-command-dock']),
        meta: { targetSelector: '#citizen-hospitals-card' },
        popover: {
          title: '🏥 Top 5 Nearby Open Hospitals',
          description:
            'See the nearest hospitals with clear road-access status ("Open & Accessible" vs. "Waterlogged Approach") and tap "Go" for instant safe directions.',
          side: 'right',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['.bottom-timeline-bar', '.timeline-card']),
        meta: { targetSelector: '.bottom-timeline-bar' },
        popover: {
          title: '⏱️ Rain & Flood Forecast (Next 3 Hours)',
          description:
            'Slide from Now up to In 3 hrs (or press Play) to preview upcoming rain and make sure your route stays clear before you leave.',
          side: 'top',
          align: 'center',
        },
      },
      {
        element: firstAvailableSelector(['#btn-open-report-modal', '#left-command-dock']),
        meta: { targetSelector: '#btn-open-report-modal' },
        popover: {
          title: '🚨 Report Flooding or a Blocked Drain',
          description:
            'Spot waterlogging or an open drain on your street? Tap here for a quick 3-step report—or tap any road on the map to mark "Avoid This Street in Route".',
          side: 'right',
          align: 'end',
        },
      },
      {
        element: firstAvailableSelector(['.portal-switch'], '.tactical-header'),
        meta: { targetSelector: '.portal-switch' },
        popover: {
          title: '🛠️ Municipal Command Center (Evaluators & Engineers)',
          description:
            'Need city-wide 74k road hydraulics, 223k drainage inlets, ISRO MOSDAC telemetry, or cloudburst simulation sliders? Open Municipal Admin anytime from here.',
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

  function scheduleAutoTour() {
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
    document.addEventListener('DOMContentLoaded', scheduleAutoTour, { once: true });
  } else {
    scheduleAutoTour();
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
