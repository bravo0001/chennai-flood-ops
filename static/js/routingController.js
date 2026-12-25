export class RoutingController {
  constructor({ mapController, timelineController, onToast }) {
    this.mapCtrl = mapController;
    this.timelineCtrl = timelineController;
    this.onToast = onToast;

    this.startCoords = null;
    this.endCoords = null;
    this.startMarker = null;
    this.endMarker = null;
    this.normalPoly = null;
    this.safePoly = null;
    this.pickMode = null; // 'start' | 'end' | null
    this.lastRouteData = null;
    this.routeAbort = null;
    this.avoidedStreets = []; // [{ name, lat, lon }]
  }

  init() {
    this.startInput = document.getElementById('input-start');
    this.endInput = document.getElementById('input-end');
    this.summaryEl = document.getElementById('route-summary');
    this.pickBanner = document.getElementById('map-pick-banner');
    this.chkNormal = document.getElementById('chk-show-normal');
    this.chkSafe = document.getElementById('chk-show-safe');
    this.togglesEl = document.getElementById('route-layer-toggles');
    this.clearBtn = document.getElementById('btn-clear-route');
    this.avoidBar = document.getElementById('avoid-streets-bar');

    this._bindAutocomplete('input-start', 'results-start', (lat, lon, label) => this.setOrigin(lat, lon, label));
    this._bindAutocomplete('input-end', 'results-end', (lat, lon, label) => this.setDestination(lat, lon, label));

    document.getElementById('btn-pick-start').addEventListener('click', () => this.togglePickMode('start'));
    document.getElementById('btn-pick-end').addEventListener('click', () => this.togglePickMode('end'));
    document.getElementById('btn-nearest-hospital').addEventListener('click', () => this.routeToNearestHospital());
    document.getElementById('btn-find-route').addEventListener('click', () => this.requestSafeRoute());
    this.clearBtn.addEventListener('click', () => this.clearRoute());

    this.chkNormal.addEventListener('change', () => this.syncRouteVisibility());
    this.chkSafe.addEventListener('change', () => this.syncRouteVisibility());

    document.addEventListener('click', e => {
      const btn = e.target.closest('[data-hosp-dest]');
      if (!btn) return;
      const [latS, lonS, encName] = btn.dataset.hospDest.split(',');
      if (!this.startCoords && this.mapCtrl.userLocation) {
        this.setOrigin(
          this.mapCtrl.userLocation.lat,
          this.mapCtrl.userLocation.lon,
          this.mapCtrl.userLocation.label
        );
      }
      this.setDestination(parseFloat(latS), parseFloat(lonS), decodeURIComponent(encName));
    });
  }

  _bindAutocomplete(inputId, dropId, onSelect) {
    const input = document.getElementById(inputId);
    const drop = document.getElementById(dropId);
    let timer = null;

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3) { drop.style.display = 'none'; return; }

      timer = setTimeout(async () => {
        try {
          const items = await fetch(
            `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q + ' Chennai India')}&limit=5`
          ).then(r => r.json());
          drop.innerHTML = '';
          if (!items.length) { drop.style.display = 'none'; return; }
          items.forEach(it => {
            const d = document.createElement('div');
            d.className = 'dropdown-item';
            d.innerText = it.display_name.split(',').slice(0, 3).join(',');
            d.addEventListener('click', () => {
              onSelect(parseFloat(it.lat), parseFloat(it.lon), d.innerText);
              drop.style.display = 'none';
            });
            drop.appendChild(d);
          });
          drop.style.display = 'block';
        } catch (err) {
          console.error('Place search error:', err);
        }
      }, 280);
    });
  }

  togglePickMode(mode) {
    this.pickMode = this.pickMode === mode ? null : mode;
    document.body.classList.toggle('pick-mode', Boolean(this.pickMode));
    document.getElementById('btn-pick-start').classList.toggle('active', this.pickMode === 'start');
    document.getElementById('btn-pick-end').classList.toggle('active', this.pickMode === 'end');

    if (this.pickMode) {
      this.pickBanner.textContent = this.pickMode === 'start'
        ? 'Tap anywhere on the map to set your Start Location'
        : 'Tap anywhere on the map to set your Destination';
      this.pickBanner.hidden = false;
      if (window.innerWidth <= 768) {
        window.floodForgeMobileSheet?.set('collapsed');
        this.onToast?.(this.pickBanner.textContent);
      }
    } else {
      this.pickBanner.hidden = true;
    }
  }

  handleMapPickIfActive(lat, lon) {
    if (!this.pickMode) return false;
    if (!this.mapCtrl.isInsideChennai(lat, lon)) {
      this.onToast?.('Please tap inside Chennai (water bodies excluded)');
      return true;
    }
    const label = 'Pinned Spot on Map';
    if (this.pickMode === 'start') this.setOrigin(lat, lon, label);
    else this.setDestination(lat, lon, label);
    this.togglePickMode(null);
    if (window.innerWidth <= 768) {
      window.floodForgeMobileSheet?.set('route');
    }
    return true;
  }

  setOrigin(lat, lon, label = '') {
    if (!this.mapCtrl.isInsideChennai(lat, lon)) {
      this.onToast?.('Start location must be inside Chennai');
      return;
    }
    this.startCoords = [lat, lon];
    this.startInput.value = label || 'Pinned Start Location';
    const grp = this.mapCtrl.layers.routing;
    if (this.startMarker) grp.removeLayer(this.startMarker);
    this.startMarker = L.marker(this.startCoords).bindPopup(`Start: ${this.startInput.value}`).addTo(grp);
    this.mapCtrl.setUserLocation(lat, lon, this.startInput.value, false);
    this.clearBtn.hidden = false;
    if (this.endCoords) this.requestSafeRoute();
  }

  setDestination(lat, lon, label = '') {
    if (!this.mapCtrl.isInsideChennai(lat, lon)) {
      this.onToast?.('Destination must be inside Chennai');
      return;
    }
    this.endCoords = [lat, lon];
    this.endInput.value = label || 'Selected Destination';
    const grp = this.mapCtrl.layers.routing;
    if (this.endMarker) grp.removeLayer(this.endMarker);
    this.endMarker = L.marker(this.endCoords).bindPopup(`Destination: ${this.endInput.value}`).addTo(grp);
    this.clearBtn.hidden = false;
    if (this.startCoords) this.requestSafeRoute();
  }

  avoidStreet(street) {
    if (!street || !Number.isFinite(street.lat) || !Number.isFinite(street.lon)) return;
    const exists = this.avoidedStreets.some(s =>
      (Number.isInteger(street.fid) && s.fid === street.fid) ||
      (Math.abs(s.lat - street.lat) < 0.0004 && Math.abs(s.lon - street.lon) < 0.0004)
    );
    if (!exists) {
      this.avoidedStreets.push({
        fid: Number.isInteger(street.fid) ? street.fid : null,
        name: street.name || 'Selected Street',
        lat: street.lat,
        lon: street.lon,
      });
      this._renderAvoidChips();
    }
    this.onToast?.(`Avoiding ${street.name || 'this street'} in safe directions`);
    if (this.startCoords && this.endCoords) {
      this.requestSafeRoute();
    }
  }

  _renderAvoidChips() {
    if (!this.avoidBar) return;
    if (!this.avoidedStreets.length) {
      this.avoidBar.hidden = true;
      this.avoidBar.innerHTML = '';
      return;
    }
    this.avoidBar.hidden = false;
    this.avoidBar.innerHTML = this.avoidedStreets.map((s, idx) => `
      <span class="avoid-chip">
        Avoid: ${s.name}
        <button type="button" data-rm-avoid="${idx}" aria-label="Remove avoid">✕</button>
      </span>
    `).join('');
    this.avoidBar.querySelectorAll('[data-rm-avoid]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.avoidedStreets.splice(parseInt(btn.dataset.rmAvoid, 10), 1);
        this._renderAvoidChips();
        if (this.startCoords && this.endCoords) this.requestSafeRoute();
      });
    });
  }

  routeToNearestHospital() {
    const hosps = this.mapCtrl.hospitals;
    if (!hosps.length) {
      this.onToast?.('Finding hospitals near your location...');
      return;
    }
    const ref = this.startCoords || [this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon];
    if (!this.startCoords) {
      this.setOrigin(ref[0], ref[1], this.mapCtrl.userLocation.label || 'My Neighborhood');
    }
    // Prefer an Open & Accessible hospital closest to user
    const openFirst = hosps.filter(h => h.access_status === 'Clear');
    const pool = openFirst.length ? openFirst : hosps;
    const best = pool[0];
    this.setDestination(best.lat, best.lon, best.name);
    this.onToast?.(`Directions to ${best.name}`);
  }

  async requestSafeRoute() {
    if (!this.startCoords || !this.endCoords) {
      if (!this.startCoords && this.mapCtrl.userLocation && this.endCoords) {
        this.setOrigin(this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon, this.mapCtrl.userLocation.label);
        return;
      }
      this.onToast?.('Please enter both a Start Location and Destination');
      return;
    }

    const { rainIntensity, durationMin, drainFactor } = this.mapCtrl.simParams;
    const horizonMin = this.timelineCtrl.horizons[this.timelineCtrl.stepIdx] || 0;

    if (this.routeAbort) this.routeAbort.abort();
    this.routeAbort = new AbortController();

    this.summaryEl.hidden = false;
    this.summaryEl.innerHTML = `<div class="sub-muted">Finding the safest clear route...</div>`;

    try {
      const res = await fetch('/api/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: this.routeAbort.signal,
        body: JSON.stringify({
          start_lat: this.startCoords[0],
          start_lon: this.startCoords[1],
          end_lat: this.endCoords[0],
          end_lon: this.endCoords[1],
          rain_intensity: rainIntensity,
          duration_min: durationMin,
          drain_factor: drainFactor,
          use_nowcast: horizonMin > 0,
          horizon_min: horizonMin,
          vehicle_profile: 'passenger_car',
          avoid_road_ids: this.avoidedStreets.filter(s => Number.isInteger(s.fid)).map(s => s.fid),
          avoid_points: this.avoidedStreets.map(s => [s.lat, s.lon]),
        }),
      });
      const data = await res.json();
      this.lastRouteData = data;
      this.renderRoutes(data);
    } catch (err) {
      if (err.name !== 'AbortError') {
        this.summaryEl.innerHTML = `<span style="color:var(--crimson);">Could not calculate directions right now.</span>`;
      }
    }
  }

  renderRoutes(data) {
    const grp = this.mapCtrl.layers.routing;
    if (this.normalPoly) grp.removeLayer(this.normalPoly);
    if (this.safePoly) grp.removeLayer(this.safePoly);

    if (data.status !== 'success') {
      this.summaryEl.innerHTML = `<b style="color:var(--crimson);">Notice:</b> ${data.message || 'No route available'}`;
      return;
    }

    const safeCoords = data.safe_route.coordinates.map(c => [c[1], c[0]]);
    this.safePoly = L.polyline(safeCoords, { color: '#1D4ED8', weight: 6, opacity: 0.94 });
    this.safePoly.bindTooltip('Recommended Flood-Safe Route', { sticky: true });

    const normCoords = data.normal_route.coordinates.map(c => [c[1], c[0]]);
    this.normalPoly = L.polyline(normCoords, { color: '#B91C1C', weight: 3.5, dashArray: '6, 6', opacity: 0.8 });
    this.normalPoly.bindTooltip('Regular Shortest Route', { sticky: true });

    this.syncRouteVisibility();
    if (this.togglesEl) this.togglesEl.hidden = false;
    this.clearBtn.hidden = false;

    if (this.mapCtrl.applyRouteCorridorAssets) {
      this.mapCtrl.applyRouteCorridorAssets(data.corridor_assets || null);
    }
    this.mapCtrl.map.fitBounds(this.safePoly.getBounds(), { padding: [60, 60] });

    const n = data.normal_route;
    const s = data.safe_route;
    const safeOk = s.flooded_segments === 0 && (s.max_depth_cm ?? 0) <= 12.0;

    this.summaryEl.innerHTML = `
      <div>
        <strong style="color:var(--blue);">Recommended Safe Route: ${s.distance_km} km • ~${s.est_time_min} min</strong>
        <div style="color:${safeOk ? 'var(--emerald)' : 'var(--amber)'}; font-weight:600; margin-top:2px;">
          ${safeOk ? '✓ Clear path avoiding flooded streets' : '⚠️ Caution: minor water puddles along route'}
        </div>
      </div>
      ${n.flooded_segments > s.flooded_segments ? `
        <div style="margin-top:6px; padding-top:6px; border-top:1px solid var(--border); color:var(--muted);">
          Regular route (${n.distance_km} km) passes through ${n.flooded_segments} flooded street${n.flooded_segments === 1 ? '' : 's'}.
        </div>
      ` : ''}
    `;
  }

  syncRouteVisibility() {
    const grp = this.mapCtrl.layers.routing;
    if (this.normalPoly) {
      if (this.chkNormal.checked) this.normalPoly.addTo(grp);
      else grp.removeLayer(this.normalPoly);
    }
    if (this.safePoly) {
      if (this.chkSafe.checked) this.safePoly.addTo(grp);
      else grp.removeLayer(this.safePoly);
    }
  }

  clearRoute() {
    if (this.routeAbort) this.routeAbort.abort();
    const grp = this.mapCtrl.layers.routing;
    if (this.startMarker) grp.removeLayer(this.startMarker);
    if (this.endMarker) grp.removeLayer(this.endMarker);
    if (this.normalPoly) grp.removeLayer(this.normalPoly);
    if (this.safePoly) grp.removeLayer(this.safePoly);
    this.mapCtrl.clearRouteCorridorAssets?.();
    this.startCoords = null;
    this.endCoords = null;
    this.startInput.value = '';
    this.endInput.value = '';
    this.summaryEl.hidden = true;
    if (this.togglesEl) this.togglesEl.hidden = true;
    this.clearBtn.hidden = true;
    this.togglePickMode(null);
  }
}
