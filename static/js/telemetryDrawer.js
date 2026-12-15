export class TelemetryDrawer {
  constructor({ mapController, routingController, onDrainageOverride, onToast }) {
    this.mapCtrl = mapController;
    this.routingCtrl = routingController;
    this.onDrainageOverride = onDrainageOverride;
    this.onToast = onToast;

    this.inspectedRoad = null;
    this.selectedReportMh = null;
    this.selectedIssueType = 'Waterlogging on Street';
    this.reportCoords = null;
  }

  init() {
    this.streetCard = document.getElementById('street-card');
    this.closeStreetBtn = document.getElementById('btn-close-street-card');
    this.avoidStreetBtn = document.getElementById('btn-avoid-street');
    this.auditSvBtn = document.getElementById('btn-audit-streetview');

    this.closeStreetBtn?.addEventListener('click', () => {
      this.streetCard.hidden = true;
      this.inspectedRoad = null;
    });

    this.avoidStreetBtn?.addEventListener('click', () => {
      if (this.inspectedRoad) {
        this.routingCtrl.avoidStreet(this.inspectedRoad);
        this.streetCard.hidden = true;
      }
    });

    this.auditSvBtn?.addEventListener('click', () => {
      if (this.inspectedRoad && window.openFloodForgeStreetView) {
        window.openFloodForgeStreetView(this.inspectedRoad.lat, this.inspectedRoad.lon, this.inspectedRoad.name);
      }
    });

    this._initReportModal();
  }

  _initReportModal() {
    this.backdrop = document.getElementById('citizen-report-backdrop');
    this.openReportBtn = document.getElementById('btn-open-report-modal');
    this.closeReportBtn = document.getElementById('btn-close-report-modal');
    this.pickReportSpotBtn = document.getElementById('btn-report-pick-map');
    this.submitReportBtn = document.getElementById('btn-submit-citizen-report');
    this.locLabelEl = document.getElementById('report-loc-label');

    document.querySelectorAll('#report-issue-pills .issue-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#report-issue-pills .issue-pill').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.selectedIssueType = btn.dataset.issue || 'Waterlogging on Street';
      });
    });

    this.openReportBtn?.addEventListener('click', () => this.openReportModal());
    this.closeReportBtn?.addEventListener('click', () => this.closeReportModal());
    this.backdrop?.addEventListener('click', e => {
      if (e.target === this.backdrop) this.closeReportModal();
    });

    this.pickReportSpotBtn?.addEventListener('click', () => {
      this.backdrop.hidden = true;
      this.mapCtrl.reportPickMode = true;
      document.body.classList.add('pick-mode');
      this.onToast?.('Tap the flooded spot or drain on the map');
    });

    this.submitReportBtn?.addEventListener('click', () => this.submitCitizenReport());
  }

  openReportModal(manhole = null, customCoords = null) {
    this.selectedReportMh = manhole;
    if (manhole) {
      this.reportCoords = { lat: manhole.lat, lon: manhole.lon };
      if (this.locLabelEl) this.locLabelEl.textContent = manhole.street ? `Near ${manhole.street}` : 'Selected Spot';
    } else if (customCoords) {
      this.reportCoords = customCoords;
      if (this.locLabelEl) this.locLabelEl.textContent = 'Tapped Map Spot';
    } else {
      const u = this.mapCtrl.userLocation;
      this.reportCoords = { lat: u.lat, lon: u.lon };
      if (this.locLabelEl) this.locLabelEl.textContent = `Near ${u.label || 'Your Location'}`;
    }
    this.backdrop.hidden = false;
  }

  closeReportModal() {
    this.backdrop.hidden = true;
    this.selectedReportMh = null;
  }

  openManholeCard(mh) {
    this.openReportModal(mh, { lat: mh.lat, lon: mh.lon });
  }

  _plainWaterDesc(depthCm) {
    if (depthCm <= 0.5) return 'Dry (Clear for All Vehicles)';
    if (depthCm <= 2.5) return `~${Math.round(depthCm)} cm (Ankle/Tire Safe)`;
    if (depthCm <= 7.0) return `~${Math.round(depthCm)} cm (Minor Puddles — Slow Down)`;
    if (depthCm <= 12.0) return `~${Math.round(depthCm)} cm (Deep — Avoid Small Cars)`;
    return `~${Math.round(depthCm)} cm (Unsafe — Do Not Drive)`;
  }

  _plainOutlook(depthCm, forecastRainMmHr = 0) {
    if (depthCm > 7.0) return 'May remain waterlogged — choose a detour';
    if (forecastRainMmHr >= 15.0) return 'Heavier rain expected — watch water level';
    if (forecastRainMmHr >= 2.0) return 'Light rain possible — likely passable';
    return 'Expected to stay clear';
  }

  updateStreetAudit(info, openCard = false) {
    if (!openCard) return;
    this.inspectedRoad = info;
    if (this.streetCard) this.streetCard.hidden = false;

    document.getElementById('disp-name').textContent = info.name || 'Local Street';
    const d = Number(info.depth_cm || 0);
    document.getElementById('disp-depth').textContent = this._plainWaterDesc(d);

    const statusEl = document.getElementById('disp-status');
    if (d > 12.0) {
      statusEl.className = 'status-badge flooded';
      statusEl.textContent = 'Flooded – Avoid';
    } else if (d > 7.0) {
      statusEl.className = 'status-badge slow-drain';
      statusEl.textContent = 'Flooded – Avoid';
    } else if (d >= 2.5) {
      statusEl.className = 'status-badge slow-drain';
      statusEl.textContent = 'Drive with Care';
    } else {
      statusEl.className = 'status-badge drained';
      statusEl.textContent = 'Safe to Drive';
    }

    const peakRain = this.mapCtrl.simParams?.rainIntensity || 0;
    const fcEl = document.getElementById('disp-forecast');
    if (fcEl) fcEl.textContent = this._plainOutlook(d, peakRain);

    if (this.auditSvBtn) {
      this.auditSvBtn.hidden = !(Number.isFinite(info.lat) && Number.isFinite(info.lon));
    }
  }

  async submitCitizenReport() {
    this.submitReportBtn.disabled = true;
    const origTxt = this.submitReportBtn.textContent;
    this.submitReportBtn.textContent = 'Sending report...';

    try {
      let targetMhId = this.selectedReportMh?.id;
      if (!targetMhId) {
        const pt = this.reportCoords || this.mapCtrl.userLocation;
        const near = await fetch(`/api/nearby-assets?lat=${pt.lat.toFixed(6)}&lon=${pt.lon.toFixed(6)}&radius_m=800`).then(r => r.json());
        targetMhId = near?.manholes?.[0]?.id;
      }

      if (!targetMhId) {
        this.onToast?.('Please tap closer to a Chennai neighborhood road to submit');
        return;
      }

      const extraNotes = (document.getElementById('report-notes')?.value || '').trim();
      const notes = `[${this.selectedIssueType}] ${extraNotes || 'Reported via Citizen Safe Map'}`;
      const fileInput = document.getElementById('report-file-input');

      const sendPayload = async imgBase64 => {
        await fetch('/api/manhole/report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: targetMhId, notes, image_base64: imgBase64 }),
        });
        this.onToast?.('Thank you! Alert shared with Greater Chennai Corporation.');
        if (document.getElementById('report-notes')) document.getElementById('report-notes').value = '';
        if (fileInput) fileInput.value = '';
        this.closeReportModal();
        await this.mapCtrl.loadAdminOverlays();
        this.mapCtrl.fetchNearbyAssets(this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon, this.mapCtrl.radiusMeters);
        this.onDrainageOverride?.();
      };

      if (fileInput && fileInput.files && fileInput.files[0]) {
        const reader = new FileReader();
        reader.onload = e => sendPayload(e.target.result);
        reader.readAsDataURL(fileInput.files[0]);
      } else {
        await sendPayload('');
      }
    } catch {
      this.onToast?.('Could not submit report right now. Please try again.');
    } finally {
      this.submitReportBtn.disabled = false;
      this.submitReportBtn.textContent = origTxt;
    }
  }

  updateHotspotsList(hotspots) {
    this.updateLocalSafetySummary(hotspots);
  }

  updateLocalSafetySummary(hotspots = []) {
    const sumEl = document.getElementById('citizen-safety-summary');
    if (!sumEl) return;
    const u = this.mapCtrl.userLocation;
    const nearBlocked = this.mapCtrl.nearbyAssets?.counts?.blocked_manholes ?? 0;
    const localFlooded = hotspots.filter(
      h => Math.hypot((h.lat - u.lat) * 111.0, (h.lon - u.lon) * 108.0) <= 2.2
    );

    sumEl.classList.remove('warn', 'danger');
    if (localFlooded.length >= 3) {
      sumEl.classList.add('danger');
      sumEl.textContent = `${localFlooded.length} waterlogged streets reported within 2 km. Use Safe Route to detour.`;
    } else if (localFlooded.length > 0 || nearBlocked > 0) {
      sumEl.classList.add('warn');
      sumEl.textContent = `Mostly passable. Watch for ${localFlooded.length || nearBlocked} minor waterlogging spot${(localFlooded.length || nearBlocked) === 1 ? '' : 's'} nearby.`;
    } else {
      sumEl.textContent = 'Roads around you are passable. No severe flooding within 2 km.';
    }
  }

  updateNearbyHospitalsCard(data) {
    const all = data?.hospitals || [];
    const major = all.filter(h => (h.type || '').toLowerCase() === 'hospital');
    const topFive = (major.length >= 5 ? major : all).slice(0, 5);

    const listEl = document.getElementById('list-nearby-hospitals');
    const countEl = document.getElementById('nearby-hosp-count');
    if (countEl) countEl.textContent = topFive.length ? `Top ${topFive.length} nearby` : 'Within 2 km';
    if (!listEl) return;

    if (!topFive.length) {
      listEl.innerHTML = `<li class="empty-msg">No open hospitals inside this 2 km area.</li>`;
      return;
    }

    listEl.innerHTML = topFive.map((h, idx) => {
      const isClear = h.access_status === 'Clear';
      const isBlocked = h.access_status === 'Blocked';
      const badgeCls = isBlocked ? 'flooded' : (isClear ? 'drained' : 'slow-drain');
      const badgeTxt = isBlocked ? 'Flooded Approach' : (isClear ? 'Open & Accessible' : 'Waterlogged Approach');
      return `
        <li class="nearby-hosp-item">
          <div class="nearby-hosp-info" data-nh-idx="${idx}">
            <strong>${h.name}</strong>
            <div class="nearby-hosp-meta">
              <span>${h.dist_km} km away</span>
              <span class="status-badge ${badgeCls}">${badgeTxt}</span>
            </div>
          </div>
          <button type="button" class="go-btn" data-nh-route="${idx}">Go</button>
        </li>
      `;
    }).join('');

    listEl.querySelectorAll('[data-nh-idx]').forEach(div => {
      div.addEventListener('click', () => {
        const h = topFive[parseInt(div.dataset.nhIdx, 10)];
        this.mapCtrl.flyToAndPulse(h.lat, h.lon, 16);
      });
    });
    listEl.querySelectorAll('[data-nh-route]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const h = topFive[parseInt(btn.dataset.nhRoute, 10)];
        if (!this.routingCtrl.startCoords && this.mapCtrl.userLocation) {
          this.routingCtrl.setOrigin(
            this.mapCtrl.userLocation.lat,
            this.mapCtrl.userLocation.lon,
            this.mapCtrl.userLocation.label
          );
        }
        this.routingCtrl.setDestination(h.lat, h.lon, h.name);
      });
    });

    this.updateLocalSafetySummary();
  }
}
