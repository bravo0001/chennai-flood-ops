(function () {
  'use strict';

  let latestBrief = null;
  let debounceTimer = null;
  let activeController = null;
  let presetsPopulated = false;
  let meteoMode = '48h';
  let activeEqTab = 'hydro';
  let animPhase = 0;
  let syncLive = true;

  const el = (id) => document.getElementById(id);
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const fmt = (v, d = 1) => (v !== undefined && v !== null && !Number.isNaN(Number(v)) ? Number(v).toFixed(d) : '--');

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    try {
      localStorage.setItem('floodforge-research-theme', t);
    } catch (_) {}
    const ic = el('rs-theme-icon');
    if (ic) ic.textContent = t === 'dark' ? '☀️' : '🌙';
    if (latestBrief) renderAllVisuals(latestBrief);
  }

  function initTheme() {
    let saved = 'dark';
    try {
      saved = localStorage.getItem('floodforge-research-theme') || 'dark';
    } catch (_) {}
    applyTheme(saved);
    const btn = el('rs-theme-toggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') || 'light';
        applyTheme(cur === 'dark' ? 'light' : 'dark');
      });
    }
  }

  function setupCanvas(canvas) {
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(rect.width));
    const h = Math.max(175, Math.floor(rect.height));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  function syncSliderLabels() {
    const r = Number(el('rs-rain-slider').value);
    el('rs-rain-val').textContent = `${Number.isInteger(r) ? r : r.toFixed(1)} mm/hr`;
    el('rs-duration-val').textContent = `${el('rs-duration-slider').value} min`;
    el('rs-silt-val').textContent = `${el('rs-silt-slider').value}%`;
  }

  function syncModeUi() {
    const chk = el('rs-sync-live');
    if (chk) chk.checked = syncLive;
    const pill = el('rs-mode-pill');
    if (pill) {
      pill.className = `sci-mode-pill ${syncLive ? 'is-live' : 'is-sim'}`;
      pill.textContent = syncLive ? '● REAL-TIME CHENNAI' : '⚙ SIMULATION MODE';
    }
  }

  function drawPill(ctx, text, cx, cy, bg, border, fg, font) {
    ctx.save();
    ctx.font = font || '700 11px "JetBrains Mono", monospace';
    const tw = ctx.measureText(text).width;
    const pw = tw + 16;
    const ph = 20;
    const x = cx - pw / 2;
    const y = cy - ph / 2;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, pw, ph, 5) : ctx.rect(x, y, pw, ph);
    ctx.fill();
    if (border) {
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 1: Physical Street-to-Pipe Hydraulic Cross-Section
  // -------------------------------------------------------------------------
  function drawCrossSection(brief) {
    const canvas = el('chart-cross-section');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const ws = brief.worked_sample || {};
    const prm = brief.parameters || {};

    const rain = Number(prm.rain_intensity || 0);
    const siltPct = Number(prm.silt_pct || 0);
    const depthCm = Number(ws.resulting_depth_cm || 0);
    const qIn = Number(ws.inflow_q_in_lps || 0);
    const qOut = Number(ws.outflow_q_out_lps || 0);
    const pool = Number(ws.pooling_multiplier || 1);
    const elev = Number(ws.elevation_msl || 4);
    const choked = Boolean(ws.choked_within_220m);
    const isDark = document.documentElement.getAttribute('data-theme') !== 'light';

    const ink = css('--ink') || '#F4F4F5';
    const muted = css('--muted') || '#8E8E9A';
    const surf = css('--surface') || '#0B0B0F';
    const surf2 = css('--surface-2') || '#131318';
    const cobalt = css('--cobalt') || '#3B82F6';
    const cyan = css('--cyan') || '#22D3EE';
    const emerald = css('--emerald') || '#10B981';
    const amber = css('--amber') || '#F59E0B';
    const crimson = css('--crimson') || '#EF4444';

    const roadLeft = w < 480 ? 58 : 72;
    const roadRight = w < 480 ? w - 88 : w - 68;
    const curbW = w < 480 ? 16 : 24;
    const skyTop = 36;
    const roadY = Math.round(h * 0.56);
    const pipeTop = Math.round(h * 0.67);
    const pipeBot = Math.round(h * 0.85);
    const pipeH = pipeBot - pipeTop;
    const maxScaleCm = 30.0;
    const depthPxMax = roadY - 4 - skyTop;
    const cmToY = (cm) => roadY - 4 - (Math.min(maxScaleCm, Math.max(0, cm)) / maxScaleCm) * depthPxMax;

    // 1. Left Depth Scale Ruler (0 cm to 30 cm)
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(roadLeft - curbW - 8, skyTop);
    ctx.lineTo(roadLeft - curbW - 8, roadY - 4);
    ctx.stroke();

    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    [0, 7, 15, 25].forEach((cm) => {
      const y = cmToY(cm);
      ctx.strokeStyle = cm === 25 ? crimson : cm === 7 ? amber : muted;
      ctx.beginPath();
      ctx.moveTo(roadLeft - curbW - 13, y);
      ctx.lineTo(roadLeft - curbW - 8, y);
      ctx.stroke();
      ctx.fillStyle = cm === 25 ? crimson : cm === 7 ? amber : muted;
      ctx.fillText(`${cm}cm`, roadLeft - curbW - 16, y + 3);
    });

    // Reference threshold guide lines + right-side plain labels
    [
      { cm: 7, col: amber, label: '7cm Car Sill' },
      { cm: 25, col: crimson, label: '25cm Blocked' },
    ].forEach((t) => {
      const y = cmToY(t.cm);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = t.col;
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.moveTo(roadLeft, y);
      ctx.lineTo(roadRight, y);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = t.col;
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(t.label, roadRight + 6, y + 3);
    });

    // 2. Rain Streaks & Downward Inflow Vector
    if (rain > 0) {
      const drops = Math.min(40, Math.max(8, Math.round(rain / 3.5)));
      ctx.strokeStyle = cobalt;
      ctx.globalAlpha = 0.32;
      ctx.lineWidth = 1.2;
      for (let i = 0; i < drops; i++) {
        const rx = roadLeft + 10 + ((i * 73 + animPhase * 10) % (roadRight - roadLeft - 20));
        const ry = skyTop + ((i * 37 + animPhase * 24) % (roadY - skyTop - 16));
        ctx.beginPath();
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx - 3, ry + 10);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    drawPill(
      ctx,
      w < 480 ? `Q_in ${fmt(qIn, 1)} L/s (${rain}mm/h)` : `↓ Rain Inflow Q_in = ${fmt(qIn, 2)} L/s  (I = ${rain} mm/hr)`,
      w < 480 ? w * 0.34 : w * 0.38,
      16,
      surf2,
      cobalt,
      cobalt,
      w < 480 ? '700 9.5px "JetBrains Mono", monospace' : '700 10.5px "JetBrains Mono", monospace'
    );
    drawPill(
      ctx,
      w < 480 ? `Elev ${fmt(elev, 1)}m` : `Ground: ${fmt(elev, 2)} m MSL`,
      w < 480 ? w * 0.84 : w * 0.80,
      16,
      surf2,
      muted,
      ink,
      w < 480 ? '600 9.5px "JetBrains Mono", monospace' : '600 10.5px "JetBrains Mono", monospace'
    );

    // 3. Curbs, Asphalt Road & Minimalist Sedan Tire Scale (15cm wheel clearance reference)
    ctx.fillStyle = isDark ? '#181820' : '#E2E8F0';
    ctx.fillRect(roadLeft - curbW, roadY, roadRight - roadLeft + curbW * 2, pipeBot - roadY + 10);

    // Sidewalks
    ctx.fillStyle = isDark ? '#3F3F46' : '#94A3B8';
    ctx.fillRect(roadLeft - curbW, roadY - 14, curbW, 14);
    ctx.fillRect(roadRight, roadY - 14, curbW, 14);
    // Asphalt
    ctx.fillStyle = isDark ? '#27272A' : '#475569';
    ctx.fillRect(roadLeft, roadY - 4, roadRight - roadLeft, 8);

    // Reference sedan wheel silhouette on left edge of road (bottom at roadY-4, tire height ~18cm)
    const wheelCx = roadLeft + 34;
    const wheelR = ((16 / maxScaleCm) * depthPxMax) / 2;
    const wheelCy = roadY - 4 - wheelR;
    ctx.save();
    ctx.strokeStyle = muted;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(wheelCx, wheelCy, wheelR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(wheelCx, wheelCy, wheelR * 0.45, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // 4. Surface Water Band + Clear Callout Pill
    const dCol = depthCm > 7 ? crimson : depthCm >= 1.5 ? amber : emerald;
    if (depthCm > 0.05) {
      const topY = cmToY(depthCm);
      const wh = roadY - 4 - topY;
      ctx.fillStyle = dCol;
      ctx.globalAlpha = 0.34;
      ctx.fillRect(roadLeft, topY, roadRight - roadLeft, wh);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = dCol;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(roadLeft, topY);
      ctx.lineTo(roadRight, topY);
      ctx.stroke();

      // Dimension arrow + non-overlapping pill positioned in sky above water
      const badgeY = Math.min(topY - 18, cmToY(14));
      ctx.strokeStyle = dCol;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(w * 0.56, topY);
      ctx.lineTo(w * 0.56, badgeY + 10);
      ctx.stroke();

      drawPill(
        ctx,
        `Surface Water: ${fmt(depthCm, 2)} cm  (×${fmt(pool, 2)} Pool)`,
        w * 0.56,
        badgeY,
        surf,
        dCol,
        dCol,
        '700 11px "JetBrains Mono", monospace'
      );
    } else {
      drawPill(
        ctx,
        `Dry Pavement: 0.00 cm  (Passable)`,
        w * 0.56,
        cmToY(12),
        surf,
        emerald,
        emerald,
        '700 11px "JetBrains Mono", monospace'
      );
    }

    // 5. Inlet Shaft + Subterranean Pipe Cutaway
    const inletX = Math.round(w * 0.34);
    ctx.fillStyle = isDark ? '#09090D' : '#1E293B';
    ctx.fillRect(inletX - 16, roadY - 4, 32, pipeTop - (roadY - 4) + 6);

    // Pipe housing
    ctx.fillStyle = isDark ? '#0E0E14' : '#1E293B';
    ctx.fillRect(roadLeft + 6, pipeTop, roadRight - roadLeft - 12, pipeH);
    ctx.strokeStyle = '#52525B';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(roadLeft + 6, pipeTop, roadRight - roadLeft - 12, pipeH);

    // Silt sediment layer (bottom) + water band (top)
    const effSilt = choked ? Math.max(siltPct, 92) : siltPct;
    const siltH = (effSilt / 100) * (pipeH - 4);
    ctx.fillStyle = choked ? '#7F1D1D' : '#78350F';
    ctx.fillRect(roadLeft + 8, pipeBot - 2 - siltH, roadRight - roadLeft - 16, siltH);

    const openH = pipeH - 4 - siltH;
    if (openH > 3 && rain > 0) {
      ctx.fillStyle = cyan;
      ctx.globalAlpha = 0.42;
      ctx.fillRect(roadLeft + 8, pipeTop + 2, roadRight - roadLeft - 16, Math.min(openH, 14));
      ctx.globalAlpha = 1;
    }

    // Flow arrow through grate
    const surcharging = choked || (rain > 0 && qIn > qOut * 1.15);
    ctx.strokeStyle = surcharging ? crimson : emerald;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    if (surcharging) {
      ctx.moveTo(inletX, pipeTop + 4);
      ctx.lineTo(inletX, roadY - 12);
      ctx.moveTo(inletX - 5, roadY - 7);
      ctx.lineTo(inletX, roadY - 12);
      ctx.lineTo(inletX + 5, roadY - 7);
    } else {
      ctx.moveTo(inletX, roadY - 10);
      ctx.lineTo(inletX, pipeTop + 6);
      ctx.moveTo(inletX - 5, pipeTop + 1);
      ctx.lineTo(inletX, pipeTop + 6);
      ctx.lineTo(inletX + 5, pipeTop + 1);
    }
    ctx.stroke();

    // High-contrast pipe pill centered in right portion of pipe (never clashes with brown silt!)
    const excess = Math.max(0, qIn - qOut);
    const pipeMsg = choked
      ? `CHOKED (f≤0.08, +4.5cm) • Outflow Q_out = ${fmt(qOut, 1)} L/s`
      : surcharging
      ? `SURCHARGE (+${fmt(excess, 1)} L/s Excess) • Silt ${effSilt}% • Q_out ${fmt(qOut, 1)} L/s`
      : `DRAINING CLEAR • Silt ${effSilt}% • Q_out = ${fmt(qOut, 1)} L/s →`;
    drawPill(
      ctx,
      pipeMsg,
      (roadLeft + roadRight) / 2 + 24,
      pipeTop + pipeH / 2,
      isDark ? '#050507' : '#0F172A',
      surcharging ? crimson : emerald,
      '#F4F4F5',
      '700 10.5px "JetBrains Mono", monospace'
    );

    // 6. Bottom Equation Summary Strip
    ctx.fillStyle = muted;
    ctx.font = '10.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(
      `Mass Balance: Inflow ${fmt(qIn, 2)} − Drain ${fmt(qOut, 2)} = +${fmt(excess, 2)} L/s × ${fmt(pool, 2)}× Pool → ${fmt(depthCm, 2)} cm`,
      w / 2,
      h - 8
    );
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 2: Spatial Flood Radar Scope + Quadrant Breakdown
  // -------------------------------------------------------------------------
  function drawSpatialFootprint(brief) {
    const canvas = el('chart-spatial-map');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const sp = brief.spatial_plot || {};
    const radiusM = Number(sp.radius_m || 2000);
    const roads = Array.isArray(sp.roads) ? sp.roads : [];
    const hosps = Array.isArray(sp.hospitals) ? sp.hospitals : [];
    const blocked = Array.isArray(sp.blocked) ? sp.blocked : [];
    const quadrants = Array.isArray(sp.quadrants) ? sp.quadrants : [];

    const gridCol = css('--grid') || '#1B1B22';
    const surf2 = css('--surface-2') || '#131318';
    const ink = css('--ink') || '#F4F4F5';
    const muted = css('--muted') || '#8E8E9A';
    const cobalt = css('--cobalt') || '#3B82F6';
    const emerald = css('--emerald') || '#10B981';
    const amber = css('--amber') || '#F59E0B';
    const crimson = css('--crimson') || '#EF4444';

    // Left 54% = Crisp Circular Radar Scope; Right 44% = 4-Sector Quadrant Readout
    const hasQuads = quadrants.length === 4 && w >= 460;
    const scopeW = hasQuads ? Math.round(w * 0.55) : w;
    const pad = 24;
    const size = Math.min(scopeW - 36, h - pad * 2);
    const cx = Math.round(scopeW / 2);
    const cy = Math.round(h / 2);
    const radPx = size / 2;
    const scale = radPx / radiusM;

    // Subtle circular backdrop
    ctx.fillStyle = surf2;
    ctx.beginPath();
    ctx.arc(cx, cy, radPx, 0, Math.PI * 2);
    ctx.fill();

    // Clip to radar circle for soft flood heat glow
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radPx, 0, Math.PI * 2);
    ctx.clip();

    // Soft heat halos beneath flooded pockets (>7 cm) so spatial clusters stand out cleanly
    for (let i = 0; i < roads.length; i += 2) {
      const [dx, dy, , d] = roads[i];
      if (d <= 7.0) continue;
      const px = cx + dx * scale;
      const py = cy - dy * scale;
      const gRad = d > 15 ? 20 : 14;
      const grad = ctx.createRadialGradient(px, py, 1, px, py, gRad);
      grad.addColorStop(0, d > 20 ? 'rgba(239, 68, 68, 0.24)' : 'rgba(245, 158, 11, 0.16)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, gRad, 0, Math.PI * 2);
      ctx.fill();
    }

    // Crisp road nodes (dry subtle, flooded bright)
    for (let i = 0; i < roads.length; i++) {
      const [dx, dy, , d] = roads[i];
      const px = cx + dx * scale;
      const py = cy - dy * scale;
      if (d > 25) {
        ctx.fillStyle = '#FCA5A5';
        ctx.globalAlpha = 0.95;
        ctx.fillRect(px - 1.8, py - 1.8, 3.6, 3.6);
      } else if (d > 7) {
        ctx.fillStyle = crimson;
        ctx.globalAlpha = 0.88;
        ctx.fillRect(px - 1.4, py - 1.4, 2.8, 2.8);
      } else if (d >= 1.5) {
        ctx.fillStyle = amber;
        ctx.globalAlpha = 0.50;
        ctx.fillRect(px - 1, py - 1, 2.0, 2.0);
      } else {
        ctx.fillStyle = emerald;
        ctx.globalAlpha = 0.28;
        ctx.fillRect(px - 0.9, py - 0.9, 1.8, 1.8);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    // Radar rings & quadrant axes on top for crisp geographic reading
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    [0.5, 1.0].forEach((f) => {
      ctx.beginPath();
      ctx.arc(cx, cy, radPx * f, 0, Math.PI * 2);
      ctx.stroke();
    });
    ctx.beginPath();
    ctx.moveTo(cx - radPx, cy);
    ctx.lineTo(cx + radPx, cy);
    ctx.moveTo(cx, cy - radPx);
    ctx.lineTo(cx, cy + radPx);
    ctx.stroke();

    const rKm = (radiusM / 1000).toFixed(1);
    const halfKm = (radiusM / 2000).toFixed(1);
    ctx.font = '600 9.5px "JetBrains Mono", monospace';
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.fillText(`N (${rKm}km)`, cx, cy - radPx - 6);
    ctx.fillText('S', cx, cy + radPx + 12);
    ctx.fillText(`${halfKm}km`, cx, cy - radPx * 0.5 + 10);
    ctx.textAlign = 'left';
    ctx.fillText('E', cx + radPx + 5, cy + 3);
    ctx.textAlign = 'right';
    ctx.fillText('W', cx - radPx - 5, cy + 3);

    // Blocked manholes (Crisp amber triangles)
    blocked.slice(0, 20).forEach(([bx, by]) => {
      const px = cx + bx * scale;
      const py = cy - by * scale;
      ctx.fillStyle = amber;
      ctx.beginPath();
      ctx.moveTo(px, py - 5);
      ctx.lineTo(px + 4.5, py + 3.5);
      ctx.lineTo(px - 4.5, py + 3.5);
      ctx.closePath();
      ctx.fill();
    });

    // De-cluttered Hospitals: up to 8 closest (priority on at-risk/blocked)
    hosps.slice(0, 8).forEach(([hx, hy, , status]) => {
      const px = cx + hx * scale;
      const py = cy - hy * scale;
      ctx.fillStyle = status === 'Clear' ? cobalt : crimson;
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(px - 2.4, py);
      ctx.lineTo(px + 2.4, py);
      ctx.moveTo(px, py - 2.4);
      ctx.lineTo(px, py + 2.4);
      ctx.stroke();
    });

    // Center marker
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.stroke();

    // Right Side: 4-Sector Quadrant Risk Breakdown
    if (hasQuads) {
      const qx = scopeW + 14;
      const qw = w - qx - 10;
      ctx.font = '700 11px "JetBrains Mono", monospace';
      ctx.fillStyle = ink;
      ctx.textAlign = 'left';
      ctx.fillText('SECTOR FLOOD SEVERITY', qx, 22);

      const worst = [...quadrants].sort((a, b) => b.flooded_pct - a.flooded_pct)[0];
      quadrants.forEach((q, idx) => {
        const by = 40 + idx * 56;
        const barCol = q.flooded_pct >= 20 ? crimson : q.flooded_pct >= 5 ? amber : emerald;

        ctx.fillStyle = surf2;
        ctx.fillRect(qx, by, qw, 46);
        ctx.strokeStyle = q === worst && q.flooded_pct > 0 ? barCol : gridCol;
        ctx.lineWidth = 1;
        ctx.strokeRect(qx, by, qw, 46);

        ctx.font = '700 11.5px "JetBrains Mono", monospace';
        ctx.fillStyle = ink;
        ctx.textAlign = 'left';
        ctx.fillText(`${q.sector} Sector`, qx + 10, by + 16);

        ctx.textAlign = 'right';
        ctx.fillStyle = barCol;
        ctx.fillText(`${q.flooded_pct}% Flooded`, qx + qw - 10, by + 16);

        // Progress bar
        ctx.fillStyle = gridCol;
        ctx.fillRect(qx + 10, by + 23, qw - 20, 5);
        ctx.fillStyle = barCol;
        ctx.fillRect(qx + 10, by + 23, Math.max(4, (Math.min(100, q.flooded_pct) / 100) * (qw - 20)), 5);

        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.fillStyle = muted;
        ctx.textAlign = 'left';
        ctx.fillText(`${q.roads} roads • Elev ${q.mean_elev_m}m • Mean ${q.mean_depth_cm}cm`, qx + 10, by + 40);
      });

      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.fillStyle = muted;
      ctx.textAlign = 'left';
      ctx.fillText(`Showing top 8/${hosps.length} hospitals • ▲ = Blocked Drain`, qx, h - 10);
    }
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 3: Continuous 48h Meteogram / 7d Daily Chart
  // -------------------------------------------------------------------------
  function drawMeteogram(brief) {
    const canvas = el('chart-meteogram');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const hist = brief.history_and_outlook || {};
    const ink = css('--ink') || '#0F172A';
    const muted = css('--muted') || '#64748B';
    const gridCol = css('--grid') || '#E2E8F0';
    const cobalt = css('--cobalt') || '#1D4ED8';
    const cyan = css('--cyan') || '#0891B2';
    const amber = css('--amber') || '#B45309';

    if (meteoMode === '7d') {
      const combined = [
        ...(hist.daily_past || []).map((d) => ({ ...d, f: false })),
        ...(hist.daily_future || []).slice(0, 2).map((d) => ({ ...d, f: true })),
      ];
      if (!combined.length) return;
      const pad = { top: 24, right: 18, bottom: 28, left: 42 };
      const pw = w - pad.left - pad.right;
      const ph = h - pad.top - pad.bottom;
      const maxR = Math.max(8, ...combined.map((d) => Number(d.precip_mm || 0))) * 1.2;

      ctx.strokeStyle = gridCol;
      ctx.font = '10px "JetBrains Mono", monospace';
      for (let i = 0; i <= 4; i++) {
        const y = pad.top + (ph * i) / 4;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + pw, y);
        ctx.stroke();
        ctx.fillStyle = muted;
        ctx.textAlign = 'right';
        ctx.fillText(`${(maxR * (1 - i / 4)).toFixed(0)}mm`, pad.left - 6, y + 3);
      }

      const sw = pw / combined.length;
      const bw = Math.min(34, sw * 0.56);
      combined.forEach((d, idx) => {
        const v = Number(d.precip_mm || 0);
        const bh = (v / maxR) * ph;
        const cx = pad.left + idx * sw + sw / 2;
        ctx.fillStyle = d.f ? amber : cobalt;
        ctx.globalAlpha = 0.85;
        ctx.fillRect(cx - bw / 2, pad.top + ph - bh, bw, bh);
        ctx.globalAlpha = 1;
        ctx.fillStyle = ink;
        ctx.textAlign = 'center';
        ctx.fillText(v > 0 ? v.toFixed(1) : '0', cx, Math.max(pad.top + 8, pad.top + ph - bh - 5));
        ctx.fillStyle = muted;
        ctx.fillText(String(d.date || '').slice(5) + (d.f ? '*' : ''), cx, pad.top + ph + 14);
      });
      return;
    }

    // Continuous 48h Hourly Meteogram
    const hw = Array.isArray(hist.hourly_window) ? hist.hourly_window : [];
    if (!hw.length) {
      ctx.fillStyle = muted;
      ctx.font = '12px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Hourly archive offline — switch to 7d Daily view', w / 2, h / 2);
      return;
    }

    const pad = { top: 24, right: 42, bottom: 28, left: 42 };
    const pw = w - pad.left - pad.right;
    const ph = h - pad.top - pad.bottom;

    const firstFut = hw.findIndex((x) => x.is_future);
    const n = hw.length;
    const stepX = n > 1 ? pw / (n - 1) : pw;

    // Shaded future forecast region
    if (firstFut >= 0) {
      const fx = pad.left + firstFut * stepX;
      ctx.fillStyle = css('--cobalt-soft') || 'rgba(29,78,216,0.08)';
      ctx.fillRect(fx, pad.top, pad.left + pw - fx, ph);
      ctx.strokeStyle = cobalt;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(fx, pad.top);
      ctx.lineTo(fx, pad.top + ph);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = cobalt;
      ctx.font = '700 10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText('NOW → FORECAST', Math.min(w - 110, fx + 5), pad.top + 11);
    }

    // Grid + Left axis (Temp 18..38°C) + Right axis (RH 0..100%)
    ctx.strokeStyle = gridCol;
    ctx.font = '10px "JetBrains Mono", monospace';
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (ph * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + pw, y);
      ctx.stroke();
      ctx.fillStyle = amber;
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(40 - i * 6)}°C`, pad.left - 6, y + 3);
      ctx.fillStyle = cyan;
      ctx.textAlign = 'left';
      ctx.fillText(`${100 - i * 25}%`, pad.left + pw + 5, y + 3);
    }

    // Precip bars
    const maxP = Math.max(4, ...hw.map((x) => Number(x.precip_mm || 0)));
    hw.forEach((pt, i) => {
      const pVal = Number(pt.precip_mm || 0);
      if (pVal <= 0) return;
      const bh = (pVal / maxP) * (ph * 0.65);
      const x = pad.left + i * stepX;
      ctx.fillStyle = cobalt;
      ctx.globalAlpha = 0.65;
      ctx.fillRect(x - 2.5, pad.top + ph - bh, 5, bh);
      ctx.globalAlpha = 1;
    });

    // Humidity curve (0..100%)
    ctx.strokeStyle = cyan;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    hw.forEach((pt, i) => {
      const x = pad.left + i * stepX;
      const y = pad.top + ph - (Math.min(100, Math.max(0, Number(pt.humidity_pct || 70))) / 100) * ph;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Temperature curve (16..40°C)
    ctx.strokeStyle = amber;
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    hw.forEach((pt, i) => {
      const x = pad.left + i * stepX;
      const tNorm = Math.min(1, Math.max(0, (Number(pt.temp_c || 28) - 16) / 24));
      const y = pad.top + ph - tNorm * ph;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // X-axis sparse timestamps
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 6))) {
      const x = pad.left + i * stepX;
      ctx.fillText(String(hw[i].time || '').slice(5, 16).replace('T', ' '), x, pad.top + ph + 14);
    }

    // Legend
    ctx.textAlign = 'left';
    ctx.fillStyle = amber;
    ctx.fillText('— Temp (°C)', pad.left + 4, 13);
    ctx.fillStyle = cyan;
    ctx.fillText('— Humidity (% RH)', pad.left + 86, 13);
    ctx.fillStyle = cobalt;
    ctx.fillText('▮ Rain (mm)', pad.left + 206, 13);
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 4: Synoptic Wind Hodograph Polar Plot + Cloud Vertical Profile
  // -------------------------------------------------------------------------
  function drawWindHodograph(brief) {
    const canvas = el('chart-wind-hodograph');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const nc = brief.nowcast_meta || {};
    const winds = nc.steering_winds || {};
    const layers = nc.cloud_layers || {};
    const fused = nc.fused_vector || {};

    const gridCol = css('--grid') || '#E2E8F0';
    const muted = css('--muted') || '#64748B';
    const ink = css('--ink') || '#0F172A';
    const cobalt = css('--cobalt') || '#1D4ED8';
    const emerald = css('--emerald') || '#047857';
    const amber = css('--amber') || '#B45309';
    const crimson = css('--crimson') || '#B91C1C';

    const polarW = Math.round(w * 0.66);
    const cx = Math.round(polarW * 0.5);
    const cy = Math.round(h * 0.52);
    const maxR = Math.min(polarW * 0.40, h * 0.38);

    const w80 = winds['80m'] || {};
    const w850 = winds['850hPa'] || {};
    const w500 = winds['500hPa'] || {};
    const maxSpd = Math.max(12, Number(w80.speed_ms || 0), Number(w850.speed_ms || 0), Number(w500.speed_ms || 0), Number(fused.speed_ms || 0)) * 1.15;

    // Polar rings
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    [0.33, 0.66, 1.0].forEach((f) => {
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * f, 0, Math.PI * 2);
      ctx.stroke();
    });
    ctx.beginPath();
    ctx.moveTo(cx - maxR, cy);
    ctx.lineTo(cx + maxR, cy);
    ctx.moveTo(cx, cy - maxR);
    ctx.lineTo(cx, cy + maxR);
    ctx.stroke();

    ctx.font = '700 10.5px "JetBrains Mono", monospace';
    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    ctx.fillText('N', cx, cy - maxR - 6);
    ctx.fillText('S', cx, cy + maxR + 13);
    ctx.fillText('E', cx + maxR + 9, cy + 4);
    ctx.fillText('W', cx - maxR - 10, cy + 4);

    function drawVec(vec, color, label) {
      const u = Number(vec.u_ms || 0);
      const v = Number(vec.v_ms || 0);
      const spd = Math.hypot(u, v);
      if (spd <= 0.05) return;
      const rScale = (spd / maxSpd) * maxR;
      const ex = cx + (u / spd) * rScale;
      const ey = cy - (v / spd) * rScale;

      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = label === 'Fused' ? 2.6 : 1.8;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      const ang = Math.atan2(ey - cy, ex - cx);
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex - 7 * Math.cos(ang - 0.45), ey - 7 * Math.sin(ang - 0.45));
      ctx.lineTo(ex - 7 * Math.cos(ang + 0.45), ey - 7 * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();

      ctx.font = '600 9.5px "JetBrains Mono", monospace';
      ctx.fillText(label, ex + (u >= 0 ? 14 : -14), ey + (v >= 0 ? -6 : 10));
    }

    drawVec(w80, emerald, '80m');
    drawVec(w850, amber, '850hPa');
    drawVec(w500, crimson, '500hPa');
    drawVec(fused, cobalt, 'Fused');

    // Right side: Vertical Cloud Deck Columns (High / Mid / Low)
    const barX = polarW + 10;
    const barW = w - barX - 14;
    const decks = [
      { lbl: 'High (300hPa)', pct: Number(layers.high || 0), col: '#94A3B8' },
      { lbl: 'Mid (700hPa)', pct: Number(layers.mid || 0), col: amber },
      { lbl: 'Low (850hPa)', pct: Number(layers.low || 0), col: cobalt },
    ];
    ctx.font = '600 10.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = ink;
    ctx.fillText(`Cloud Total: ${fmt(layers.total ?? nc.cloud_cover_pct, 0)}%`, barX, 24);

    decks.forEach((dk, i) => {
      const y = 46 + i * 56;
      ctx.fillStyle = muted;
      ctx.fillText(`${dk.lbl}: ${Math.round(dk.pct)}%`, barX, y);
      ctx.fillStyle = gridCol;
      ctx.fillRect(barX, y + 6, barW, 12);
      ctx.fillStyle = dk.col;
      ctx.fillRect(barX, y + 6, (Math.min(100, Math.max(0, dk.pct)) / 100) * barW, 12);
    });
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 5: Interactive 2D Flood Regime Phase Diagram (Rain x Silt)
  // -------------------------------------------------------------------------
  function drawPhaseDiagram(brief) {
    const canvas = el('chart-phase-diagram');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const pg = brief.phase_grid || {};
    const rainAxis = pg.rain_axis || [];
    const siltAxis = pg.silt_axis || [];
    const mat = pg.mean_depth_matrix || [];
    if (!rainAxis.length || !siltAxis.length || !mat.length) return;

    const pad = { top: 18, right: 16, bottom: 32, left: 46 };
    const pw = w - pad.left - pad.right;
    const ph = h - pad.top - pad.bottom;

    const nS = siltAxis.length;
    const nR = rainAxis.length;
    const cellW = pw / nR;
    const cellH = ph / nS;

    const ink = css('--ink') || '#0F172A';
    const muted = css('--muted') || '#64748B';

    for (let si = 0; si < nS; si++) {
      for (let ri = 0; ri < nR; ri++) {
        const d = Number(mat[si][ri] || 0);
        // Continuous scientific regime color mapping
        let fill = '#10B981';
        if (d > 25) fill = '#7F1D1D';
        else if (d > 12) fill = '#DC2626';
        else if (d > 7) fill = '#EF4444';
        else if (d >= 2.5) fill = '#F59E0B';
        else if (d >= 0.8) fill = '#34D399';

        const x = pad.left + ri * cellW;
        const y = pad.top + ph - (si + 1) * cellH;
        ctx.fillStyle = fill;
        ctx.globalAlpha = 0.84;
        ctx.fillRect(x, y, cellW + 0.6, cellH + 0.6);
        ctx.globalAlpha = 1;

        ctx.fillStyle = d > 12 || d < 0.8 ? '#FFFFFF' : '#0F172A';
        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(d.toFixed(1), x + cellW / 2, y + cellH / 2 + 3);
      }
    }

    // Active operating point crosshair
    const prm = brief.parameters || {};
    const curRain = Number(prm.rain_intensity || 0);
    const curSilt = Number(prm.silt_pct || 0);
    const px = pad.left + (Math.min(150, Math.max(0, curRain)) / 150) * pw;
    const py = pad.top + ph - (Math.min(90, Math.max(0, curSilt)) / 90) * ph;

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px - 9, py);
    ctx.lineTo(px + 9, py);
    ctx.moveTo(px, py - 9);
    ctx.lineTo(px, py + 9);
    ctx.stroke();
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(px, py, 6, 0, Math.PI * 2);
    ctx.stroke();

    // Axes labels
    ctx.fillStyle = muted;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    rainAxis.forEach((r, ri) => {
      ctx.fillText(`${r}`, pad.left + ri * cellW + cellW / 2, pad.top + ph + 13);
    });
    ctx.fillText('Rainfall Intensity (mm/hr)', pad.left + pw / 2, pad.top + ph + 26);

    ctx.textAlign = 'right';
    siltAxis.forEach((s, si) => {
      const y = pad.top + ph - (si + 0.5) * cellH + 3;
      ctx.fillText(`${s}%`, pad.left - 6, y);
    });

    canvas._phasePad = { pad, pw, ph };
  }

  // -------------------------------------------------------------------------
  // INSTRUMENT 6: 0-180m Evolution Chart (Scenario vs Live Sky)
  // -------------------------------------------------------------------------
  function drawNowcastCurve(brief) {
    const canvas = el('chart-nowcast-curve');
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const pts = Array.isArray(brief.nowcast_curve) ? brief.nowcast_curve : [];
    if (!pts.length) return;

    const pad = { top: 20, right: 16, bottom: 26, left: 44 };
    const pw = w - pad.left - pad.right;
    const ph = h - pad.top - pad.bottom;

    const maxD = Math.max(8, ...pts.map((p) => Math.max(Number(p.scenario_max_cm || 0), Number(p.max_depth_cm || 0)))) * 1.15;
    const gridCol = css('--grid') || '#E2E8F0';
    const muted = css('--muted') || '#64748B';
    const crimson = css('--crimson') || '#B91C1C';
    const amber = css('--amber') || '#B45309';
    const cobalt = css('--cobalt') || '#1D4ED8';

    ctx.strokeStyle = gridCol;
    ctx.font = '10px "JetBrains Mono", monospace';
    for (let i = 0; i <= 3; i++) {
      const y = pad.top + (ph * i) / 3;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + pw, y);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.textAlign = 'right';
      ctx.fillText(`${(maxD * (1 - i / 3)).toFixed(0)}cm`, pad.left - 6, y + 3);
    }

    const n = pts.length;
    const sx = n > 1 ? pw / (n - 1) : pw;

    function line(key, color, dash) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = pad.left + i * sx;
        const y = pad.top + ph - (Number(p[key] || 0) / maxD) * ph;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }

    line('scenario_max_cm', crimson, null);
    line('scenario_mean_cm', amber, null);
    line('max_depth_cm', cobalt, [4, 3]);

    ctx.fillStyle = muted;
    ctx.textAlign = 'center';
    pts.forEach((p, i) => {
      ctx.fillText(p.horizon_min === 0 ? '0m' : `+${p.horizon_min}m`, pad.left + i * sx, pad.top + ph + 14);
    });

    ctx.textAlign = 'left';
    ctx.fillStyle = crimson;
    ctx.fillText('— Scenario Peak', pad.left + 2, 12);
    ctx.fillStyle = amber;
    ctx.fillText('— Scenario Mean', pad.left + 106, 12);
    ctx.fillStyle = cobalt;
    ctx.fillText('-- Live Forecast Peak', pad.left + 210, 12);
  }

  function renderEquationTab(brief) {
    const box = el('eq-inspector-body');
    if (!box) return;
    const ws = brief.worked_sample || {};
    const nc = brief.nowcast_meta || {};
    const td = brief.terrain_drainage || {};
    const prm = brief.parameters || {};
    const fv = nc.fused_vector || {};

    const views = {
      hydro: {
        formula: `Q_in  = (I / 3600) × 1200 × C_r\nQ_out = Q_base × M_grav(elev) × f_drain\nΔV    = max(0, Q_in - Q_out) × t_sec\ndepth = (ΔV / 1200) × 0.1 × M_pool + S_choke`,
        live: [
          ['Corridor', ws.street || '--'],
          ['Rain (I) / Runoff (C_r)', `${prm.rain_intensity} mm/hr / ${fmt(ws.runoff_coeff, 2)}`],
          ['Inflow Q_in / Outflow Q_out', `${fmt(ws.inflow_q_in_lps, 2)} / ${fmt(ws.outflow_q_out_lps, 2)} L/s`],
          ['Pool Mult / Depth', `${fmt(ws.pooling_multiplier, 2)}× → ${fmt(ws.resulting_depth_cm, 2)} cm`],
        ],
      },
      advect: {
        formula: `u = -V · sin(θ),   v = -V · cos(θ)\nV_steer = 0.85·V_850hPa + 0.15·V_500hPa\nw_mosdac(t) = 0.70 (t≤30m) → 0.00 (120m)\npos(t+Δt) = spherical_advect(φ, λ, ū, v̄, Δt)`,
        live: [
          ['Data Source', nc.data_source || 'Open-Meteo'],
          ['Fused Vector', `${fmt(fv.speed_kmh, 1)} km/h @ ${fmt(fv.bearing_deg, 0)}° (${fv.compass || '--'})`],
          ['Vector (u, v)', `(${fmt(fv.u_ms, 2)}, ${fmt(fv.v_ms, 2)}) m/s`],
          ['Cloud Cover Total', `${fmt(nc.cloud_cover_pct, 0)}%`],
        ],
      },
      astar: {
        formula: `cost(e) = length_m × penalty(depth_cm)\nd ≤ 2.5 cm  → 1.0×\n2.5–7.0 cm → 1.0 + 0.1·(d - 2.5)×\n7.0–25 cm  → 1.8 + 1.8·(d - 7.0)×\nd > 25 cm  → 120 + 40·(d - 25)×`,
        live: [
          ['Corridors Modeled', `${(td.corridors_count || 0).toLocaleString()} segments`],
          ['Passable (≤2.5 cm)', `${(brief.impact && brief.impact.clear_roads) || 0}`],
          ['Penalized (>7 cm)', `${(brief.impact && brief.impact.flooded_roads) || 0}`],
          ['Impassable (>25 cm)', `${(brief.impact && brief.impact.impassable_roads) || 0}`],
        ],
      },
      spatial: {
        formula: `Δx = (λ - λ₀) · 111320 · cos(φ₀)\nΔy = (φ - φ₀) · 110540\nquery_ball_point(q, r = ${(brief.area && brief.area.radius_m) || 2000} m)\non_site_proof: Haversine(user, mh) ≤ 50 m`,
        live: [
          ['Zone Radius', `${brief.area ? (brief.area.radius_m / 1000).toFixed(1) : '2.0'} km`],
          ['Drains Indexed', `${(td.manholes_in_zone || 0).toLocaleString()} inlets`],
          ['Blocked Inlets', `${td.blocked_manholes || 0}`],
          ['Hospitals Clear', `${brief.impact ? brief.impact.hospitals_clear : 0} / ${brief.impact ? brief.impact.hospitals_total : 0}`],
        ],
      },
    };

    const active = views[activeEqTab] || views.hydro;
    box.innerHTML = `
      <pre style="margin:0;white-space:pre-wrap;">${active.formula}</pre>
      <div class="sci-eq-live">
        ${active.live.map(([k, v]) => `<div><span style="color:var(--muted)">${k}</span><strong>${v}</strong></div>`).join('')}
      </div>
    `;
  }

  function renderAllVisuals(brief) {
    drawCrossSection(brief);
    drawSpatialFootprint(brief);
    drawMeteogram(brief);
    drawWindHodograph(brief);
    drawPhaseDiagram(brief);
    drawNowcastCurve(brief);
  }

  function renderBrief(brief) {
    latestBrief = brief;
    const td = brief.terrain_drainage || {};
    const imp = brief.impact || {};
    const hist = brief.history_and_outlook || {};
    const nc = brief.nowcast_meta || {};
    const ws = brief.worked_sample || {};
    const fv = nc.fused_vector || {};

    if (!presetsPopulated && Array.isArray(brief.presets)) {
      const sel = el('rs-locality-select');
      sel.innerHTML = '';
      brief.presets.forEach((p) => {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name;
        opt.dataset.lat = String(p.lat);
        opt.dataset.lon = String(p.lon);
        sel.appendChild(opt);
      });
      presetsPopulated = true;
    }

    const badge = el('rs-status-badge');
    const floodedPct = Number(imp.flooded_pct || 0);
    badge.className = 'sci-pill';
    if (floodedPct >= 25 || imp.max_depth_cm >= 15) {
      badge.classList.add('danger');
      badge.textContent = `SEVERE • ${floodedPct}% Flooded`;
    } else if (floodedPct > 5 || imp.max_depth_cm >= 7) {
      badge.classList.add('warn');
      badge.textContent = `CAUTION • ${floodedPct}% Flooded`;
    } else {
      badge.textContent = `PASSABLE • ${floodedPct}% Flooded`;
    }

    el('rs-source-meta').textContent = `${nc.data_source || 'Live'} • Live Rain ${fmt(nc.live_rain_mm_hr, 1)} mm/hr • RMC ${nc.imd_warning || 'GREEN'} • ${hist.fetched_at_ist || '--'}`;

    if (syncLive && nc.live_rain_mm_hr !== undefined && nc.live_rain_mm_hr !== null) {
      const liveR = Math.min(150, Math.max(0, Number(nc.live_rain_mm_hr) || 0));
      el('rs-rain-slider').value = String(liveR);
      syncSliderLabels();
    }
    syncModeUi();

    // Trafficability bar
    const total = Math.max(1, td.corridors_count || 1);
    el('rs-traffic-bar').innerHTML = `
      <div class="sci-tb-seg" style="width:${(imp.clear_roads / total) * 100}%;background:#10B981" title="Clear: ${imp.clear_roads}"></div>
      <div class="sci-tb-seg" style="width:${(imp.caution_roads / total) * 100}%;background:#F59E0B" title="Caution: ${imp.caution_roads}"></div>
      <div class="sci-tb-seg" style="width:${((imp.flooded_roads - imp.impassable_roads) / total) * 100}%;background:#EF4444" title="Flooded: ${imp.flooded_roads}"></div>
      <div class="sci-tb-seg" style="width:${(imp.impassable_roads / total) * 100}%;background:#7F1D1D" title="Impassable: ${imp.impassable_roads}"></div>
    `;

    // 5 KPI readouts
    el('kpi-elev').textContent = `${td.elev_mean_msl ?? '--'} m MSL`;
    el('kpi-elev-range').textContent = `Min ${td.elev_min_msl ?? '--'}m • Max ${td.elev_max_msl ?? '--'}m`;

    const lowPct = (td.elevation_bands && td.elevation_bands[0] && td.elevation_bands[0].pct_roads) || 0;
    el('kpi-corridors').textContent = `${(td.corridors_count || 0).toLocaleString()} roads`;
    el('kpi-lowland').textContent = `<3.5m sumps: ${lowPct}%`;

    el('kpi-manholes').textContent = `${(td.manholes_in_zone || 0).toLocaleString()}`;
    el('kpi-blocked').textContent = `Blocked: ${td.blocked_manholes || 0}`;

    el('kpi-past-rain').textContent = `${hist.past_7d_total_mm ?? 0} mm / ${hist.next_24h_total_mm ?? 0} mm`;
    const pk = hist.past_7d_peak_day || {};
    el('kpi-past-peak').textContent = pk.date ? `Peak ${pk.precip_mm}mm (${pk.date.slice(5)})` : 'Quiet';

    el('kpi-flooded').textContent = `${imp.max_depth_cm ?? 0} cm peak`;
    el('kpi-hospitals').textContent = `Hospitals: ${imp.hospitals_clear ?? 0}/${imp.hospitals_total ?? 0} Clear`;

    // Panel subheaders & badges
    el('cross-section-sub').textContent = `${ws.street || 'Critical Segment'} • Elev ${fmt(ws.elevation_msl, 2)} m MSL`;
    el('cross-section-badge').textContent = `d = ${fmt(ws.resulting_depth_cm, 2)} cm`;
    el('spatial-sub').textContent = `${td.corridors_count || 0} roads • ${imp.hospitals_total || 0} hospitals • ${td.blocked_manholes || 0} blocked`;
    el('wind-badge').textContent = `${fmt(fv.speed_kmh, 1)} km/h ${fv.compass || ''}`;
    el('phase-op-badge').textContent = `Mean: ${imp.mean_depth_cm ?? 0} cm`;
    el('meteogram-sub').textContent = `7d Total: ${hist.past_7d_total_mm ?? 0} mm • 24h Outlook: ${hist.next_24h_total_mm ?? 0} mm`;

    // Elevation band visual bars
    const bColors = ['#B91C1C', '#B45309', '#047857'];
    el('elevation-band-bars').innerHTML = (td.elevation_bands || [])
      .map(
        (b, i) => `
        <div class="sci-band-item">
          <div class="sci-band-top">
            <span>${b.band}</span>
            <strong class="mono">${b.mean_depth_cm} cm</strong>
          </div>
          <div class="sci-band-track">
            <div class="sci-band-fill" style="width:${Math.max(4, b.pct_roads)}%;background:${bColors[i % 3]}"></div>
          </div>
          <span class="sci-band-meta mono">${b.road_count} roads (${b.pct_roads}%) • ${b.flooded_count} flooded</span>
        </div>`
      )
      .join('');

    // Concise visual action directives
    el('suggestions-list').innerHTML = (brief.suggestions || [])
      .map(
        (s) => `
        <div class="sci-action-chip">
          <span class="sci-prio ${s.priority}">${s.priority}</span>
          <span class="sci-action-tag mono">${s.tag}</span>
          <span class="sci-action-txt">${s.action}</span>
        </div>`
      )
      .join('');

    renderEquationTab(brief);
    renderAllVisuals(brief);
  }

  async function fetchResearchBrief() {
    if (activeController) activeController.abort();
    activeController = new AbortController();

    const lat = Number(el('rs-lat-input').value) || 13.0418;
    const lon = Number(el('rs-lon-input').value) || 80.2341;
    const radius_m = Number(el('rs-radius-select').value) || 2000;
    const rain_intensity = Number(el('rs-rain-slider').value);
    const duration_min = Number(el('rs-duration-slider').value);
    const siltPct = Number(el('rs-silt-slider').value);
    const drain_factor = Math.max(0.08, Math.min(1.0, +(1.0 - siltPct / 100.0).toFixed(2)));

    const url = `/api/research/area-brief?lat=${lat}&lon=${lon}&radius_m=${radius_m}&rain_intensity=${rain_intensity}&duration_min=${duration_min}&drain_factor=${drain_factor}&sync_live=${syncLive ? 'true' : 'false'}`;
    try {
      const res = await fetch(url, { signal: activeController.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      renderBrief(data);
      window.FloodForgeBootSplash?.hide();
    } catch (err) {
      if (err.name === 'AbortError') return;
      const badge = el('rs-status-badge');
      badge.className = 'sci-pill danger';
      badge.textContent = `Error: ${err.message}`;
      window.FloodForgeBootSplash?.hide();
    }
  }

  function scheduleFetch() {
    syncSliderLabels();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(fetchResearchBrief, 160);
  }

  function bindEvents() {
    el('rs-locality-select').addEventListener('change', (e) => {
      const opt = e.target.selectedOptions[0];
      if (opt && opt.dataset.lat && opt.dataset.lon) {
        el('rs-lat-input').value = opt.dataset.lat;
        el('rs-lon-input').value = opt.dataset.lon;
        fetchResearchBrief();
      }
    });

    el('rs-rain-slider').addEventListener('input', () => {
      syncLive = false;
      syncModeUi();
      scheduleFetch();
    });
    ['rs-duration-slider', 'rs-silt-slider'].forEach((id) => {
      el(id).addEventListener('input', scheduleFetch);
    });
    el('rs-radius-select').addEventListener('change', fetchResearchBrief);
    el('rs-sync-live')?.addEventListener('change', (e) => {
      syncLive = Boolean(e.target.checked);
      syncModeUi();
      fetchResearchBrief();
    });
    el('rs-sync-btn')?.addEventListener('click', () => {
      syncLive = true;
      syncModeUi();
      fetchResearchBrief();
    });
    el('rs-run-btn').addEventListener('click', () => {
      syncLive = false;
      syncModeUi();
      fetchResearchBrief();
    });

    el('tab-meteo-48h').addEventListener('click', () => {
      meteoMode = '48h';
      el('tab-meteo-48h').classList.add('active');
      el('tab-meteo-7d').classList.remove('active');
      if (latestBrief) drawMeteogram(latestBrief);
    });
    el('tab-meteo-7d').addEventListener('click', () => {
      meteoMode = '7d';
      el('tab-meteo-7d').classList.add('active');
      el('tab-meteo-48h').classList.remove('active');
      if (latestBrief) drawMeteogram(latestBrief);
    });

    document.querySelectorAll('.eq-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.eq-tab').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeEqTab = btn.dataset.eq || 'hydro';
        if (latestBrief) renderEquationTab(latestBrief);
      });
    });

    // Interactive click on 2D Phase Diagram sets Rainfall & Silt sliders
    const phaseCanvas = el('chart-phase-diagram');
    phaseCanvas.addEventListener('click', (ev) => {
      if (!phaseCanvas._phasePad) return;
      const rect = phaseCanvas.getBoundingClientRect();
      const { pad, pw, ph } = phaseCanvas._phasePad;
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      if (mx < pad.left || mx > pad.left + pw || my < pad.top || my > pad.top + ph) return;
      const rVal = Math.round((((mx - pad.left) / pw) * 150) / 5) * 5;
      const sVal = Math.round((((pad.top + ph - my) / ph) * 90) / 5) * 5;
      el('rs-rain-slider').value = String(Math.min(150, Math.max(0, rVal)));
      el('rs-silt-slider').value = String(Math.min(90, Math.max(0, sVal)));
      syncLive = false;
      syncModeUi();
      scheduleFetch();
    });

    el('rs-export-btn').addEventListener('click', () => {
      if (!latestBrief) return;
      const blob = new Blob([JSON.stringify(latestBrief, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `floodforge-research-${(latestBrief.area && latestBrief.area.label || 'chennai').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    });

    window.addEventListener('resize', () => {
      if (latestBrief) renderAllVisuals(latestBrief);
    });
  }

  function startLoop() {
    setInterval(() => {
      if (!latestBrief) return;
      if (Number((latestBrief.parameters && latestBrief.parameters.rain_intensity) || 0) > 0) {
        animPhase = (animPhase + 1) % 60;
        drawCrossSection(latestBrief);
      }
    }, 90);
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    syncLive = Boolean(el('rs-sync-live')?.checked ?? true);
    syncModeUi();
    syncSliderLabels();
    bindEvents();
    fetchResearchBrief();
    startLoop();
  });

  window.addEventListener('message', (ev) => {
    if (ev.data && ev.data.type === 'ff-theme') {
      applyTheme(ev.data.theme);
    }
  });
})();
