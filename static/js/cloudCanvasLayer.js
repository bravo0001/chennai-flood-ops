/**
 * FloodForge Volumetric Cloud & Wind Advection Canvas Layer
 * Driven directly by /api/nowcast (ISRO MOSDAC + Open-Meteo Steering Winds).
 * Exposes window.FloodForgeCloudLayer for both ES module & classic script portals.
 */
(function (global) {
  'use strict';

  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    const s = String(str || 'cloud');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function compassDir(deg) {
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = 6371.0;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function computeAltitudeAlpha(zoom) {
    return Math.max(0, Math.min(1, (15.5 - zoom) / 2.0));
  }

  const CloudCanvasLayer = L.Layer.extend({
    initialize: function (options) {
      L.setOptions(this, options || {});
      this._nowcast = null;
      this._userLocation = { lat: 13.0418, lon: 80.2341 };
      this._targetHorizon = 0;
      this._currentCells = [];
      this._targetCells = [];
      this._fromCells = [];
      this._lerpStart = 0;
      this._lerpDurationMs = 380;
      this._rafId = null;
      this._lastFrameTs = 0;
      this._driftPhaseSec = 0;
      this._hoveredCellId = null;
      this._lastMousePt = null;
      this._lastRenderScreenCells = [];
      this._visible = true;
      this._reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    },

    onAdd: function (map) {
      this._map = map;
      this._visible = true;
      const container = map.getContainer();

      this._canvas = document.createElement('canvas');
      this._canvas.className = 'ff-cloud-canvas';
      this._canvas.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:420;';
      container.appendChild(this._canvas);

      this._tooltip = document.createElement('div');
      this._tooltip.className = 'ff-cloud-tooltip';
      this._tooltip.style.display = 'none';
      this._tooltip.hidden = true;
      container.appendChild(this._tooltip);

      this._deckHint = document.createElement('div');
      this._deckHint.className = 'ff-cloud-deck-hint';
      this._deckHint.style.display = 'none';
      this._deckHint.hidden = true;
      container.appendChild(this._deckHint);

      this._ctx = this._canvas.getContext('2d');
      this._resizeCanvas();

      map.on('move zoom zoomend viewreset resize', this._onMapTransform, this);
      map.on('mousemove', this._onMouseMove, this);
      map.on('mouseout', this._onMouseOut, this);

      this._startLoop();
    },

    onRemove: function (map) {
      this._visible = false;
      this._stopLoop();
      this._hideTooltip();
      this._hideDeckHint();
      map.off('move zoom zoomend viewreset resize', this._onMapTransform, this);
      map.off('mousemove', this._onMouseMove, this);
      map.off('mouseout', this._onMouseOut, this);
      if (this._canvas && this._canvas.parentNode) {
        this._canvas.parentNode.removeChild(this._canvas);
      }
      if (this._tooltip && this._tooltip.parentNode) {
        this._tooltip.parentNode.removeChild(this._tooltip);
      }
      if (this._deckHint && this._deckHint.parentNode) {
        this._deckHint.parentNode.removeChild(this._deckHint);
      }
      this._canvas = null;
      this._tooltip = null;
      this._deckHint = null;
      this._ctx = null;
      this._map = null;
    },

    setVisible: function (visible) {
      this._visible = !!visible;
      if (!this._visible) {
        this._hideTooltip();
        this._hideDeckHint();
        if (this._ctx && this._map) {
          const size = this._map.getSize();
          this._ctx.clearRect(0, 0, size.x, size.y);
        }
      } else {
        this._drawFrame(performance.now());
      }
    },

    setUserLocation: function (loc) {
      if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
        this._userLocation = { lat: loc.lat, lon: loc.lon };
      }
    },

    setNowcastData: function (nowcastPayload, userLocation) {
      this._nowcast = nowcastPayload || null;
      if (userLocation) this.setUserLocation(userLocation);
      this._applyTargetHorizon(this._targetHorizon, false);
    },

    setHorizonMinutes: function (horizonMin) {
      const h = Number(horizonMin) || 0;
      this._applyTargetHorizon(h, true);
    },

    _buildCellsForHorizon: function (horizonMin) {
      if (!this._nowcast) return [];
      const originCells = this._nowcast.active_cells || [];
      const traj = this._nowcast.trajectory || [];
      const cloudCover = this._nowcast.sources?.open_meteo?.cloud_cover_pct || {};
      const lowPct = Number(cloudCover.low ?? 25);
      const midPct = Number(cloudCover.mid ?? 20);
      const highPct = Number(cloudCover.high ?? 30);

      let rawCells = originCells;
      let stepRain = Number(this._nowcast.summary?.current_rain_mm_hr ?? 0);
      if (horizonMin > 0) {
        const step = traj.find(s => s.horizon_min === horizonMin);
        if (step) {
          rawCells = step.projected_cells || originCells;
          stepRain = Number(step.est_rain_mm_hr ?? stepRain);
        }
      }

      const fv = this._nowcast.fused_vector || {};
      return rawCells.map((c, idx) => {
        const altHpa = Number(c.altitude_hpa ?? 850);
        const layerDensity = altHpa > 700 ? lowPct : altHpa > 450 ? midPct : highPct;
        const bt = Number(c.ir1_bt_k ?? 232);
        const btWeight = bt < 220 ? 85 : bt < 230 ? 64 : 42;
        const densityPct = Math.round(Math.min(98, Math.max(22, Math.max(layerDensity, btWeight))));

        // Physical cloud cell radius in meters (2,500m to 6,500m)
        const baseMeters = bt < 220 ? 5200 : bt < 230 ? 4000 : 3000;
        const radiusM = Math.max(
          2500,
          Math.min(6500, Number(c.radius_m ?? baseMeters * (0.85 + densityPct / 260)))
        );
        const cellRain = Math.max(0, stepRain * (bt < 220 ? 1.25 : 0.85));

        const rng = mulberry32(hashSeed(c.cell_id || idx));
        const puffs = [];
        const puffCount = bt < 220 ? 10 : 8;
        for (let p = 0; p < puffCount; p++) {
          const ang = (p / puffCount) * Math.PI * 2 + rng() * 0.65;
          const distFrac = p === 0 ? 0.08 : 0.25 + rng() * 0.48;
          puffs.push({
            dx: Math.cos(ang) * distFrac,
            dy: Math.sin(ang) * distFrac * 0.72,
            rFrac: p === 0 ? 0.62 : 0.36 + rng() * 0.26,
            phase: rng() * Math.PI * 2,
          });
        }

        return {
          cell_id: c.cell_id || `CELL-${idx}`,
          lat: Number(c.lat),
          lon: Number(c.lon),
          altitude_hpa: altHpa,
          steering_layer: c.steering_layer || (altHpa > 700 ? '850hPa' : '500hPa'),
          u_ms: Number(c.u_ms ?? fv.u_ms ?? -3.5),
          v_ms: Number(c.v_ms ?? fv.v_ms ?? -1.5),
          speed_ms: Number(c.speed_ms ?? fv.speed_ms ?? 4.0),
          speed_kmh: Number(c.speed_kmh ?? fv.speed_kmh ?? 14.4),
          heading_deg: Number(c.heading_deg ?? fv.heading_deg ?? 240),
          bearing_deg: Number(c.bearing_deg ?? fv.bearing_deg ?? 60),
          ir1_bt_k: bt,
          arrival_eta_min: c.arrival_eta_min,
          density_pct: densityPct,
          rain_mm_hr: Math.round(cellRain * 10) / 10,
          radius_m: radiusM,
          radius_km: radiusM / 1000.0,
          puffs: puffs,
        };
      });
    },

    _applyTargetHorizon: function (horizonMin, animate) {
      this._targetHorizon = horizonMin;
      const nextTargets = this._buildCellsForHorizon(horizonMin);
      if (!animate || !this._currentCells.length) {
        this._fromCells = nextTargets.map(c => ({ ...c }));
        this._targetCells = nextTargets;
        this._currentCells = nextTargets.map(c => ({ ...c }));
        this._lerpStart = 0;
      } else {
        this._fromCells = this._currentCells.map(c => ({ ...c }));
        this._targetCells = nextTargets;
        this._lerpStart = performance.now();
      }
      this._drawFrame(performance.now());
    },

    _resizeCanvas: function () {
      if (!this._map || !this._canvas) return;
      const size = this._map.getSize();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this._canvas.width = Math.max(1, Math.floor(size.x * dpr));
      this._canvas.height = Math.max(1, Math.floor(size.y * dpr));
      this._canvas.style.width = `${size.x}px`;
      this._canvas.style.height = `${size.y}px`;
      if (this._ctx) {
        this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    },

    _onMapTransform: function (e) {
      if (e && e.type === 'resize') this._resizeCanvas();
      this._drawFrame(performance.now());
      this._evaluateHover();
    },

    _startLoop: function () {
      if (this._rafId) return;
      const step = ts => {
        if (!this._map) return;
        const dt = this._lastFrameTs ? Math.min(0.05, (ts - this._lastFrameTs) / 1000) : 0.016;
        this._lastFrameTs = ts;
        if (!this._reducedMotion) {
          this._driftPhaseSec += dt;
        }
        this._drawFrame(ts);
        this._rafId = requestAnimationFrame(step);
      };
      this._rafId = requestAnimationFrame(step);
    },

    _stopLoop: function () {
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
    },

    _interpolateCells: function (nowMs) {
      if (!this._targetCells.length) {
        this._currentCells = [];
        return;
      }
      let t = 1;
      if (this._lerpStart > 0) {
        const raw = Math.min(1, (nowMs - this._lerpStart) / this._lerpDurationMs);
        t = 1 - Math.pow(1 - raw, 3);
        if (raw >= 1) this._lerpStart = 0;
      }

      const byId = new Map(this._fromCells.map(c => [c.cell_id, c]));
      this._currentCells = this._targetCells.map(target => {
        const from = byId.get(target.cell_id);
        if (!from || t >= 1) return { ...target };
        return {
          ...target,
          lat: from.lat + (target.lat - from.lat) * t,
          lon: from.lon + (target.lon - from.lon) * t,
          rain_mm_hr: Math.round((from.rain_mm_hr + (target.rain_mm_hr - from.rain_mm_hr) * t) * 10) / 10,
        };
      });
    },

    _classifyAppearance: function (cell) {
      const rain = cell.rain_mm_hr;
      const bt = cell.ir1_bt_k;
      if (rain > 15 || bt < 218) {
        return {
          tier: 'storm',
          label: 'Heavy Storm Cell (Cumulonimbus)',
          core: 'rgba(30, 41, 59, 0.76)',
          mid: 'rgba(51, 65, 85, 0.56)',
          edge: 'rgba(71, 85, 105, 0.0)',
          shadow: 'rgba(15, 23, 42, 0.14)',
          hasRainStreaks: true,
        };
      }
      if (rain >= 2.5 || bt < 228) {
        return {
          tier: 'rain',
          label: cell.altitude_hpa > 700 ? 'Low-Level Rain Cloud' : 'Mid-Level Rain Band',
          core: 'rgba(100, 116, 139, 0.58)',
          mid: 'rgba(148, 163, 184, 0.44)',
          edge: 'rgba(148, 163, 184, 0.0)',
          shadow: 'rgba(15, 23, 42, 0.09)',
          hasRainStreaks: rain >= 6.0,
        };
      }
      return {
        tier: 'fair',
        label: cell.altitude_hpa <= 600 ? 'High Wispy Cloud Layer' : 'Light Fair-Weather Cloud',
        core: 'rgba(255, 255, 255, 0.52)',
        mid: 'rgba(241, 245, 249, 0.34)',
        edge: 'rgba(255, 255, 255, 0.0)',
        shadow: 'rgba(15, 23, 42, 0.06)',
        hasRainStreaks: false,
      };
    },

    _hideTooltip: function () {
      this._hoveredCellId = null;
      if (this._tooltip) {
        this._tooltip.style.display = 'none';
        this._tooltip.hidden = true;
      }
    },

    _hideDeckHint: function () {
      if (this._deckHint) {
        this._deckHint.style.display = 'none';
        this._deckHint.hidden = true;
      }
    },

    _updateDeckHint: function (zoom) {
      if (!this._deckHint || !this._map || !this._visible || zoom < 15.0 || !this._currentCells.length) {
        this._hideDeckHint();
        return;
      }
      const center = this._map.getCenter();
      let overheadCell = null;
      let bestDist = Infinity;
      for (let i = 0; i < this._currentCells.length; i++) {
        const c = this._currentCells[i];
        const distKm = haversineKm(c.lat, c.lon, center.lat, center.lng);
        if (distKm <= c.radius_km * 1.8 && distKm < bestDist) {
          bestDist = distKm;
          overheadCell = c;
        }
      }
      if (!overheadCell) {
        this._hideDeckHint();
        return;
      }
      this._deckHint.textContent = `Below cloud deck (${Math.round(overheadCell.altitude_hpa)} hPa) — Zoom out to view cloud cover`;
      this._deckHint.style.display = 'block';
      this._deckHint.hidden = false;
    },

    _drawFrame: function (nowMs) {
      if (!this._ctx || !this._map) return;
      const size = this._map.getSize();
      const ctx = this._ctx;
      ctx.clearRect(0, 0, size.x, size.y);

      if (!this._visible) {
        this._lastRenderScreenCells = [];
        this._hideTooltip();
        this._hideDeckHint();
        return;
      }

      this._interpolateCells(nowMs);
      const zoom = this._map.getZoom();
      const altitudeAlpha = computeAltitudeAlpha(zoom);

      this._updateDeckHint(zoom);

      if (altitudeAlpha <= 0.15) {
        this._hideTooltip();
      }

      if (!this._currentCells.length || altitudeAlpha <= 0.005) {
        this._lastRenderScreenCells = [];
        return;
      }

      const screenHits = [];
      ctx.save();
      ctx.globalAlpha = altitudeAlpha;

      for (let i = 0; i < this._currentCells.length; i++) {
        const cell = this._currentCells[i];
        const pt = this._map.latLngToContainerPoint([cell.lat, cell.lon]);
        const metersPerPixel =
          (156543.03392 * Math.cos((cell.lat * Math.PI) / 180)) / Math.pow(2, zoom);
        const pixelRadius = cell.radius_m / Math.max(0.01, metersPerPixel);

        if (
          pt.x + pixelRadius * 1.6 < 0 ||
          pt.y + pixelRadius * 1.6 < 0 ||
          pt.x - pixelRadius * 1.6 > size.x ||
          pt.y - pixelRadius * 1.6 > size.y
        ) {
          continue;
        }

        const style = this._classifyAppearance(cell);
        const isHovered = this._hoveredCellId === cell.cell_id;

        const speedMag = Math.max(0.5, Math.hypot(cell.u_ms, cell.v_ms));
        const ux = cell.u_ms / speedMag;
        const uy = -cell.v_ms / speedMag;

        screenHits.push({ cell, x: pt.x, y: pt.y, r: pixelRadius * 0.92, style });

        const shadowDx = Math.max(3, Math.min(18, pixelRadius * 0.05));
        const shadowDy = Math.max(4, Math.min(22, pixelRadius * 0.07));

        // 1. Soft ground shadow scaled proportionally to real geographic pixelRadius
        for (let p = 0; p < Math.min(5, cell.puffs.length); p++) {
          const pf = cell.puffs[p];
          const px = pt.x + pf.dx * pixelRadius + shadowDx;
          const py = pt.y + pf.dy * pixelRadius + shadowDy;
          const pr = pf.rFrac * pixelRadius * 0.9;
          const sg = ctx.createRadialGradient(px, py, pr * 0.1, px, py, pr);
          sg.addColorStop(0, style.shadow);
          sg.addColorStop(1, 'rgba(15, 23, 42, 0)');
          ctx.fillStyle = sg;
          ctx.beginPath();
          ctx.arc(px, py, pr, 0, Math.PI * 2);
          ctx.fill();
        }

        // 2. Organic multi-puff volumetric cloud mass proportional to pixelRadius
        const driftScale = Math.max(1.5, pixelRadius * 0.035);
        for (let p = 0; p < cell.puffs.length; p++) {
          const pf = cell.puffs[p];
          const driftWave = Math.sin(this._driftPhaseSec * (0.4 + speedMag * 0.05) + pf.phase) * driftScale;
          const px = pt.x + pf.dx * pixelRadius + ux * driftWave;
          const py = pt.y + pf.dy * pixelRadius + uy * driftWave;
          const pr = pf.rFrac * pixelRadius;

          const grad = ctx.createRadialGradient(px, py, pr * 0.08, px, py, pr);
          grad.addColorStop(0, style.core);
          grad.addColorStop(0.55, style.mid);
          grad.addColorStop(1, style.edge);

          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(px, py, pr, 0, Math.PI * 2);
          ctx.fill();
        }

        // 3. Wind-shear streamline wisps & storm rain streaks
        const wispCount = style.hasRainStreaks ? 6 : 3;
        ctx.strokeStyle = style.tier === 'storm' ? 'rgba(226, 232, 240, 0.36)' : 'rgba(29, 78, 216, 0.22)';
        ctx.lineWidth = Math.max(0.8, Math.min(2.0, pixelRadius * 0.014));
        ctx.lineCap = 'round';
        const streakLen = Math.max(6, Math.min(40, pixelRadius * 0.16));

        for (let w = 0; w < wispCount; w++) {
          const offsetScale = ((w - (wispCount - 1) / 2) / wispCount) * pixelRadius * 0.72;
          const cycle = (this._driftPhaseSec * (0.35 + speedMag * 0.04) + w * 0.37) % 1;
          const travel = (cycle - 0.5) * pixelRadius * 0.85;
          const sx = pt.x - uy * offsetScale + ux * travel;
          const sy = pt.y + ux * offsetScale + uy * travel;

          ctx.save();
          ctx.globalAlpha = altitudeAlpha * Math.sin(cycle * Math.PI) * 0.85;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(sx + ux * streakLen, sy + uy * streakLen);
          ctx.stroke();
          ctx.restore();
        }

        // 4. Hover outline highlight when cursor inspects this cloud mass
        if (isHovered && altitudeAlpha > 0.15) {
          ctx.save();
          ctx.strokeStyle = 'rgba(29, 78, 216, 0.65)';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, pixelRadius * 0.88, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }

      ctx.restore();
      this._lastRenderScreenCells = screenHits;
    },

    _evaluateHover: function () {
      if (!this._map || !this._tooltip || !this._visible) {
        this._hideTooltip();
        return;
      }
      const zoom = this._map.getZoom();
      const altitudeAlpha = computeAltitudeAlpha(zoom);
      if (altitudeAlpha <= 0.15 || !this._lastMousePt || !this._lastRenderScreenCells.length) {
        this._hideTooltip();
        return;
      }

      const cp = this._lastMousePt;
      let hit = null;
      let bestDist = Infinity;

      for (let i = 0; i < this._lastRenderScreenCells.length; i++) {
        const item = this._lastRenderScreenCells[i];
        const d = Math.hypot(cp.x - item.x, cp.y - item.y);
        if (d <= item.r && d < bestDist) {
          bestDist = d;
          hit = item;
        }
      }

      if (!hit) {
        this._hideTooltip();
        return;
      }

      const cell = hit.cell;
      this._hoveredCellId = cell.cell_id;
      const moveCompass = compassDir(cell.heading_deg);
      const distKm = haversineKm(
        cell.lat,
        cell.lon,
        this._userLocation.lat,
        this._userLocation.lon
      );

      let etaLine = `Passing ~${distKm.toFixed(1)} km away`;
      if (distKm <= cell.radius_km + 1.0) {
        etaLine = 'Overhead your area right now';
      } else if (cell.arrival_eta_min !== null && cell.arrival_eta_min !== undefined) {
        etaLine =
          cell.arrival_eta_min <= 0
            ? `Active near pin (${distKm.toFixed(1)} km)`
            : `Est. arrival in ~${Math.round(cell.arrival_eta_min)} min`;
      }

      this._tooltip.innerHTML = `
        <div class="ff-ct-title">${hit.style.label} • ${Math.round(cell.altitude_hpa)} hPa</div>
        <div class="ff-ct-row"><span>Movement</span><b>${cell.speed_kmh.toFixed(1)} km/h · Moving ${moveCompass} (${Math.round(cell.heading_deg)}°)</b></div>
        <div class="ff-ct-row"><span>Density &amp; Rain</span><b>${cell.density_pct}% Cover · ${cell.rain_mm_hr.toFixed(1)} mm/hr</b></div>
        <div class="ff-ct-eta">${etaLine}</div>
      `;

      const mapSize = this._map.getSize();
      const left = Math.min(mapSize.x - 265, Math.max(12, cp.x + 16));
      const top = Math.min(mapSize.y - 125, Math.max(64, cp.y - 18));
      this._tooltip.style.left = `${left}px`;
      this._tooltip.style.top = `${top}px`;
      this._tooltip.style.display = 'block';
      this._tooltip.hidden = false;
    },

    _onMouseMove: function (e) {
      this._lastMousePt = e ? e.containerPoint : null;
      this._evaluateHover();
    },

    _onMouseOut: function () {
      this._lastMousePt = null;
      this._hideTooltip();
    },
  });

  global.FloodForgeCloudLayer = CloudCanvasLayer;
})(window);
