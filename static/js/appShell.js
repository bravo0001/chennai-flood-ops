/**
 * FloodForge Single-Screen App Shell Router (SPA-style In-Place View Switching)
 * Keeps #view-map (Leaflet instance, pan/zoom, active routes) mounted live underneath
 * while lazy-loading & swapping #view-rewards, #view-research, and #view-admin in place.
 */
export class AppShellRouter {
  constructor({ onViewChange } = {}) {
    this.activeView = 'map';
    this.onViewChange = onViewChange;
    this.views = new Map();
    this.frames = new Map();
    this.loaders = new Map();
    this.loaded = new Set(['map']);
    this.viewMeta = {
      map: { title: 'FloodForge — Citizen Safe Map & Travel Alerts' },
      rewards: { title: 'FloodForge — 2 km Civic Rewards & Coupons' },
      research: { title: 'FloodForge — Hydro-Meteorological Research Observatory' },
      admin: { title: 'FloodForge — Municipal Command Center' },
    };
  }

  init() {
    ['map', 'rewards', 'research', 'admin'].forEach(name => {
      const el = document.getElementById(`view-${name}`);
      if (el) this.views.set(name, el);
      const frame = document.getElementById(`frame-${name}`);
      const loader = document.getElementById(`loader-${name}`);
      if (frame) {
        this.frames.set(name, frame);
        frame.addEventListener('load', () => {
          this.loaded.add(name);
          if (loader) loader.hidden = true;
        });
      }
      if (loader) this.loaders.set(name, loader);
    });

    // Delegate clicks from header switcher, mobile menu drawer, and mobile bottom nav
    document.addEventListener('click', e => {
      const trigger = e.target.closest?.('[data-shell-view]');
      if (!trigger) return;
      const targetView = trigger.dataset.shellView;
      if (!this.views.has(targetView)) return;
      e.preventDefault();

      // Close mobile menu drawer if open
      const drawer = document.getElementById('mobile-nav-drawer');
      const menuBtn = document.getElementById('btn-mobile-menu');
      if (drawer && !drawer.hidden) {
        drawer.hidden = true;
        menuBtn?.setAttribute('aria-expanded', 'false');
      }

      const mobTab = trigger.dataset.mobTab;
      if (targetView === 'map' && mobTab && window.floodForgeMobileSheet) {
        if (this.activeView !== 'map') {
          e.__ffSwitchedFromOverlay = true;
          this.switchView('map');
          if (mobTab === 'route' || mobTab === 'forecast') {
            window.floodForgeMobileSheet.set(mobTab);
          } else {
            window.floodForgeMobileSheet.set('collapsed');
          }
          return;
        }
        // Already on map: mobile bottom nav handles toggling collapsed/location/route/forecast
        return;
      }

      this.switchView(targetView);
    });

    this.switchView('map', { skipCallback: true });
  }

  switchView(viewName, { query = null, skipCallback = false } = {}) {
    const next = this.views.has(viewName) ? viewName : 'map';
    const prev = this.activeView;
    this.activeView = next;
    document.body.dataset.activeView = next;

    this.views.forEach((el, key) => {
      const isAct = key === next;
      el.classList.toggle('active', isAct);
      if (key !== 'map') {
        el.hidden = !isAct;
      }
    });

    // Lazy-load overlay portal once on first tap; reuse preserved frame on future visits
    if (next !== 'map') {
      const frame = this.frames.get(next);
      const loader = this.loaders.get(next);
      if (frame && !frame.getAttribute('src')) {
        const baseSrc = frame.dataset.src || `/${next}?embed=1`;
        const fullSrc = query ? `${baseSrc}&${query}` : baseSrc;
        if (loader) loader.hidden = false;
        frame.setAttribute('src', fullSrc);
      }
    }

    // Update top header 4-portal pills
    document.querySelectorAll('.ff-unified-header .portal-switch [data-shell-view]').forEach(link => {
      const isAct = link.dataset.shellView === next;
      link.classList.toggle('portal-active', isAct);
      link.classList.toggle('portal-link', !isAct);
      if (isAct) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });

    // Update mobile drawer links
    document.querySelectorAll('#mobile-nav-drawer .mobile-drawer-link[data-shell-view]').forEach(link => {
      link.classList.toggle('is-active', link.dataset.shellView === next);
    });

    // Sync mobile thumb-zone 3-tab bottom nav highlight (Map | Route | Rewards)
    document.querySelectorAll('#mobile-bottom-nav .mob-nav-item').forEach(btn => {
      if (next === 'rewards') {
        btn.classList.toggle('is-active', btn.dataset.mobTab === 'rewards');
      } else if (next === 'map') {
        const sheet = window.floodForgeMobileSheet?.activeSheet || 'collapsed';
        const activeTab = sheet === 'route' ? 'route' : 'map';
        btn.classList.toggle('is-active', btn.dataset.mobTab === activeTab);
      } else {
        btn.classList.remove('is-active');
      }
    });

    if (this.viewMeta[next]?.title) {
      document.title = this.viewMeta[next].title;
    }

    if (!skipCallback && this.onViewChange) {
      this.onViewChange(next, prev);
    }
  }

  syncThemeToFrames(theme = document.documentElement.dataset.theme || 'light') {
    this.frames.forEach(frame => {
      try {
        frame.contentWindow?.postMessage({ type: 'ff-theme', theme }, window.location.origin);
      } catch {
        /* ignore cross-frame timing errors */
      }
    });
  }
}
