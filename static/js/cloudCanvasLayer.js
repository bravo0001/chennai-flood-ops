/**
 * FloodForge Continuous Bilinear & Multi-Octave Volumetric Cloud Advection Layer
 * Driven directly by live /api/nowcast 36-point Open-Meteo spatial grid + MOSDAC.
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

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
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

  const MAX_COMPOSITE_ALPHA = 0.48;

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

      // Offscreen coarse atmospheric field buffer for seamless bilinear metaball upscaling
      this._fieldCanvas = document.createElement('canvas');
      this._fieldCtx = this._fieldCanvas.getContext('2d');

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
      if (this._canvas && this._canvas.parentNode) this._canvas.parentNode.removeChild(this._canvas);
      if (this._tooltip && this._tooltip.parentNode) this._tooltip.parentNode.removeChild(this._tooltip);
      if (this._deckHint && this._deckHint.parentNode) this._deckHint.parentNode.removeChild(this._deckHint);
      this._canvas = null;
      this._fieldCanvas = null;
      this._fieldCtx = null;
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
      const originCells = this._nowcast.cloud_cells || this._nowcast.active_cells || [];
      const traj = this._nowcast.trajectory || [];
      const cloudCover = this._nowcast.sources?.open_meteo?.cloud_cover_pct || {};
      const defaultTotal = Number(this._nowcast.cloud_cover_pct ?? cloudCover.total ?? 0);

      let rawCells = originCells;
      let stepRain = Number(this._nowcast.summary?.current_rain_mm_hr ?? 0);
      if (horizonMin > 0) {
        const step = traj.find(s => s.horizon_min === horizonMin);
        if (step) {
          rawCells = step.projected_cells || originCells;
          stepRain = Number(step.est_rain_mm_hr ?? stepRain);
        }
      }

      if (!rawCells || !rawCells.length) return [];

      const fv = this._nowcast.fused_vector || {};
      return rawCells.map((c, idx) => {
        const altHpa = Number(c.altitude_hpa ?? 850);
        const bt = Number(c.ir1_bt_k ?? 238);
        const densityPct = Math.round(
          Math.min(100, Math.max(15, Number(c.density_pct ?? (c.density != null ? c.density * 100 : defaultTotal))))
        );
        const cellRain = Math.max(0, Number(c.rain_mm_hr ?? stepRain));
        const radiusM = Math.max(
          3500,
          Math.min(15500, Number(c.radius_m ?? 9500 + (densityPct / 100) * 4500))
        );

        const uMs = Number(c.u_ms ?? fv.u_ms ?? -3.5);
        const vMs = Number(c.v_ms ?? fv.v_ms ?? -1.5);
        const windMag = Math.max(0.4, Math.hypot(uMs, vMs));
        const windUx = uMs / windMag;
        const windUy = -vMs / windMag;
        const windAngle = Math.atan2(windUy, windUx);

        // Multi-lobe asymmetric windswept silhouettes aligned along real (u, v) wind vector
        const rng = mulberry32(hashSeed(c.cell_id || idx));
        const lobes = [];
        for (let l = 0; l < 5; l++) {
          const axial = l === 0 ? (rng() - 0.5) * 0.14 : -0.58 + (l - 1) * 0.36 + (rng() - 0.5) * 0.24;
          const lateral = l === 0 ? (rng() - 0.5) * 0.12 : (rng() - 0.5) * 0.54;
          const dx = windUx * axial - windUy * lateral;
          const dy = windUy * axial + windUx * lateral;
          lobes.push({
            dx: dx,
            dy: dy,
            scaleX: l === 0 ? 0.92 + rng() * 0.22 : 0.64 + rng() * 0.38,
            scaleY: l === 0 ? 0.62 + rng() * 0.18 : 0.44 + rng() * 0.28,
            rot: windAngle + (rng() - 0.5) * 0.42,
            phase: rng() * Math.PI * 2,
            lobeWeight: l === 0 ? 1.0 : 0.78 + rng() * 0.22,
          });
        }

        return {
          cell_id: c.cell_id || `GRID-${idx}`,
          lat: Number(c.lat),
          lon: Number(c.lon),
          altitude_hpa: altHpa,
          steering_layer: c.steering_layer || (altHpa > 700 ? '850hPa' : '500hPa'),
          u_ms: uMs,
          v_ms: vMs,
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
          lobes: lobes,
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
        this._ctx.imageSmoothingEnabled = true;
        this._ctx.imageSmoothingQuality = 'high';
      }
      if (this._fieldCanvas) {
        this._fieldCanvas.width = Math.max(64, Math.round(size.x / 6));
        this._fieldCanvas.height = Math.max(48, Math.round(size.y / 6));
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
        if (window.__ffSplashBusy) {
          this._lastFrameTs = ts;
          this._rafId = requestAnimationFrame(step);
          return;
        }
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
      const dens = cell.density_pct;
      if (rain >= 15) {
        return {
          tier: 'storm',
          label: 'Heavy Rainband (Convective)',
          topRgba: [71, 85, 105, 0.55],
          edgeRgba: [241, 245, 249, 0.50],
          hasRainStreaks: true,
        };
      }
      if (rain >= 2) {
        return {
          tier: 'rain',
          label: cell.altitude_hpa > 700 ? 'Low-Level Rain Cumulus' : 'Mid-Level Rain Band',
          topRgba: [226, 232, 240, 0.62],
          edgeRgba: [100, 116, 139, 0.42],
          hasRainStreaks: true,
        };
      }
      const coverScale = 0.75 + (Math.min(100, Math.max(15, dens)) / 100) * 0.25;
      return {
        tier: 'fair',
        label: cell.altitude_hpa <= 450 ? 'High Cirrus Veil' : 'Scattered Fair Clouds',
        topRgba: [255, 255, 255, 0.65 * coverScale],
        edgeRgba: [203, 213, 225, 0.25 * coverScale],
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
      if (!this._deckHint || !this._map || !this._visible || !this._nowcast) {
        this._hideDeckHint();
        return;
      }
      const fetchedIst = this._nowcast.fetched_at_ist || '';
      const coverPct = Math.round(Number(this._nowcast.cloud_cover_pct ?? 0));
      const fv = this._nowcast.fused_vector || {};
      const windTxt = `${Math.round(Number(fv.speed_kmh ?? 0))} km/h ${fv.compass || ''}`.trim();

      const compactMob = (typeof window !== 'undefined' && window.innerWidth <= 768);
      const timeOnly = fetchedIst ? fetchedIst.split(',').pop().trim() : 'Live';

      if (zoom >= 15.0 && this._currentCells.length) {
        const center = this._map.getCenter();
        let overheadCell = null;
        let bestDist = Infinity;
        for (let i = 0; i < this._currentCells.length; i++) {
          const c = this._currentCells[i];
          const distKm = haversineKm(c.lat, c.lon, center.lat, center.lng);
          if (distKm <= c.radius_km * 1.4 && distKm < bestDist) {
            bestDist = distKm;
            overheadCell = c;
          }
        }
        if (overheadCell) {
          this._deckHint.textContent = compactMob
            ? `Below cloud deck (${Math.round(overheadCell.altitude_hpa)} hPa)`
            : `Below cloud deck (${Math.round(overheadCell.altitude_hpa)} hPa) — Zoom out to view cloud cover`;
          this._deckHint.style.display = 'block';
          this._deckHint.hidden = false;
          return;
        }
      }

      if (!this._currentCells.length) {
        this._deckHint.textContent = compactMob
          ? `Clear Sky · ${coverPct}% · ${windTxt}`
          : `Clear Sky • ${coverPct}% Cloud Cover · Updated ${fetchedIst || 'Live'} · Wind ${windTxt}`;
      } else {
        const srcTag = (this._nowcast.sources?.open_meteo?.status === 'live') ? 'Live Grid' : 'Cached Grid';
        this._deckHint.textContent = compactMob
          ? `${coverPct}% Clouds · ${windTxt} · ${timeOnly}`
          : `${srcTag} · Updated ${fetchedIst || 'Live'} · Cloud Cover: ${coverPct}% · Wind: ${windTxt}`;
      }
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

      if (zoom > 12 || altitudeAlpha <= 0.15 || !this._currentCells.length) {
        this._hideTooltip();
      }

      if (!this._currentCells.length || altitudeAlpha <= 0.005) {
        this._lastRenderScreenCells = [];
        return;
      }

      // Render smooth metaball cloud deck onto coarse offscreen canvas then bilinear upscale
      const fCanvas = this._fieldCanvas;
      const fCtx = this._fieldCtx;
      const fw = fCanvas ? fCanvas.width : size.x;
      const fh = fCanvas ? fCanvas.height : size.y;
      const sx = fw / Math.max(1, size.x);
      const sy = fh / Math.max(1, size.y);

      if (fCtx) {
        fCtx.clearRect(0, 0, fw, fh);
        fCtx.globalCompositeOperation = 'source-over';
      }

      const screenHits = [];
      for (let i = 0; i < this._currentCells.length; i++) {
        const cell = this._currentCells[i];
        const pt = this._map.latLngToContainerPoint([cell.lat, cell.lon]);
        const metersPerPixel =
          (156543.03392 * Math.cos((cell.lat * Math.PI) / 180)) / Math.pow(2, zoom);
        const pixelRadius = cell.radius_m / Math.max(0.01, metersPerPixel);

        if (
          pt.x + pixelRadius * 1.5 < 0 ||
          pt.y + pixelRadius * 1.5 < 0 ||
          pt.x - pixelRadius * 1.5 > size.x ||
          pt.y - pixelRadius * 1.5 > size.y
        ) {
          continue;
        }

        const style = this._classifyAppearance(cell);
        const speedMag = Math.max(0.4, Math.hypot(cell.u_ms, cell.v_ms));
        const ux = cell.u_ms / speedMag;
        const uy = -cell.v_ms / speedMag;

        screenHits.push({ cell, x: pt.x, y: pt.y, r: pixelRadius * 0.85, style, ux, uy, speedMag });

        if (fCtx) {
          const driftScale = Math.max(1.2, pixelRadius * 0.025);
          const [tr, tg, tb, ta] = style.topRgba;
          const [er, eg, eb, ea] = style.edgeRgba;

          // Pass 1: Base/edge meteorological halo (subtle cool-slate / slate-blue / anvil rim)
          for (let l = 0; l < cell.lobes.length; l++) {
            const lb = cell.lobes[l];
            const wave = Math.sin(this._driftPhaseSec * (0.32 + speedMag * 0.04) + lb.phase) * driftScale;
            const cx = (pt.x + lb.dx * pixelRadius + ux * wave) * sx;
            const cy = (pt.y + lb.dy * pixelRadius + uy * wave) * sy;
            const rx = Math.max(4, lb.scaleX * pixelRadius * sx);
            const ry = Math.max(3, lb.scaleY * pixelRadius * sy);
            const w = lb.lobeWeight || 1.0;

            fCtx.save();
            fCtx.translate(cx, cy);
            fCtx.rotate(lb.rot);
            fCtx.scale(1, ry / rx);
            const baseGrad = fCtx.createRadialGradient(0, 0, rx * 0.08, 0, 0, rx);
            baseGrad.addColorStop(0, `rgba(${er}, ${eg}, ${eb}, ${(ea * w).toFixed(3)})`);
            baseGrad.addColorStop(0.62, `rgba(${er}, ${eg}, ${eb}, ${(ea * w * 0.48).toFixed(3)})`);
            baseGrad.addColorStop(1, `rgba(${er}, ${eg}, ${eb}, 0)`);
            fCtx.fillStyle = baseGrad;
            fCtx.beginPath();
            fCtx.arc(0, 0, rx, 0, Math.PI * 2);
            fCtx.fill();
            fCtx.restore();
          }

          // Pass 2: Two-tone cloud top / core with lighter highlight for fair/cumulus decks
          fCtx.save();
          if (style.tier === 'fair') {
            fCtx.globalCompositeOperation = 'lighter';
          }
          for (let l = 0; l < cell.lobes.length; l++) {
            const lb = cell.lobes[l];
            const wave = Math.sin(this._driftPhaseSec * (0.32 + speedMag * 0.04) + lb.phase) * driftScale;
            const sunLift = style.tier === 'storm' ? 0 : -Math.max(1.5, pixelRadius * 0.04) * sy;
            const cx = (pt.x + lb.dx * pixelRadius + ux * wave) * sx;
            const cy = (pt.y + lb.dy * pixelRadius + uy * wave) * sy + sunLift;
            const coreScale = style.tier === 'storm' ? 0.72 : 0.84;
            const rx = Math.max(3, lb.scaleX * coreScale * pixelRadius * sx);
            const ry = Math.max(2.5, lb.scaleY * coreScale * pixelRadius * sy);
            const w = lb.lobeWeight || 1.0;

            fCtx.save();
            fCtx.translate(cx, cy);
            fCtx.rotate(lb.rot);
            fCtx.scale(1, ry / rx);
            const topGrad = fCtx.createRadialGradient(0, 0, rx * 0.05, 0, 0, rx);
            topGrad.addColorStop(0, `rgba(${tr}, ${tg}, ${tb}, ${(ta * w).toFixed(3)})`);
            topGrad.addColorStop(0.55, `rgba(${tr}, ${tg}, ${tb}, ${(ta * w * 0.45).toFixed(3)})`);
            topGrad.addColorStop(1, `rgba(${tr}, ${tg}, ${tb}, 0)`);
            fCtx.fillStyle = topGrad;
            fCtx.beginPath();
            fCtx.arc(0, 0, rx, 0, Math.PI * 2);
            fCtx.fill();
            fCtx.restore();
          }
          fCtx.restore();
        }
      }

      ctx.save();
      // Cap composite opacity so overlapping grid cells stay translucent & preserve map labels
      ctx.globalAlpha = Math.min(MAX_COMPOSITE_ALPHA, altitudeAlpha * MAX_COMPOSITE_ALPHA);

      // Bilinear-smoothed satellite cloud deck composite
      if (fCanvas && screenHits.length) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.filter = 'blur(8px)';
        ctx.drawImage(fCanvas, 0, 0, size.x, size.y);
        ctx.filter = 'none';
      }

      // Wind-shear streamline wisps & subtle hover outline
      for (let i = 0; i < screenHits.length; i++) {
        const hit = screenHits[i];
        const { cell, x, y, r, style, ux, uy, speedMag } = hit;
        const wispCount = style.hasRainStreaks ? 4 : 2;
        ctx.strokeStyle = style.tier === 'storm' ? 'rgba(226, 232, 240, 0.35)' : 'rgba(29, 78, 216, 0.20)';
        ctx.lineWidth = Math.max(0.8, Math.min(1.8, r * 0.012));
        ctx.lineCap = 'round';
        const streakLen = Math.max(6, Math.min(34, r * 0.15));

        for (let w = 0; w < wispCount; w++) {
          const offsetScale = ((w - (wispCount - 1) / 2) / wispCount) * r * 0.68;
          const cycle = (this._driftPhaseSec * (0.32 + speedMag * 0.04) + w * 0.41) % 1;
          const travel = (cycle - 0.5) * r * 0.78;
          const wx = x - uy * offsetScale + ux * travel;
          const wy = y + ux * offsetScale + uy * travel;

          ctx.save();
          ctx.globalAlpha = altitudeAlpha * Math.sin(cycle * Math.PI) * 0.72;
          ctx.beginPath();
          ctx.moveTo(wx, wy);
          ctx.lineTo(wx + ux * streakLen, wy + uy * streakLen);
          ctx.stroke();
          ctx.restore();
        }

        if (this._hoveredCellId === cell.cell_id && altitudeAlpha > 0.15) {
          ctx.save();
          ctx.strokeStyle = 'rgba(29, 78, 216, 0.55)';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.arc(x, y, r * 0.75, 0, Math.PI * 2);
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
      if (zoom > 12 || altitudeAlpha <= 0.15 || !this._lastMousePt || !this._lastRenderScreenCells.length) {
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

      const dataSrc = this._nowcast?.data_source || 'Live Open-Meteo Spatial Grid';
      const fetchedIst = this._nowcast?.fetched_at_ist || 'Live';

      this._tooltip.innerHTML = `
        <div class="ff-ct-title">${hit.style.label} • ${Math.round(cell.altitude_hpa)} hPa</div>
        <div class="ff-ct-row"><span>Movement</span><b>${cell.speed_kmh.toFixed(1)} km/h · Moving ${moveCompass} (${Math.round(cell.heading_deg)}°)</b></div>
        <div class="ff-ct-row"><span>Density &amp; Rain</span><b>${cell.density_pct}% Cover · ${cell.rain_mm_hr.toFixed(1)} mm/hr</b></div>
        <div class="ff-ct-eta">${etaLine}</div>
        <div class="ff-ct-src">${escHtml(dataSrc)} · ${escHtml(fetchedIst)}</div>
      `;

      const mapSize = this._map.getSize();
      const left = Math.min(mapSize.x - 265, Math.max(12, cp.x + 16));
      const top = Math.min(mapSize.y - 135, Math.max(64, cp.y - 18));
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
