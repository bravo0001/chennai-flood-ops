export class MapController {
  constructor({ spatialMode = 'citizen', onRoadInspect, onManholeSelect, onProblemPinSelect, onContextAction, onDataReady, onCountsUpdate, onNearbyUpdate }) {
    this.spatialMode = spatialMode === 'municipal' ? 'municipal' : 'citizen';
    this.onRoadInspect = onRoadInspect;
    this.onManholeSelect = onManholeSelect;
    this.onProblemPinSelect = onProblemPinSelect;
    this.onContextAction = onContextAction;
    this.onDataReady = onDataReady;
    this.onCountsUpdate = onCountsUpdate;
    this.onNearbyUpdate = onNearbyUpdate;

    this.basemaps = {
      roadmap: L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', { maxZoom: 20, attribution: '&copy; Google Maps' }),
      hybrid: L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', { maxZoom: 20, attribution: '&copy; Google Maps Satellite' }),
    };
    this.svCoverageLayer = L.tileLayer('https://mt1.google.com/vt/lyrs=svv&x={x}&y={y}&z={z}', { maxZoom: 20, opacity: 0.85, zIndex: 450 });
    this.streetViewMode = false;
    this.activeBasemap = 'roadmap';

    this.map = L.map('map', {
      center: [13.0418, 80.2341],
      zoom: 13,
      minZoom: 9,
      maxZoom: 20,
      layers: [this.basemaps.roadmap],
      zoomControl: false,
      preferCanvas: true,
      renderer: L.canvas({ padding: 0.4, tolerance: 10 }),
    });
    const RelocateControl = L.Control.extend({
      options: { position: 'bottomright' },
      onAdd: () => {
        const wrap = L.DomUtil.create('div', 'leaflet-control ff-recenter-control');
        const btn = L.DomUtil.create('button', 'ff-recenter-btn', wrap);
        btn.type = 'button';
        btn.id = 'btn-recenter';
        btn.title = 'Re-center on My Location';
        btn.setAttribute('aria-label', 'Re-center on My Location');
        btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><circle cx="12" cy="12" r="8" stroke-opacity="0.35"/></svg>`;
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.on(btn, 'click', () => this.recenterOnUserLocation());
        return wrap;
      },
    });
    new RelocateControl().addTo(this.map);
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);

    const ZoomScaleControl = L.Control.extend({
      options: { position: 'bottomright' },
      onAdd: map => {
        const wrap = L.DomUtil.create('div', 'leaflet-control ff-zoom-scale-control');
        const lbl = L.DomUtil.create('span', 'ff-zoom-lbl mono', wrap);
        const slider = L.DomUtil.create('input', 'ff-zoom-slider', wrap);
        slider.type = 'range';
        slider.min = String(map.getMinZoom());
        slider.max = String(map.getMaxZoom());
        slider.step = '1';
        slider.title = 'Drag to adjust map zoom';
        slider.setAttribute('aria-label', 'Map Zoom Scale');
        const sync = () => {
          const z = Math.round(map.getZoom());
          lbl.textContent = `Z${z}`;
          slider.value = String(z);
        };
        sync();
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.on(slider, 'input', () => map.setZoom(Number(slider.value)));
        map.on('zoomend', sync);
        return wrap;
      },
    });
    new ZoomScaleControl().addTo(this.map);
    L.control.scale({ metric: true, imperial: false, maxWidth: 110, position: 'bottomright' }).addTo(this.map);

    // Layer Groups (all vectors automatically share the map's single Canvas renderer)
    this.cloudLayer = window.FloodForgeCloudLayer ? new window.FloodForgeCloudLayer() : null;
    this.layers = {
      roads: L.featureGroup().addTo(this.map),
      manholes: L.layerGroup().addTo(this.map),
      cityProblems: L.layerGroup().addTo(this.map),
      nowcast: this.cloudLayer ? L.layerGroup([this.cloudLayer]).addTo(this.map) : L.layerGroup().addTo(this.map),
      hospitals: L.layerGroup().addTo(this.map),
      wards: L.layerGroup(),
      dem: L.layerGroup(),
      routing: L.featureGroup().addTo(this.map),
      corridor: L.layerGroup().addTo(this.map),
      serviceBoundary: L.layerGroup().addTo(this.map),
      userZone: L.layerGroup().addTo(this.map),
      pulse: L.layerGroup().addTo(this.map),
    };
    this.servicePolygon = [];
    this.serviceBounds = { min_lat: 12.898, max_lat: 13.182, min_lon: 80.118, max_lon: 80.316 };
    this.onOutOfBounds = null;

    this.rawRoadsData = null;
    this.roadGeoLayer = null;
    this.roadSubLayers = [];
    this.loadedRoadFids = new Set();
    this.roadsAbort = null;
    this.roadsStreamTimer = null;
    this._initialRoadsSignaled = false;
    this.hoveredLayer = null;
    this.selectedRoadFeat = null;
    this.selectedRoadLayer = null;
    this.hospitals = [];
    this.blockedManholes = [];
    this.resolvedManholes = [];
    this.problemFilter = 'all';
    this.totalManholes = 223275;

    this.userLocation = { lat: 13.0418, lon: 80.2341, label: 'T. Nagar' };
    this.radiusMeters = 2000;
    this.userPinMarker = null;
    this.userGeofenceCircle = null;
    this.nearbyAssets = null;
    this.nearbyTimer = null;
    this.nearbyAbort = null;
    this.relocatePickMode = false;
    this.reportPickMode = false;
    this.testWalkMode = false;
    this.onReportSpotPicked = null;
    this.onRelocateDone = null;
    this.onLocationMoved = null;
    this.municipalHospitalsLoaded = false;

    this.simParams = { rainIntensity: 25, durationMin: 60, drainFactor: 0.5 };
    this._simFrameCache = new Map();
    this.simAbort = null;
    this.onNowcastLayerShow = null;
    this.mhAbort = null;
    this.mhTimer = null;
    this.suppressNextContext = false;
  }

  init() {
    // Basemap switcher
    document.querySelectorAll('.bm-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.bm;
        if (!this.basemaps[key] || key === this.activeBasemap) return;
        this.map.removeLayer(this.basemaps[this.activeBasemap]);
        this.basemaps[key].addTo(this.map);
        this.basemaps[key].bringToBack();
        this.activeBasemap = key;
        document.querySelectorAll('.bm-btn').forEach(b => b.classList.toggle('active', b === btn));
      });
    });

    // Layer visibility toggles
    document.querySelectorAll('[data-layer-toggle]').forEach(chk => {
      chk.addEventListener('change', () => {
        this.setLayerVisible(chk.dataset.layerToggle, chk.checked);
      });
    });

    // Map click actions ONLY when an explicit tool/mode is active (never on stray/sea clicks)
    this.map.on('click', e => {
      if (this.suppressNextContext) {
        this.suppressNextContext = false;
        return;
      }
      const { lat, lng } = e.latlng;
      if (this.reportPickMode) {
        if (!this.isInsideChennai(lat, lng)) {
          this.onOutOfBounds?.('Please tap a street inside Chennai');
          return;
        }
        this.reportPickMode = false;
        document.body.classList.remove('pick-mode');
        this.onReportSpotPicked?.(lat, lng);
        return;
      }
      if (this.relocatePickMode && this.spatialMode === 'citizen') {
        if (!this.isInsideChennai(lat, lng)) {
          this.onOutOfBounds?.('Cannot place 2 km Safety Zone in the sea or outside Chennai');
          return;
        }
        this.setUserLocation(lat, lng, 'Pinned on Map', false);
        this.setRelocatePickMode(false);
        if (this.onRelocateDone) this.onRelocateDone(lat, lng);
        return;
      }
      if (this.streetViewMode && this.onStreetViewRequest) {
        if (!this.isInsideChennai(lat, lng)) {
          this.onOutOfBounds?.('Street View is restricted to Chennai city roads');
          return;
        }
        this.onStreetViewRequest(lat, lng, 'Selected Street Point');
        return;
      }
      if (this.onContextAction) {
        this.onContextAction(lat, lng);
      }
    });

    this.map.on('moveend', () => {
      if (this.spatialMode === 'municipal') {
        this.scheduleManholesRefresh();
      } else if (this.map.getZoom() >= 13 && this.map.hasLayer(this.layers.roads)) {
        this.updateRoadZoomLod();
        this.scheduleViewportRoads();
      }
    });
    this.map.on('zoomend', () => {
      this.updateRoadZoomLod();
      if (this.spatialMode === 'citizen' && this.nearbyAssets) {
        this.renderNearbyManholes(this.nearbyAssets.manholes || []);
      }
    });

    this.loadServiceBoundary();
    this.loadAdminOverlays();
    if (this.spatialMode === 'municipal') {
      this.loadHospitals();
      this.loadRoadsNear(13.045, 80.23);
      this.refreshManholesViewport(false);
    } else {
      this.detectInitialCitizenLocation();
    }
  }

  detectInitialCitizenLocation() {
    const fallback = () => this.setUserLocation(13.0418, 80.2341, 'T. Nagar', true, 0);
    if (!navigator.geolocation) {
      fallback();
      return;
    }
    fallback();
    navigator.geolocation.getCurrentPosition(
      pos => {
        const { latitude, longitude } = pos.coords;
        if (latitude >= 12.7 && latitude <= 13.4 && longitude >= 79.9 && longitude <= 80.4) {
          this.setUserLocation(latitude, longitude, 'My GPS Location', true);
        }
      },
      () => { },
      { enableHighAccuracy: false, timeout: 4500, maximumAge: 60000 }
    );
  }

  setSpatialMode(mode) {
    const next = mode === 'municipal' ? 'municipal' : 'citizen';
    if (next === this.spatialMode) return;
    this.spatialMode = next;
    this.layers.manholes.clearLayers();
    this.layers.hospitals.clearLayers();
    this.layers.corridor.clearLayers();
    this.layers.userZone.clearLayers();
    this.userPinMarker = null;
    this.userGeofenceCircle = null;

    if (next === 'municipal') {
      if (this.nearbyAbort) this.nearbyAbort.abort();
      clearTimeout(this.nearbyTimer);
      this.loadHospitals();
      this.refreshManholesViewport(true);
    } else {
      if (this.mhAbort) this.mhAbort.abort();
      clearTimeout(this.mhTimer);
      this.setUserLocation(this.userLocation.lat, this.userLocation.lon, this.userLocation.label, true);
    }
  }

  setRelocatePickMode(enabled) {
    this.relocatePickMode = !!enabled;
    document.body.classList.toggle('relocate-mode', this.relocatePickMode);
  }

  setTestWalkMode(enabled) {
    this.testWalkMode = !!enabled;
    if (this.map.keyboard) {
      if (this.testWalkMode) this.map.keyboard.disable();
      else this.map.keyboard.enable();
    }
  }

  async loadServiceBoundary() {
    try {
      const res = await fetch('/api/service-area');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.polygon) && data.polygon.length >= 3) {
        this.servicePolygon = data.polygon;
        if (data.bounds) this.serviceBounds = data.bounds;
        this.layers.serviceBoundary.clearLayers();
        L.polygon(this.servicePolygon, {
          color: '#06B6D4',
          weight: 1.5,
          dashArray: '6, 6',
          opacity: 0.48,
          fill: false,
          interactive: false,
        }).addTo(this.layers.serviceBoundary);
      }
    } catch (err) {
      console.error('Service area load error:', err);
    }
  }

  isInsideChennai(lat, lon) {
    const b = this.serviceBounds;
    if (lat < b.min_lat || lat > b.max_lat || lon < b.min_lon || lon > b.max_lon) return false;
    const poly = this.servicePolygon;
    if (!poly || poly.length < 3) return true;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const yi = poly[i][0], xi = poly[i][1];
      const yj = poly[j][0], xj = poly[j][1];
      if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) {
        inside = !inside;
      }
    }
    return inside;
  }

  stepUserLocation(dLat, dLon) {
    if (this.spatialMode !== 'citizen') return;
    const nextLat = this.userLocation.lat + dLat;
    const nextLon = this.userLocation.lon + dLon;
    if (!this.isInsideChennai(nextLat, nextLon)) {
      this.onOutOfBounds?.('Reached Chennai city geofence boundary (sea / outer edge)');
      return;
    }
    this.setUserLocation(nextLat, nextLon, 'Test Walk Pin', false, 160);
    this.map.panTo([nextLat, nextLon], { animate: true, duration: 0.16 });
  }

  setUserLocation(lat, lon, label = '', flyTo = false, debounceMs = 300) {
    if (!this.isInsideChennai(lat, lon)) {
      if (this.userPinMarker) this.userPinMarker.setLatLng([this.userLocation.lat, this.userLocation.lon]);
      if (this.userGeofenceCircle) this.userGeofenceCircle.setLatLng([this.userLocation.lat, this.userLocation.lon]);
      this.onOutOfBounds?.('Location must stay inside the Chennai geofence (sea excluded)');
      return false;
    }
    this.userLocation = { lat, lon, label: label || `${lat.toFixed(4)}, ${lon.toFixed(4)}` };
    this.cloudLayer?.setUserLocation(this.userLocation);
    if (this.onLocationMoved) this.onLocationMoved(this.userLocation);
    if (this.spatialMode !== 'citizen') return true;

    if (!this.userGeofenceCircle) {
      this.userGeofenceCircle = L.circle([lat, lon], {
        radius: this.radiusMeters,
        color: '#06B6D4',
        weight: 1.5,
        dashArray: '6, 5',
        fillColor: '#06B6D4',
        fillOpacity: 0.05,
        interactive: false,
      }).addTo(this.layers.userZone);
    } else {
      this.userGeofenceCircle.setLatLng([lat, lon]);
    }

    if (!this.userPinMarker) {
      this.userPinMarker = L.marker([lat, lon], {
        draggable: true,
        zIndexOffset: 900,
        icon: L.divIcon({ className: 'user-loc-pin', iconSize: [18, 18], iconAnchor: [9, 9] }),
      })
        .bindTooltip('Drag or use Arrow Keys (Test Mode) to move 2 km Zone', { direction: 'top', offset: [0, -10] })
        .addTo(this.layers.userZone);

      this.userPinMarker.on('drag', () => {
        const p = this.userPinMarker.getLatLng();
        if (this.userGeofenceCircle) this.userGeofenceCircle.setLatLng(p);
      });
      this.userPinMarker.on('dragend', () => {
        const p = this.userPinMarker.getLatLng();
        if (!this.isInsideChennai(p.lat, p.lng)) {
          this.userPinMarker.setLatLng([this.userLocation.lat, this.userLocation.lon]);
          this.userGeofenceCircle?.setLatLng([this.userLocation.lat, this.userLocation.lon]);
          this.onOutOfBounds?.('Dropped outside Chennai geofence — snapped back to city');
          return;
        }
        this.setUserLocation(p.lat, p.lng, 'Pinned Location', false);
      });
    } else {
      this.userPinMarker.setLatLng([lat, lon]);
    }

    if (flyTo) {
      this.map.flyTo([lat, lon], 14, { duration: 0.65 });
    }

    clearTimeout(this.nearbyTimer);
    this.nearbyTimer = setTimeout(() => {
      this.fetchNearbyAssets(lat, lon, this.radiusMeters);
      this.loadRoadsNear(lat, lon);
    }, debounceMs);
  }

  async fetchNearbyAssets(lat, lon, radiusM = 2000) {
    if (this.spatialMode !== 'citizen') return;
    if (this.nearbyAbort) this.nearbyAbort.abort();
    this.nearbyAbort = new AbortController();

    try {
      const res = await fetch(
        `/api/nearby-assets?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&radius_m=${radiusM}`,
        { signal: this.nearbyAbort.signal }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (this.spatialMode !== 'citizen') return;

      this.nearbyAssets = data;
      this.hospitals = data.hospitals || [];
      this.renderNearbyHospitals(this.hospitals);
      this.renderNearbyManholes(data.manholes || []);
      this.emitCounts();
      if (this.onNearbyUpdate) this.onNearbyUpdate(data);
    } catch (err) {
      if (err.name !== 'AbortError') console.error('Nearby assets error:', err);
    }
  }

  _hospitalMarkerColor(status) {
    if (status === 'Blocked') return '#DC2626';
    if (status === 'Caution') return '#B45309';
    return '#1D4ED8';
  }

  renderNearbyHospitals(hospitals) {
    const grp = this.layers.hospitals;
    grp.clearLayers();
    const major = hospitals.filter(h => (h.type || '').toLowerCase() === 'hospital');
    const topHosps = (major.length >= 5 ? major : hospitals).slice(0, 8);
    topHosps.forEach(h => {
      const crossColor = this._hospitalMarkerColor(h.access_status);
      const statusTxt = h.access_status === 'Blocked'
        ? 'Flooded Approach'
        : (h.access_status === 'Caution' ? 'Waterlogged Approach' : 'Open & Accessible');
      const marker = L.marker([h.lat, h.lon], {
        icon: L.divIcon({
          className: 'hosp-pin-wrap',
          html: `<div class="hosp-pin-badge" style="color:${crossColor}; border-color:${crossColor};">+</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        }),
      });
      marker.bindPopup(`
        <div class="map-popup">
          <strong style="color:${crossColor};">${h.name}</strong><br>
          <span><b>${h.dist_km} km</b> away • ${statusTxt}</span><br>
          <button type="button" class="popup-action-btn" data-hosp-dest="${h.lat},${h.lon},${encodeURIComponent(h.name)}">
            Go — Safe Directions
          </button>
        </div>
      `);
      grp.addLayer(marker);
    });
  }

  renderNearbyManholes(manholes) {
    const grp = this.layers.manholes;
    grp.clearLayers();
    if (!this.map.hasLayer(grp)) return;

    const zoom = Math.round(this.map.getZoom());
    const cleanClusters = new Map();

    manholes.forEach(mh => {
      if (mh.status === 'BLOCKED') {
        // City-wide blocked problems are rendered across the entire city by renderCityBlockedProblems()
        if (!this.blockedManholes.some(b => b.id === mh.id)) {
          this.blockedManholes.push(mh);
          this.renderCityBlockedProblems();
        }
        return;
      }

      if (zoom >= 13) {
        const dot = L.circleMarker([mh.lat, mh.lon], {
          radius: 2.8,
          color: '#FFFFFF',
          weight: 0.9,
          fillColor: '#0D9488',
          fillOpacity: 0.8,
        }).bindTooltip(`Storm Drain (${mh.street || 'Tap to report issue'})`, { direction: 'top' });
        dot.on('click', e => {
          L.DomEvent.stopPropagation(e);
          if (this.onManholeSelect) this.onManholeSelect(mh);
        });
        grp.addLayer(dot);
      } else {
        const key = `${Math.floor(mh.lat / 0.0055)}_${Math.floor(mh.lon / 0.0055)}`;
        let cell = cleanClusters.get(key);
        if (!cell) {
          cell = { latSum: 0, lonSum: 0, count: 0 };
          cleanClusters.set(key, cell);
        }
        cell.latSum += mh.lat;
        cell.lonSum += mh.lon;
        cell.count += 1;
      }
    });

    if (zoom < 13) {
      cleanClusters.forEach(c => {
        const cLat = c.latSum / c.count;
        const cLon = c.lonSum / c.count;
        const cm = L.marker([cLat, cLon], {
          icon: L.divIcon({
            html: `<div><span>${c.count}</span></div>`,
            className: 'mh-cluster-citizen',
            iconSize: L.point(30, 30),
          }),
        }).bindTooltip(`${c.count} drains nearby — click to zoom in`, { direction: 'top' });
        cm.on('click', e => {
          L.DomEvent.stopPropagation(e);
          this.map.flyTo([cLat, cLon], 14, { duration: 0.5 });
        });
        grp.addLayer(cm);
      });
    }
  }

  applyRouteCorridorAssets(corridorAssets) {
    const grp = this.layers.corridor;
    grp.clearLayers();
    if (!corridorAssets) return;

    const existingMhIds = new Set((this.nearbyAssets?.manholes || []).map(m => m.id));
    (corridorAssets.blocked_manholes || []).forEach(mh => {
      if (existingMhIds.has(mh.id)) return;
      const bm = L.marker([mh.lat, mh.lon], {
        icon: L.divIcon({ className: 'manhole-icon mh-blocked', iconSize: [12, 12], iconAnchor: [6, 6] }),
        zIndexOffset: 550,
      }).bindTooltip(`Route Buffer Alert: ${mh.id} (${mh.dist_to_route_m}m)`, { direction: 'top' });
      bm.on('click', e => {
        L.DomEvent.stopPropagation(e);
        if (this.onManholeSelect) this.onManholeSelect(mh);
      });
      grp.addLayer(bm);
    });

    const existingHospIds = new Set((this.nearbyAssets?.hospitals || []).map(h => h.id));
    (corridorAssets.destination_hospitals || []).forEach(h => {
      if (existingHospIds.has(h.id)) return;
      const bg = this._hospitalMarkerColor(h.access_status);
      const marker = L.marker([h.lat, h.lon], {
        icon: L.divIcon({
          className: 'hosp-pin-wrap',
          html: `<div class="hosp-pin-badge" style="color:${bg}; border-color:${bg};">+</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        }),
      });
      marker.bindPopup(`
        <div class="map-popup">
          <strong style="color:${bg};">🏥 ${h.name}</strong><br>
          <span>Near Destination • <b>${h.dist_km} km</b></span><br>
          <span>Access: <b>${h.access_status}</b></span>
        </div>
      `);
      grp.addLayer(marker);
    });
  }

  clearRouteCorridorAssets() {
    this.layers.corridor.clearLayers();
  }

  setLayerVisible(key, visible) {
    const grp = this.layers[key];
    if (!grp) return;
    if (visible) {
      if (!this.map.hasLayer(grp)) this.map.addLayer(grp);
      if (key === 'manholes') {
        if (this.spatialMode === 'citizen' && this.nearbyAssets) {
          this.renderNearbyManholes(this.nearbyAssets.manholes || []);
        } else {
          this.refreshManholesViewport(true);
        }
      }
      if (key === 'nowcast') {
        this.cloudLayer?.setVisible(true);
        this.onNowcastLayerShow?.();
      }
      if (key === 'roads') {
        this.updateRoadZoomLod();
      }
      if (key === 'wards') {
        this.loadWardBoundaries();
      }
      if (key === 'dem' && grp.getLayers().length === 0) this.buildDemHeatmap();
    } else {
      if (key === 'nowcast') {
        this.cloudLayer?.setVisible(false);
      }
      if (this.map.hasLayer(grp)) this.map.removeLayer(grp);
      if (key === 'manholes') {
        if (this.mhAbort) this.mhAbort.abort();
        grp.clearLayers();
      }
    }
    const chk = document.querySelector(`[data-layer-toggle="${key}"]`);
    if (chk) chk.checked = visible;
  }

  recenterOnUserLocation() {
    const cur = this.userLocation || { lat: 13.0418, lon: 80.2341, label: 'T. Nagar' };
    this.flyToAndPulse(cur.lat, cur.lon, 14);
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        pos => {
          const { latitude, longitude } = pos.coords;
          if (this.isInsideChennai(latitude, longitude)) {
            this.setUserLocation(latitude, longitude, 'My GPS Location', false, 120);
            this.flyToAndPulse(latitude, longitude, 14);
          }
        },
        () => { },
        { enableHighAccuracy: false, timeout: 4000, maximumAge: 60000 }
      );
    }
  }

  flyToAndPulse(lat, lon, zoom = 16) {
    this.map.flyTo([lat, lon], zoom, { duration: 0.7 });
    this.layers.pulse.clearLayers();
    const ring = L.circleMarker([lat, lon], {
      interactive: false,
      radius: 16,
      color: '#06b6d4',
      weight: 3,
      fillColor: '#06b6d4',
      fillOpacity: 0.25,
    }).addTo(this.layers.pulse);
    setTimeout(() => this.layers.pulse.removeLayer(ring), 2600);
  }

  scheduleViewportRoads() {
    clearTimeout(this.roadsStreamTimer);
    this.roadsStreamTimer = setTimeout(() => {
      if (!this.map) return;
      const b = this.map.getBounds().pad(0.15);
      const qs = new URLSearchParams({
        min_lat: b.getSouth().toFixed(6),
        min_lon: b.getWest().toFixed(6),
        max_lat: b.getNorth().toFixed(6),
        max_lon: b.getEast().toFixed(6),
        zoom: String(Math.round(this.map.getZoom())),
        max_features: '1800',
        include_flooded: '1',
      });
      this._streamRoadsFromUrl(`/api/roads/viewport?${qs.toString()}`, true);
    }, 240);
  }

  async loadRoadsNear(lat, lon) {
    const qs = new URLSearchParams({
      lat: Number(lat).toFixed(5),
      lon: Number(lon).toFixed(5),
      radius_m: '2200',
      max_local: '1600',
      include_flooded: '1',
      max_flooded: '1200',
    });
    return this._streamRoadsFromUrl(`/api/roads/nearby?${qs.toString()}`, true);
  }

  async loadRoads() {
    const u = this.userLocation || { lat: 13.0418, lon: 80.2341 };
    return this.loadRoadsNear(u.lat, u.lon);
  }

  async _streamRoadsFromUrl(url, merge = true) {
    if (this.roadsAbort) this.roadsAbort.abort();
    this.roadsAbort = new AbortController();
    try {
      const res = await fetch(url, { signal: this.roadsAbort.signal });
      if (!res.ok) return;
      const geojson = await res.json();
      if (!merge || this.roadSubLayers.length > 6500) {
        this.rawRoadsData = geojson;
        this.buildRoadLayer(geojson, false);
      } else {
        this.buildRoadLayer(geojson, true);
      }
      this.applySimulation(this.simParams);
      if (!this._initialRoadsSignaled) {
        this._initialRoadsSignaled = true;
        if (this.onDataReady) this.onDataReady('roads', geojson);
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Roads fetch error:', err);
        if (!this._initialRoadsSignaled) {
          this._initialRoadsSignaled = true;
          if (this.onDataReady) this.onDataReady('roads', null);
        }
      }
    }
  }

  buildRoadLayer(geojsonData = this.rawRoadsData, merge = false) {
    if (!geojsonData) return;
    if (!merge || !this.roadGeoLayer) {
      this.layers.roads.clearLayers();
      this.roadSubLayers = [];
      this.loadedRoadFids.clear();
      this.roadGeoLayer = null;
    }

    const incoming = (geojsonData.features || []).filter(feat => {
      const fid = Number.isInteger(feat.id) ? feat.id : (Number.isInteger(feat._ffFid) ? feat._ffFid : null);
      if (fid !== null) {
        if (this.loadedRoadFids.has(fid)) return false;
        this.loadedRoadFids.add(fid);
      }
      return true;
    });

    if (!incoming.length) return;
    const filteredGeoJson = { type: 'FeatureCollection', features: incoming };

    let roadIdxCounter = this.roadSubLayers.length;
    const bindLayer = L.geoJSON(filteredGeoJson, {
      style: feat => this.computeRoadStyle(feat),
      onEachFeature: (feat, layer) => {
        const fid = Number.isInteger(feat.id) ? feat.id : roadIdxCounter++;
        feat._ffFid = fid;
        const coords = feat.geometry?.coordinates || [];
        if (coords.length) {
          const mid = coords[Math.floor(coords.length / 2)];
          feat._midLat = mid[1];
          feat._midLon = mid[0];
        }
        this.roadSubLayers.push({ feat, layer });
        layer.on('mouseover', () => this.highlightRoad(feat, layer, false));
        layer.on('mouseout', () => this.clearRoadHighlight(layer));
        layer.on('click', e => {
          L.DomEvent.stopPropagation(e);
          if (this.reportPickMode) {
            this.reportPickMode = false;
            document.body.classList.remove('pick-mode');
            this.onReportSpotPicked?.(e.latlng.lat, e.latlng.lng);
            return;
          }
          if (this.relocatePickMode && this.spatialMode === 'citizen') {
            this.setUserLocation(e.latlng.lat, e.latlng.lng, 'Pinned on Road', false);
            this.setRelocatePickMode(false);
            if (this.onRelocateDone) this.onRelocateDone(e.latlng.lat, e.latlng.lng);
            return;
          }
          if (this.streetViewMode && this.onStreetViewRequest) {
            const p = feat.properties || {};
            this.onStreetViewRequest(e.latlng.lat, e.latlng.lng, p.name || 'Street Corridor');
            return;
          }
          this.highlightRoad(feat, layer, true);
        });
      },
    });

    if (!this.roadGeoLayer) {
      this.roadGeoLayer = bindLayer;
      this.layers.roads.addLayer(this.roadGeoLayer);
    } else {
      bindLayer.eachLayer(l => this.roadGeoLayer.addLayer(l));
    }
    this.emitCounts();
  }

  clearRoadHighlight(layer) {
    if (this.hoveredLayer === layer) {
      if (layer === this.selectedRoadLayer) {
        layer.setStyle({ weight: 5.5, color: '#1D4ED8', opacity: 0.96 });
      } else {
        layer.setStyle(this.computeRoadStyle(layer.feature));
      }
      this.hoveredLayer = null;
    }
  }

  clearSelectedRoad() {
    if (this.selectedRoadLayer) {
      const prev = this.selectedRoadLayer;
      this.selectedRoadLayer = null;
      this.selectedRoadFeat = null;
      prev.setStyle(this.computeRoadStyle(prev.feature));
    }
  }

  _buildRoadAuditInfo(feat, layer) {
    const p = feat.properties || {};
    const { rainIntensity, durationMin, drainFactor } = this.simParams;
    const elev = Math.max(1.0, parseFloat(p.elevation_msl ?? 4.0));
    const runoffCoeff = parseFloat(p.runoff_coeff ?? 0.75);
    const hw = String(p.highway || '').toLowerCase();
    const localBlocked = this._hasNearbyBlockedManhole(feat.geometry?.coordinates);

    let flowLabel = 'Flat / Water Accumulation Zone';
    if (localBlocked) flowLabel = 'Backflow / Accumulation Zone';
    else if (elev >= 7.0) flowLabel = 'Fast Gravity Runoff Slope';
    else if (elev >= 4.0) flowLabel = 'Moderate Runoff Gradient';

    let surfaceMaterial = 'Semi-Paved Urban Street';
    if (runoffCoeff >= 0.85 || hw === 'primary' || hw === 'trunk' || hw === 'secondary') {
      surfaceMaterial = 'Impervious Asphalt Arterial';
    } else if (runoffCoeff < 0.68 || hw === 'track' || hw === 'unclassified') {
      surfaceMaterial = 'Pervious / Residential Lane';
    }

    if (typeof p._effectiveLps !== 'number') {
      this.computeRoadStyle(feat);
    }
    const d = Number(p._liveDepth ?? 0.0);
    const intakeLps = Number(p._effectiveLps ?? 3.5);
    const clearMins = Number(p._clearanceMins ?? 0);
    const boundsCenter = layer ? layer.getBounds().getCenter() : { lat: feat._midLat || 13.0418, lng: feat._midLon || 80.2341 };

    return {
      fid: Number.isInteger(feat._ffFid) ? feat._ffFid : null,
      name: p.name || p.highway || 'Urban Corridor',
      elevation_msl: Math.round(elev * 10) / 10,
      flow_label: flowLabel,
      surface: surfaceMaterial,
      intake_lps: Math.round(intakeLps * 10) / 10,
      depth_cm: Math.round(d * 10) / 10,
      clearance_mins: clearMins,
      local_blocked: localBlocked,
      rain_intensity: rainIntensity,
      duration_min: durationMin,
      drain_factor: drainFactor,
      lat: boundsCenter.lat,
      lon: boundsCenter.lng,
    };
  }

  highlightRoad(feat, layer, openDrawer) {
    if (this.hoveredLayer && this.hoveredLayer !== this.selectedRoadLayer && this.roadGeoLayer) {
      this.hoveredLayer.setStyle(this.computeRoadStyle(this.hoveredLayer.feature));
    }
    if (openDrawer) {
      if (this.selectedRoadLayer && this.selectedRoadLayer !== layer) {
        this.selectedRoadLayer.setStyle(this.computeRoadStyle(this.selectedRoadLayer.feature));
      }
      this.selectedRoadFeat = feat;
      this.selectedRoadLayer = layer;
      layer.setStyle({ weight: 5.5, color: '#1D4ED8', opacity: 0.96 });
    } else {
      this.hoveredLayer = layer;
      if (layer !== this.selectedRoadLayer) {
        layer.setStyle({ weight: 5, color: '#2563EB', opacity: 0.92 });
      }
    }

    const p = feat.properties || {};
    const d = p._liveDepth || 0.0;
    const lbl = d > 7.0 ? 'Severe Flooding (>7cm)' : (d >= 1.5 ? 'Caution (1.5–7cm)' : 'Clear (<1.5cm)');
    layer.bindTooltip(`${p.name || 'Street'} · ${d.toFixed(1)} cm · ${lbl}`, { sticky: true, direction: 'top' }).openTooltip();

    if (this.onRoadInspect) {
      this.onRoadInspect(this._buildRoadAuditInfo(feat, layer), openDrawer, false);
    }
  }

  refreshSelectedRoad() {
    if (!this.selectedRoadFeat || !this.selectedRoadLayer || !this.onRoadInspect) return;
    this.selectedRoadLayer.setStyle({ weight: 5.5, color: '#1D4ED8', opacity: 0.96 });
    this.onRoadInspect(this._buildRoadAuditInfo(this.selectedRoadFeat, this.selectedRoadLayer), true, true);
  }

  selectSampleStreetNearUser() {
    if (!this.roadSubLayers.length) return false;
    const u = this.userLocation || { lat: 13.0418, lon: 80.2341 };
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < this.roadSubLayers.length; i++) {
      const item = this.roadSubLayers[i];
      if (item.feat._midLat === undefined) continue;
      const distKm = Math.hypot((item.feat._midLat - u.lat) * 111.0, (item.feat._midLon - u.lon) * 108.0);
      if (distKm > 1.8) continue;
      const d = Number(item.feat.properties?._liveDepth || 0);
      const score = d * 10 - distKm;
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    if (!best) best = this.roadSubLayers[0];
    if (best) {
      this.highlightRoad(best.feat, best.layer, true);
      return true;
    }
    return false;
  }

  _hasNearbyBlockedManhole(coords) {
    if (!this.blockedManholes.length || !coords || !coords.length) return false;
    const mid = coords[Math.floor(coords.length / 2)];
    const rLon = mid[0];
    const rLat = mid[1];
    for (let i = 0; i < this.blockedManholes.length; i++) {
      const mh = this.blockedManholes[i];
      if (Math.abs(mh.lat - rLat) < 0.0022 && Math.abs(mh.lon - rLon) < 0.0022) {
        return true;
      }
    }
    return false;
  }

  computeRoadStyle(feat) {
    const p = feat.properties || {};
    const { rainIntensity, durationMin, drainFactor } = this.simParams;
    const elev = Math.max(1.0, parseFloat(p.elevation_msl || 4.0));
    const runoffCoeff = parseFloat(p.runoff_coeff || 0.75);

    const roadArea = 1200.0;
    const rainRateLps = (rainIntensity / 3600.0) * roadArea;
    const runoffRateLps = rainRateLps * runoffCoeff;

    const dia = parseInt(p.pipe_dia_mm || 350, 10);
    let baseIntake = 6.0;
    if (dia >= 1200) baseIntake = 32.0;
    else if (dia >= 900) baseIntake = 20.0;
    else if (dia >= 600) baseIntake = 12.0;

    const localBlocked = this._hasNearbyBlockedManhole(feat.geometry?.coordinates);
    const localDrainFactor = localBlocked ? Math.min(drainFactor, 0.08) : drainFactor;

    const gravityMult = elev < 3.5 ? 0.40 : (elev < 6.5 ? 0.75 : 1.15);
    const drainRateLps = baseIntake * localDrainFactor * gravityMult;

    const netInflow = Math.max(0.0, runoffRateLps - drainRateLps);
    const accumulatedLiters = netInflow * (durationMin * 60.0);
    const poolingMult = 1.0 + (1.8 / Math.pow(elev, 0.65));
    const totalPooledLiters = accumulatedLiters * (localBlocked ? poolingMult * 1.45 : poolingMult);
    const surcharge = (localBlocked && rainIntensity > 0) ? 4.5 : 0.0;
    const depthCM = Math.round(((totalPooledLiters / roadArea) * 0.1 + surcharge) * 10) / 10;

    let clearMins = 0;
    if (depthCM > 0 && drainRateLps > 0) {
      clearMins = Math.round((totalPooledLiters / drainRateLps) / 60.0);
    }

    p._liveDepth = depthCM;
    p._effectiveLps = Math.round(drainRateLps * 10) / 10;
    p._clearanceMins = clearMins;

    return this._styleForDepth(feat, depthCM);
  }

  _styleForDepth(feat, depthCM) {
    if (depthCM < 1.5) {
      return { color: '#64748B', weight: 4.5, opacity: 0.008 };
    }
    const zoom = this.map ? this.map.getZoom() : 13;
    const zoomedIn = zoom >= 13;
    const midLat = feat._midLat;
    const midLon = feat._midLon;
    const u = this.userLocation;
    let inFocus = zoomedIn;
    if (midLat !== undefined && u) {
      const distKm = Math.hypot((midLat - u.lat) * 111.0, (midLon - u.lon) * 108.0);
      const in2km = distKm <= 2.25;
      const inView = zoomedIn && this.map && this.map.getBounds().pad(0.1).contains([midLat, midLon]);
      inFocus = in2km || inView;
    }

    if (depthCM > 7.0) {
      return inFocus
        ? { color: '#EF4444', weight: 3.4, opacity: 0.92 }
        : { color: '#EF4444', weight: 2.8, opacity: 0.80 };
    }
    return inFocus
      ? { color: '#F59E0B', weight: 2.6, opacity: 0.84 }
      : { color: '#F59E0B', weight: 2.0, opacity: 0.48 };
  }

  setStreetViewMode(enabled) {
    this.streetViewMode = !!enabled;
    document.body.classList.toggle('streetview-mode', this.streetViewMode);
    if (this.streetViewMode) {
      if (!this.map.hasLayer(this.svCoverageLayer)) this.svCoverageLayer.addTo(this.map);
    } else {
      if (this.map.hasLayer(this.svCoverageLayer)) this.map.removeLayer(this.svCoverageLayer);
    }
  }

  updateRoadZoomLod() {
    if (!this.roadSubLayers.length) return;
    for (let i = 0; i < this.roadSubLayers.length; i++) {
      const { feat, layer } = this.roadSubLayers[i];
      if (layer === this.hoveredLayer) continue;
      const d = feat.properties?._liveDepth;
      layer.setStyle(typeof d === 'number' ? this._styleForDepth(feat, d) : this.computeRoadStyle(feat));
    }
  }

  async fetchSimulatedHazards({ rainIntensity, durationMin = 60, drainFactor = 0.5, useNowcast = false, horizonMin = 0 }) {
    if (this.simAbort) this.simAbort.abort();
    this.simAbort = new AbortController();
    try {
      const res = await fetch('/api/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: this.simAbort.signal,
        body: JSON.stringify({
          rain_intensity: rainIntensity,
          duration_min: durationMin,
          drain_factor: drainFactor,
          use_nowcast: useNowcast,
          horizon_min: horizonMin,
          sparse: true,
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const depthsMap = data?.depths || {};
      const hotspots = [];
      if (this.map.hasLayer(this.layers.wards)) {
        this.refreshWardSummary();
      }
      for (let i = 0; i < this.roadSubLayers.length; i++) {
        const { feat, layer } = this.roadSubLayers[i];
        const fid = Number.isInteger(feat._ffFid) ? feat._ffFid : i;
        const d = Number(depthsMap[String(fid)] || 0);
        feat.properties._liveDepth = d;
        if (layer !== this.hoveredLayer && layer !== this.selectedRoadLayer) {
          layer.setStyle(this._styleForDepth(feat, d));
        }
        if (d > 0) {
          const lps = Math.max(0.4, Number(feat.properties?._effectiveLps || 3.5));
          feat.properties._clearanceMins = Math.round(((d / 0.1) * 1200.0) / lps / 60.0);
        } else {
          feat.properties._clearanceMins = 0;
        }
        if (d > 7.0 && hotspots.length < 35 && feat._midLat !== undefined) {
          hotspots.push({
            name: feat.properties?.name || 'Flooded Street',
            depth_cm: d,
            lat: feat._midLat,
            lon: feat._midLon,
          });
        }
      }
      hotspots.sort((a, b) => b.depth_cm - a.depth_cm);
      return hotspots;
    } catch (err) {
      if (err.name !== 'AbortError') console.error('Sparse simulate error:', err);
      return null;
    }
  }

  applySimulation(params) {
    this.simParams = { ...this.simParams, ...params };
    if (!this.roadSubLayers.length) return [];

    const key = `${this.simParams.rainIntensity}_${this.simParams.durationMin}_${this.simParams.drainFactor.toFixed(2)}_${this.blockedManholes.length}`;
    const cached = this._simFrameCache.get(key);
    const n = this.roadSubLayers.length;

    if (cached && cached.depths.length === n) {
      for (let i = 0; i < n; i++) {
        const { feat, layer } = this.roadSubLayers[i];
        const d = cached.depths[i];
        feat.properties._liveDepth = d;
        feat.properties._effectiveLps = cached.lps[i];
        feat.properties._clearanceMins = cached.clear[i];
        if (layer !== this.hoveredLayer && layer !== this.selectedRoadLayer) {
          layer.setStyle(this._styleForDepth(feat, d));
        }
      }
      return cached.hotspots;
    }

    const depths = new Float32Array(n);
    const lps = new Float32Array(n);
    const clear = new Int32Array(n);
    const hotspots = [];
    for (let i = 0; i < n; i++) {
      const { feat, layer } = this.roadSubLayers[i];
      const style = this.computeRoadStyle(feat);
      if (layer !== this.hoveredLayer && layer !== this.selectedRoadLayer) layer.setStyle(style);
      const d = feat.properties._liveDepth || 0;
      depths[i] = d;
      lps[i] = feat.properties._effectiveLps || 0;
      clear[i] = feat.properties._clearanceMins || 0;
      if (d > 7.0 && hotspots.length < 35) {
        const coords = feat.geometry?.coordinates || [];
        const mid = coords[Math.floor(coords.length / 2)];
        if (mid) {
          hotspots.push({
            name: feat.properties.name || 'Flooded Corridor',
            depth_cm: d,
            elevation_msl: feat.properties.elevation_msl || 4.0,
            lat: mid[1],
            lon: mid[0],
          });
        }
      }
    }
    hotspots.sort((a, b) => b.depth_cm - a.depth_cm);
    if (this._simFrameCache.size >= 14) {
      const firstKey = this._simFrameCache.keys().next().value;
      this._simFrameCache.delete(firstKey);
    }
    this._simFrameCache.set(key, { depths, lps, clear, hotspots });
    return hotspots;
  }

  buildDemHeatmap() {
    if (!this.rawRoadsData) return;
    this.layers.dem.clearLayers();
    const feats = this.rawRoadsData.features || [];
    for (let i = 0; i < feats.length; i += 4) {
      const f = feats[i];
      const elev = parseFloat(f.properties?.elevation_msl || 5.0);
      if (elev >= 4.2) continue;
      const coords = f.geometry?.coordinates;
      if (!coords || !coords.length) continue;
      const mid = coords[Math.floor(coords.length / 2)];
      const isDeepBasin = elev < 2.5;
      L.circleMarker([mid[1], mid[0]], {
        interactive: false,
        radius: isDeepBasin ? 9 : 6,
        stroke: false,
        fillColor: isDeepBasin ? '#7c3aed' : '#3b82f6',
        fillOpacity: isDeepBasin ? 0.28 : 0.16,
      }).addTo(this.layers.dem);
    }
  }

  async loadHospitals() {
    try {
      const res = await fetch('/api/hospitals');
      const data = await res.json();
      this.hospitals = (data.features || []).map(f => ({
        name: f.properties?.name || 'Healthcare Facility',
        type: f.properties?.type || 'hospital',
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
      }));

      const hLayer = L.geoJSON(data, {
        pointToLayer: (feat, latlng) => L.marker(latlng, {
          icon: L.divIcon({ className: 'hospital-marker', html: '+', iconSize: [18, 18], iconAnchor: [9, 9] }),
        }),
        onEachFeature: (feat, layer) => {
          const p = feat.properties || {};
          layer.bindPopup(`
            <div class="map-popup">
              <strong style="color:#ef4444;">🏥 ${p.name}</strong><br>
              <span>Type: ${(p.type || 'Clinic').toUpperCase()}</span><br>
              <button type="button" class="popup-action-btn" data-hosp-dest="${feat.geometry.coordinates[1]},${feat.geometry.coordinates[0]},${encodeURIComponent(p.name)}">
                🚑 Route Safe Path Here
              </button>
            </div>
          `);
        },
      });
      this.layers.hospitals.addLayer(hLayer);
      this.emitCounts();
      if (this.onDataReady) this.onDataReady('hospitals', this.hospitals);
    } catch (err) {
      console.error('Hospitals error:', err);
    }
  }

  setProblemFilter(filterKey) {
    this.problemFilter = filterKey || 'all';
    this.renderCityBlockedProblems();
  }

  renderCityBlockedProblems() {
    const grp = this.layers.cityProblems;
    if (!grp) return;
    grp.clearLayers();
    const flt = this.problemFilter || 'all';
    const isResolvedMode = flt === 'resolved';
    const rawList = isResolvedMode ? (this.resolvedManholes || []) : (this.blockedManholes || []);

    const items = rawList.filter(mh => {
      if (isResolvedMode) return true;
      const notes = String(mh.report_notes || mh.notes || '').toLowerCase();
      const confs = Number(mh.confirmations || 1);
      const isVerified = Boolean(mh.verified || mh.community_status === 'COMMUNITY_VERIFIED' || confs >= 3);
      if (flt === 'verified') return isVerified;
      if (flt === 'waterlogging') return /waterlog|flood|puddle|overflow|backflow/.test(notes);
      if (flt === 'choked') {
        const onlyWater = /waterlog|puddle/.test(notes) && !/choke|drain|manhole|silt|open|damage|block/.test(notes);
        return !onlyWater;
      }
      return true;
    });

    items.forEach(mh => {
      if (!Number.isFinite(Number(mh.lat)) || !Number.isFinite(Number(mh.lon))) return;
      const confs = Number(mh.confirmations || 1);
      const isVerified = Boolean(mh.verified || mh.community_status === 'COMMUNITY_VERIFIED' || confs >= 3);
      const cls = isResolvedMode
        ? 'manhole-icon mh-resolved'
        : (isVerified ? 'manhole-icon mh-verified' : 'manhole-icon mh-blocked');
      const sz = isVerified ? [18, 18] : [14, 14];
      const anc = isVerified ? [9, 9] : [7, 7];

      const bm = L.marker([mh.lat, mh.lon], {
        icon: L.divIcon({
          className: cls,
          iconSize: sz,
          iconAnchor: anc,
          html: isVerified && !isResolvedMode ? '✓' : (isResolvedMode ? '✔' : ''),
        }),
        zIndexOffset: isVerified ? 620 : 560,
      }).bindTooltip(
        `${isResolvedMode ? '✅ Cleared' : (isVerified ? '✓ Community Verified' : '⚠ Reported Issue')} · ${mh.street || mh.id}`,
        { direction: 'top' }
      );

      bm.on('click', e => {
        L.DomEvent.stopPropagation(e);
        if (window.innerWidth <= 768 && this.spatialMode === 'citizen' && this.onProblemPinSelect) {
          this.onProblemPinSelect(mh, { isResolved: isResolvedMode });
          return;
        }
        const statusBadge = isResolvedMode
          ? `<span class="pin-pop-badge resolved">✓ Resolved</span>`
          : (isVerified
            ? `<span class="pin-pop-badge verified">✓ Verified (${confs})</span>`
            : `<span class="pin-pop-badge pending">Pending · ${confs}/3</span>`);
        const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const rawNote = String(mh.report_notes || mh.notes || mh.resolution_notes || 'Stormwater blockage reported');
        const tagMatch = rawNote.match(/^\[([^\]]+)\]\s*(.*)$/);
        const issueCategory = tagMatch ? esc(tagMatch[1]) : (isResolvedMode ? 'Field Resolution' : 'Citizen Report');
        const notesTxt = esc(tagMatch ? (tagMatch[2] || tagMatch[1]) : rawNote);
        const repCount = Number(mh.total_complaints || 1);
        const lastRaised = esc(mh.last_reported_at || mh.last_reported || 'Recent');
        const avgFix = mh.avg_resolution_hours != null ? `${mh.avg_resolution_hours} hrs` : 'Pending';
        const toneCls = isResolvedMode ? 'is-resolved' : (isVerified ? 'is-verified' : 'is-pending');
        const letterBtn = isVerified && !isResolvedMode
          ? `<button type="button" class="pin-pop-btn pin-pop-letter" data-gcc-letter="${esc(mh.id)}">📄 Draft GCC Letter</button>`
          : '';
        const actionsHtml = isResolvedMode
          ? `<div class="pin-pop-meta">✓ Cleared ${esc(mh.resolved_at || '')}</div>`
          : `
            <div class="pin-pop-actions">
              <button type="button" class="pin-pop-btn pin-pop-confirm" data-confirm-mh="${esc(mh.id)}">👍 I See This Too (${confs})</button>
              <button type="button" class="pin-pop-btn pin-pop-proof" data-report-mh="${esc(mh.id)}">📸 Add Proof</button>
              ${letterBtn}
            </div>
          `;
        const histElId = `pop-hist-${String(mh.id).replace(/[^A-Za-z0-9_-]/g, '')}`;
        const html = `
          <div class="pin-pop-card ${toneCls}">
            <div class="pin-pop-accent"></div>
            <div class="pin-pop-head">
              <span class="pin-pop-id mono">${esc(mh.id)}</span>
              ${statusBadge}
            </div>
            <div class="pin-pop-street">${esc(mh.street || 'Chennai Street Drain')}</div>
            <div class="pin-pop-note-box">
              <span class="pin-pop-note-lbl">${issueCategory}</span>
              <p class="pin-pop-notes">${notesTxt}</p>
            </div>
            <div class="pin-history-grid" id="${histElId}-sum">
              <div class="pin-kpi"><span>Reports</span><b>${repCount}×</b></div>
              <div class="pin-kpi"><span>Last Raised</span><b>${lastRaised}</b></div>
              <div class="pin-kpi"><span>Avg Fix</span><b>${avgFix}</b></div>
            </div>
            <details class="pin-history-details">
              <summary>Complaint History Timeline</summary>
              <div class="pin-history-list" id="${histElId}-list">Loading history...</div>
            </details>
            ${actionsHtml}
          </div>
        `;
        bm.bindPopup(html, { maxWidth: 316, minWidth: 272, className: 'ff-leaflet-popup' }).openPopup();

        fetch(`/api/manholes/${encodeURIComponent(mh.id)}/history`)
          .then(r => (r.ok ? r.json() : null))
          .then(h => {
            if (!h) return;
            const sumEl = document.getElementById(`${histElId}-sum`);
            const listEl = document.getElementById(`${histElId}-list`);
            if (sumEl) {
              const tc = Number(h.total_complaints || 0);
              const lr = esc(h.last_reported_at || 'N/A');
              const af = h.avg_resolution_hours != null ? `${h.avg_resolution_hours} hrs` : 'Pending';
              sumEl.innerHTML = `<div class="pin-kpi"><span>Reports</span><b>${tc}×</b></div><div class="pin-kpi"><span>Last Raised</span><b>${lr}</b></div><div class="pin-kpi"><span>Avg Fix</span><b>${af}</b></div>`;
            }
            if (listEl) {
              const evs = h.history || [];
              listEl.innerHTML = evs.length
                ? evs.slice().reverse().slice(0, 8).map(ev =>
                  `<div class="pin-hist-ev"><span class="pin-hist-tag">${esc(ev.event_type)}</span> <small>${esc(ev.timestamp)}</small>${ev.notes ? `<p>${esc(ev.notes)}</p>` : ''}</div>`
                ).join('')
                : '<span>No past events logged.</span>';
            }
          })
          .catch(() => { });
      });
      grp.addLayer(bm);
    });
  }

  async refreshWardSummary() {
    try {
      const res = await fetch('/api/wards/summary');
      if (!res.ok) return;
      const data = await res.json();
      this.wardSummaryMap = data?.wards || {};
    } catch {
      /* ignore non-fatal summary error */
    }
  }

  async loadWardBoundaries() {
    const grp = this.layers.wards;
    if (!grp) return;
    if (this._wardsLoaded) {
      await this.refreshWardSummary();
      return;
    }
    this._wardsLoaded = true;
    const baseStyle = { color: '#475569', weight: 1, dashArray: '4 4', fillColor: '#64748B', fillOpacity: 0.04 };
    try {
      const [wRes] = await Promise.all([fetch('/api/wards'), this.refreshWardSummary()]);
      if (!wRes.ok) return;
      const geo = await wRes.json();
      grp.clearLayers();
      const wardLayer = L.geoJSON(geo, {
        style: () => baseStyle,
        onEachFeature: (feat, lyr) => {
          lyr.on('click', async e => {
            L.DomEvent.stopPropagation(e);
            if (this._selectedWardLayer && this._selectedWardLayer !== lyr) {
              this._selectedWardLayer.setStyle(baseStyle);
            }
            this._selectedWardLayer = lyr;
            lyr.setStyle({ color: '#1D4ED8', weight: 2.2, dashArray: '', fillColor: '#3B82F6', fillOpacity: 0.14 });
            if (!this.wardSummaryMap || !Object.keys(this.wardSummaryMap).length) {
              await this.refreshWardSummary();
            }
            const p = feat.properties || {};
            const s = (this.wardSummaryMap && this.wardSummaryMap[String(p.ward_id)]) || {};
            const html = `
              <div class="map-popup">
                <strong>Ward #${p.ward_id} — ${p.zone_name || 'Chennai'}</strong><br>
                <span>Avg Depth: <b>${s.avg_depth_cm ?? 0} cm</b> (Max ${s.max_depth_cm ?? 0} cm)</span><br>
                <span>Flooded Streets: <b>${s.flooded_roads ?? 0}</b> / ${s.road_count ?? 0}</span><br>
                <span>Open Blocked Drains: <b>${s.blocked_manholes ?? 0}</b></span>
              </div>
            `;
            lyr.bindPopup(html).openPopup(e.latlng);
          });
        },
      });
      grp.addLayer(wardLayer);
      wardLayer.bringToBack();
    } catch (err) {
      this._wardsLoaded = false;
      console.error('Ward boundaries error:', err);
    }
  }

  async loadAdminOverlays() {
    try {
      const ovRes = await fetch('/api/admin/overview', { priority: 'low' });
      const ovData = await ovRes.json();

      this.blockedManholes = ovData.manholes?.blocked_manholes || [];
      this.resolvedManholes = ovData.manholes?.resolved_audits || [];
      this.totalManholes = ovData.manholes?.total_active_manholes || 223275;

      if (this.spatialMode === 'citizen') {
        this.renderCityBlockedProblems();
      }

      this.emitCounts();
      if (this.onDataReady) this.onDataReady('overview', ovData);
    } catch (err) {
      console.error('Overlays load error:', err);
    }
  }

  scheduleManholesRefresh() {
    clearTimeout(this.mhTimer);
    this.mhTimer = setTimeout(() => this.refreshManholesViewport(false), 120);
  }

  refreshManholesViewport(isUserTriggered = false) {
    if (!this.map.hasLayer(this.layers.manholes)) return;
    if (this.mhAbort) this.mhAbort.abort();
    this.mhAbort = new AbortController();

    const bounds = this.map.getBounds().pad(0.15);
    const zoom = Math.round(this.map.getZoom());
    const params = new URLSearchParams({
      min_lat: bounds.getSouth().toFixed(6),
      min_lon: bounds.getWest().toFixed(6),
      max_lat: bounds.getNorth().toFixed(6),
      max_lon: bounds.getEast().toFixed(6),
      zoom: String(zoom),
      limit: '3500',
    });

    const opts = { signal: this.mhAbort.signal };
    if (!isUserTriggered) opts.priority = 'low';

    fetch(`/api/manholes/viewport?${params.toString()}`, opts)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!data) return;
        const grp = this.layers.manholes;
        grp.clearLayers();

        if (data.mode === 'clusters' && Array.isArray(data.clusters)) {
          data.clusters.forEach(c => {
            const lbl = c.count >= 1000 ? `${(c.count / 1000).toFixed(c.count >= 10000 ? 0 : 1)}k` : String(c.count);
            const cm = L.marker([c.lat, c.lon], {
              icon: L.divIcon({
                html: `<div><span>${lbl}</span></div>`,
                className: 'marker-cluster mh-cluster',
                iconSize: L.point(36, 36),
              }),
            });
            cm.on('click', e => {
              L.DomEvent.stopPropagation(e);
              this.map.setView([c.lat, c.lon], Math.min(18, Math.max(zoom + 2, 15)));
            });
            grp.addLayer(cm);
          });
        } else if (data.mode === 'points' && Array.isArray(data.manholes)) {
          const r = zoom >= 17 ? 4.5 : 3.5;
          data.manholes.forEach(mh => {
            const dot = L.circleMarker([mh.lat, mh.lon], {
              radius: r,
              color: '#0F172A',
              weight: 1.1,
              fillColor: '#F59E0B',
              fillOpacity: 0.9,
            });
            dot.on('click', e => {
              L.DomEvent.stopPropagation(e);
              if (this.onManholeSelect) this.onManholeSelect(mh);
            });
            grp.addLayer(dot);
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
              if (this.onManholeSelect) this.onManholeSelect(mh);
            });
            grp.addLayer(bm);
          });
        }
      })
      .catch(err => {
        if (err.name !== 'AbortError') console.error('Manhole viewport error:', err);
      });
  }

  emitCounts() {
    if (!this.onCountsUpdate) return;
    const isCit = this.spatialMode === 'citizen';
    const mhCount = isCit
      ? (this.nearbyAssets?.counts?.total_manholes_in_radius ?? (this.nearbyAssets?.manholes?.length || 0))
      : this.totalManholes;
    const hospCount = isCit
      ? (this.nearbyAssets?.hospitals?.length || 0)
      : (this.hospitals.length || 1224);
    this.onCountsUpdate({
      roads: this.rawRoadsData ? (this.rawRoadsData.features || []).length : 74425,
      manholes: mhCount,
      blocked: isCit ? (this.nearbyAssets?.counts?.blocked_manholes ?? 0) : this.blockedManholes.length,
      hospitals: hospCount,
    });
  }
}
