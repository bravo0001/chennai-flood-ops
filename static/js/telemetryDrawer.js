export class TelemetryDrawer {
  constructor({ mapController, routingController, onDrainageOverride, onToast }) {
    this.mapCtrl = mapController;
    this.routingCtrl = routingController;
    this.onDrainageOverride = onDrainageOverride;
    this.onToast = onToast;

    this.inspectedRoad = null;
    this.inspectedManhole = null;
    this._histCache = new Map();
    this.selectedReportMh = null;
    this.selectedIssueType = 'Waterlogging on Street';
    this.reportCoords = null;
    this.liveGpsCoords = null;
    this.reporterCoords = null;
    this.reportDistanceM = Infinity;
    this.demoGpsSnap = false;
    this.cameraStream = null;
    this.captureMode = 'live_camera';
    this.capturedProofBase64 = '';
    this.rewardsData = null;
    this.activeWalletTab = 'store';
    this.pendingAuthAction = null;
    try {
      this.citizenSession = JSON.parse(localStorage.getItem('floodforge_citizen_session') || 'null');
    } catch {
      this.citizenSession = null;
    }
    try {
      this.revealedVoucherCodes = new Set(JSON.parse(localStorage.getItem('ff_revealed_vouchers') || '[]'));
    } catch {
      this.revealedVoucherCodes = new Set();
    }
  }

  init() {
    this.streetCard = document.getElementById('street-card');
    this.closeStreetBtn = document.getElementById('btn-close-street-card');
    this.avoidStreetBtn = document.getElementById('btn-avoid-street');
    this.reportStreetBtn = document.getElementById('btn-report-street-drain');
    this.mobConfirmBtn = document.getElementById('btn-mob-confirm-mh');
    this.mobLetterBtn = document.getElementById('btn-mob-gcc-letter');
    this.auditSvBtn = document.getElementById('btn-audit-streetview');

    this.closeStreetBtn?.addEventListener('click', () => {
      this.streetCard.hidden = true;
      this.inspectedRoad = null;
      this.inspectedManhole = null;
      this.mapCtrl.clearSelectedRoad?.();
      if (window.innerWidth <= 768) {
        window.floodForgeMobileSheet?.set('collapsed');
      }
    });

    this.avoidStreetBtn?.addEventListener('click', () => {
      const target = this.inspectedRoad || (this.inspectedManhole ? {
        name: this.inspectedManhole.street || this.inspectedManhole.id,
        lat: this.inspectedManhole.lat,
        lon: this.inspectedManhole.lon,
      } : null);
      if (target) {
        this.routingCtrl.avoidStreet(target);
        this.streetCard.hidden = true;
        this.inspectedRoad = null;
        this.inspectedManhole = null;
        this.mapCtrl.clearSelectedRoad?.();
        if (window.innerWidth <= 768) {
          window.floodForgeMobileSheet?.set('route');
        }
      }
    });

    this.reportStreetBtn?.addEventListener('click', () => {
      if (this.inspectedManhole) {
        const mh = this.inspectedManhole;
        this.openReportModal(mh, { lat: mh.lat, lon: mh.lon });
        return;
      }
      if (!this.inspectedRoad) return;
      this.openReportModal(null, {
        lat: this.inspectedRoad.lat,
        lon: this.inspectedRoad.lon,
        streetName: this.inspectedRoad.name,
      });
    });

    this.mobConfirmBtn?.addEventListener('click', () => {
      const mhId = this.mobConfirmBtn.dataset.mhId;
      if (mhId) this.confirmManholeIncident(mhId);
    });

    this.mobLetterBtn?.addEventListener('click', () => {
      const mhId = this.mobLetterBtn.dataset.mhId;
      if (mhId) this.openGccLetterModal(mhId);
    });

    window.addEventListener('resize', () => this._updateHeaderAuthPill(), { passive: true });

    this.auditSvBtn?.addEventListener('click', () => {
      if (this.inspectedRoad && window.openFloodForgeStreetView) {
        window.openFloodForgeStreetView(this.inspectedRoad.lat, this.inspectedRoad.lon, this.inspectedRoad.name);
      }
    });

    this._initReportModal();
    this._initAuthModal();
    this._initRewardModal();
    this._initGccLetterModal();
    this._bindCommunityPopupActions();
    this.refreshMyActivity();
  }

  _initAuthModal() {
    this.authBackdrop = document.getElementById('citizen-auth-backdrop');
    this.closeAuthBtn = document.getElementById('btn-close-auth-modal');
    this.demoLoginBtn = document.getElementById('btn-demo-citizen-login');
    this.signInBtn = document.getElementById('btn-citizen-signin');

    this.closeAuthBtn?.addEventListener('click', () => {
      if (this.authBackdrop) this.authBackdrop.hidden = true;
      this.pendingAuthAction = null;
    });
    this.authBackdrop?.addEventListener('click', e => {
      if (e.target === this.authBackdrop) {
        this.authBackdrop.hidden = true;
        this.pendingAuthAction = null;
      }
    });

    this.demoLoginBtn?.addEventListener('click', () => {
      this._signInCitizen({
        citizenId: 'CIT-ARJUN-2026',
        citizenName: 'Arjun K.',
        mobile: '+91 98401 20260',
      });
    });

    this.signInBtn?.addEventListener('click', () => {
      const fullName = (document.getElementById('auth-full-name')?.value || '').trim();
      const mobile = (document.getElementById('auth-mobile')?.value || '').trim();
      const otp = (document.getElementById('auth-otp')?.value || '').trim();
      if (!fullName) {
        this.onToast?.('Please enter your Full Name to verify');
        return;
      }
      if (!/^\d{4}$/.test(otp)) {
        this.onToast?.('Enter a 4-digit verification OTP (e.g. 2026)');
        return;
      }
      this._signInCitizen({ citizenId: '', citizenName: fullName, mobile, otp });
    });
  }

  _requireCitizenAuth(onAuthed) {
    if (this.citizenSession?.citizen_id) {
      return true;
    }
    this.pendingAuthAction = onAuthed || null;
    if (this.authBackdrop) this.authBackdrop.hidden = false;
    return false;
  }

  async _signInCitizen({ citizenId, citizenName, mobile, otp = '2026' }) {
    try {
      const resp = await fetch('/api/citizen/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          citizen_id: citizenId || null,
          citizen_name: citizenName,
          mobile: mobile || '',
          otp_code: otp,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || data.status !== 'success') {
        this.onToast?.(data.message || 'Sign-in failed');
        return;
      }
      this.citizenSession = {
        citizen_id: data.citizen.citizen_id,
        citizen_name: data.citizen.citizen_name,
        mobile: data.citizen.mobile || '',
        verified: true,
      };
      try {
        localStorage.setItem('floodforge_citizen_session', JSON.stringify(this.citizenSession));
      } catch {}
      if (this.authBackdrop) this.authBackdrop.hidden = true;
      await this.refreshRewardsWallet();
      await this.refreshMyActivity();
      this.onToast?.(`Verified Citizen signed in as ${this.citizenSession.citizen_name}`);
      const nextFn = this.pendingAuthAction;
      this.pendingAuthAction = null;
      if (nextFn) nextFn();
    } catch {
      this.onToast?.('Unable to verify citizen session right now');
    }
  }

  _updateHeaderAuthPill() {
    if (!this.rewardsPillLabel) return;
    const isMob = window.innerWidth <= 768;
    if (!this.citizenSession?.citizen_id) {
      this.rewardsPillLabel.textContent = isMob ? 'Sign In' : 'Sign In to Earn';
      if (this.rewardsNotifyDot) this.rewardsNotifyDot.hidden = true;
      return;
    }
    const avail = Number(this.rewardsData?.citizen?.available_credits ?? 0);
    const firstName = String(this.citizenSession.citizen_name || 'Citizen').trim().split(/\s+/)[0];
    this.rewardsPillLabel.textContent = isMob
      ? `✓ ${firstName} · ${avail}c`
      : `✓ ${this.citizenSession.citizen_name} • ${avail} Credits`;
    if (this.rewardsNotifyDot) this.rewardsNotifyDot.hidden = avail <= 0;
  }

  _initReportModal() {
    this.backdrop = document.getElementById('citizen-report-backdrop');
    this.openReportBtn = document.getElementById('btn-open-report-modal');
    this.closeReportBtn = document.getElementById('btn-close-report-modal');
    this.pickReportSpotBtn = document.getElementById('btn-report-pick-map');
    this.submitReportBtn = document.getElementById('btn-submit-citizen-report');
    this.locLabelEl = document.getElementById('report-loc-label');
    this.geofenceBadge = document.getElementById('report-geofence-badge');
    this.camVideo = document.getElementById('report-cam-video');
    this.camPreview = document.getElementById('report-cam-preview');
    this.camStatus = document.getElementById('report-cam-status');
    this.camFallback = document.getElementById('report-cam-fallback');
    this.captureBtn = document.getElementById('btn-capture-live-photo');
    this.retakeBtn = document.getElementById('btn-retake-photo');
    this.demoGpsChk = document.getElementById('chk-citizen-demo-gps');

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
      this._stopReportCamera();
      this.backdrop.hidden = true;
      this.mapCtrl.reportPickMode = true;
      document.body.classList.add('pick-mode');
      this.onToast?.('Tap the flooded spot or drain on the map');
    });

    this.demoGpsChk?.addEventListener('change', () => {
      this.demoGpsSnap = Boolean(this.demoGpsChk.checked);
      this._refreshReportGeofence();
    });

    this.captureBtn?.addEventListener('click', () => this._captureFromVideo());
    this.retakeBtn?.addEventListener('click', () => this._resetAndStartCamera());
    this.submitReportBtn?.addEventListener('click', () => this.submitCitizenReport());
  }

  _initRewardModal() {
    this.rewardsWalletBtn = document.getElementById('btn-rewards-wallet');
    this.rewardsNotifyDot = document.getElementById('rewards-notify-dot');
    this.rewardsPillLabel = document.getElementById('rewards-pill-label');

    this.rewardsWalletBtn?.addEventListener('click', () => {
      const u = this.mapCtrl?.userLocation || { lat: 13.0418, lon: 80.2341, label: 'T. Nagar' };
      const qs = new URLSearchParams({
        lat: Number(u.lat).toFixed(5),
        lon: Number(u.lon).toFixed(5),
        area: (u.label || 'T. Nagar').split(',')[0].trim(),
      });
      if (window.floodForgeAppShell) {
        window.floodForgeAppShell.switchView('rewards', { query: qs.toString() });
        return;
      }
      window.location.href = `/rewards?${qs.toString()}`;
    });

    this._updateHeaderAuthPill();
    this.refreshRewardsWallet();
  }

  async refreshRewardsWallet() {
    if (!this.citizenSession?.citizen_id) {
      this._updateHeaderAuthPill();
      return;
    }
    const u = this.mapCtrl.userLocation || { lat: 13.0418, lon: 80.2341, label: 'T. Nagar, Chennai' };
    try {
      const qs = new URLSearchParams({
        lat: Number(u.lat).toFixed(5),
        lon: Number(u.lon).toFixed(5),
        citizen_id: this.citizenSession.citizen_id,
        citizen_name: this.citizenSession.citizen_name,
      });
      const data = await fetch(`/api/rewards/store?${qs.toString()}`).then(r => r.json());
      this.rewardsData = data;
      this._updateHeaderAuthPill();
    } catch {
      // Non-fatal if server busy
    }
  }

  async openReportModal(manhole = null, customCoords = null) {
    if (!this._requireCitizenAuth(() => this.openReportModal(manhole, customCoords))) return;
    this.selectedReportMh = manhole;
    this.capturedProofBase64 = '';
    if (this.camPreview) this.camPreview.hidden = true;
    if (this.retakeBtn) this.retakeBtn.hidden = true;
    if (this.captureBtn) this.captureBtn.hidden = false;

    if (manhole) {
      this.reportCoords = { lat: manhole.lat, lon: manhole.lon };
      if (this.locLabelEl) this.locLabelEl.textContent = manhole.street ? `${manhole.id} • ${manhole.street}` : manhole.id;
    } else if (customCoords) {
      this.reportCoords = customCoords;
      if (this.locLabelEl) {
        this.locLabelEl.textContent = customCoords.streetName
          ? `${customCoords.streetName} (locating drain...)`
          : 'Tapped Map Spot (locating drain...)';
      }
    } else {
      const u = this.mapCtrl.userLocation;
      this.reportCoords = { lat: u.lat, lon: u.lon };
      if (this.locLabelEl) this.locLabelEl.textContent = `Near ${u.label || 'Your Location'}`;
    }

    this.backdrop.hidden = false;
    this._refreshReportGeofence();
    this._resetAndStartCamera();

    // Fetch exact nearest manhole if opened from street/sidebar rather than specific manhole pin
    if (!this.selectedReportMh && this.reportCoords) {
      try {
        const near = await fetch(
          `/api/nearby-assets?lat=${this.reportCoords.lat.toFixed(6)}&lon=${this.reportCoords.lon.toFixed(6)}&radius_m=800`
        ).then(r => r.json());
        if (near?.manholes?.[0]) {
          this.selectedReportMh = near.manholes[0];
          this.reportCoords = { lat: this.selectedReportMh.lat, lon: this.selectedReportMh.lon };
          if (this.locLabelEl) {
            this.locLabelEl.textContent = `${this.selectedReportMh.id} • ${this.selectedReportMh.street || 'Nearby Drain'}`;
          }
          this._refreshReportGeofence();
        }
      } catch {
        /* ignore lookup fallback */
      }
    }

    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        pos => {
          this.liveGpsCoords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          this._refreshReportGeofence();
        },
        () => {},
        { enableHighAccuracy: true, timeout: 4500, maximumAge: 15000 }
      );
    }
  }

  _refreshReportGeofence() {
    const camLib = window.FloodForgeCameraProof;
    const target = this.selectedReportMh || this.reportCoords || this.mapCtrl.userLocation;
    if (!target || !camLib) return;

    if (this.demoGpsSnap) {
      // Snap ~12m north of target manhole for live indoor laptop demos
      this.reporterCoords = { lat: target.lat + 0.000108, lon: target.lon };
      this.reportDistanceM = 12.0;
    } else {
      const ref = this.liveGpsCoords || this.mapCtrl.userLocation;
      this.reporterCoords = { lat: ref.lat, lon: ref.lon };
      this.reportDistanceM = camLib.haversineMeters(ref.lat, ref.lon, target.lat, target.lon);
    }

    const onSite = this.reportDistanceM <= 50.0 || this.demoGpsSnap;
    const distRounded = Math.round(this.reportDistanceM);
    if (this.geofenceBadge) {
      this.geofenceBadge.className = `geofence-badge ${onSite ? 'geo-ok' : 'geo-far'}`;
      this.geofenceBadge.textContent = onSite
        ? `On-Site Verified (${distRounded}m from drain${this.demoGpsSnap ? ' · Demo Snap' : ''})`
        : `Too Far (${distRounded}m away — Move within 50m to capture)`;
    }

    if (this.captureBtn) this.captureBtn.disabled = !onSite;
    if (this.submitReportBtn) this.submitReportBtn.disabled = !(onSite && Boolean(this.capturedProofBase64));
  }

  async _resetAndStartCamera() {
    const camLib = window.FloodForgeCameraProof;
    if (!camLib) return;
    this._stopReportCamera();
    this.capturedProofBase64 = '';
    if (this.camPreview) this.camPreview.hidden = true;
    if (this.retakeBtn) this.retakeBtn.hidden = true;
    if (this.captureBtn) this.captureBtn.hidden = false;

    const res = await camLib.startLiveCamera({
      videoEl: this.camVideo,
      fallbackWrapEl: this.camFallback,
      statusEl: this.camStatus,
      onFallbackImage: imgEl => {
        if (!(this.reportDistanceM <= 50.0 || this.demoGpsSnap)) {
          this.onToast?.('Move within 50m of the drain (or toggle Demo GPS) before capturing');
          return;
        }
        this._finalizeCapturedFrame(imgEl, imgEl.naturalWidth || 640, imgEl.naturalHeight || 480, 'camera_capture');
      },
    });
    this.cameraStream = res.stream;
    this.captureMode = res.mode;
    this._refreshReportGeofence();
  }

  _captureFromVideo() {
    if (!this.camVideo || !this.cameraStream || this.camVideo.readyState < 2) {
      this.onToast?.('Wait for camera preview or use device camera capture below');
      return;
    }
    this._finalizeCapturedFrame(
      this.camVideo,
      this.camVideo.videoWidth || 640,
      this.camVideo.videoHeight || 480,
      'live_camera'
    );
  }

  _finalizeCapturedFrame(sourceEl, w, h, mode) {
    const camLib = window.FloodForgeCameraProof;
    if (!camLib) return;
    const mhId = this.selectedReportMh?.id || 'GCC-MH-NEARBY';
    const ref = this.reporterCoords || this.mapCtrl.userLocation;
    this.capturedProofBase64 = camLib.stampWatermark(sourceEl, w, h, {
      mhId,
      lat: ref.lat,
      lon: ref.lon,
      distanceM: this.reportDistanceM,
    });
    this.captureMode = mode || 'live_camera';
    this._stopReportCamera();

    if (this.camVideo) this.camVideo.hidden = true;
    if (this.camPreview) {
      this.camPreview.src = this.capturedProofBase64;
      this.camPreview.hidden = false;
    }
    if (this.captureBtn) this.captureBtn.hidden = true;
    if (this.retakeBtn) this.retakeBtn.hidden = false;
    if (this.camStatus) this.camStatus.textContent = 'Watermarked on-site proof ready for submission';
    this._refreshReportGeofence();
  }

  _stopReportCamera() {
    window.FloodForgeCameraProof?.stopStream(this.cameraStream);
    this.cameraStream = null;
  }

  closeReportModal() {
    this._stopReportCamera();
    if (this.backdrop) this.backdrop.hidden = true;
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

  async _fetchCachedHistory(mhId) {
    if (!mhId) return null;
    const hit = this._histCache.get(mhId);
    if (hit && Date.now() - hit.ts < 30000) return hit.data;
    try {
      const r = await fetch(`/api/manholes/${encodeURIComponent(mhId)}/history`);
      if (!r.ok) return null;
      const data = await r.json();
      this._histCache.set(mhId, { ts: Date.now(), data });
      return data;
    } catch {
      return null;
    }
  }

  _formatHistoryLine(h, fallbackCount = 0) {
    const tc = Number(h?.total_complaints ?? fallbackCount ?? 0);
    if (!tc) return 'No prior drain complaints logged here';
    const avg = h?.avg_resolution_hours != null ? `${h.avg_resolution_hours} hrs` : 'Pending';
    return `Reported ${tc} time${tc === 1 ? '' : 's'} • Avg fix: ${avg}`;
  }

  _findNearestBlockedPin(lat, lon) {
    const list = this.mapCtrl?.blockedManholes || [];
    let best = null;
    let bestD = 0.0022;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      const d = Math.hypot(Number(m.lat) - lat, Number(m.lon) - lon);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    }
    return best;
  }

  async inspectManholeMobile(mh, { isResolved = false } = {}) {
    if (!mh) return;
    this.inspectedRoad = null;
    this.inspectedManhole = { ...mh, isResolved };
    this.mapCtrl.clearSelectedRoad?.();
    if (this.streetCard) this.streetCard.hidden = false;
    window.floodForgeMobileSheet?.set('telemetry');

    const confs = Number(mh.confirmations || 1);
    const isActiveReport = mh.status === 'BLOCKED' || Boolean(mh.report_notes || mh.notes || mh.last_reported);
    const isVerified = Boolean(mh.verified || mh.community_status === 'COMMUNITY_VERIFIED' || confs >= 3);

    const nameEl = document.getElementById('mob-audit-name');
    const subEl = document.getElementById('mob-audit-sub');
    const depthEl = document.getElementById('mob-audit-depth');
    const stEl = document.getElementById('mob-audit-status');
    const histEl = document.getElementById('mob-audit-history');

    if (nameEl) nameEl.textContent = mh.street ? `${mh.street}` : mh.id;
    if (subEl) subEl.textContent = mh.id + (mh.report_notes ? ` · ${mh.report_notes}` : '');

    let initDepth = Number(mh.road_depth_cm);
    if (!Number.isFinite(initDepth)) initDepth = 0;
    if (depthEl) depthEl.textContent = `${initDepth.toFixed(1)} cm`;

    if (stEl) {
      if (isResolved) {
        stEl.className = 'status-badge drained';
        stEl.textContent = 'Resolved';
      } else if (isVerified) {
        stEl.className = 'status-badge flooded';
        stEl.textContent = `Verified (${confs})`;
      } else if (isActiveReport) {
        stEl.className = 'status-badge flooded';
        stEl.textContent = `Blocked (${confs}/3)`;
      } else {
        stEl.className = 'status-badge drained';
        stEl.textContent = 'Drain Clear';
      }
    }

    if (histEl) {
      histEl.textContent = this._formatHistoryLine(mh, isActiveReport ? 1 : 0);
    }

    if (this.mobConfirmBtn) {
      const showConf = isActiveReport && !isResolved;
      this.mobConfirmBtn.hidden = !showConf;
      this.mobConfirmBtn.dataset.mhId = mh.id;
      this.mobConfirmBtn.textContent = `👍 I See This Too (${confs})`;
    }
    if (this.mobLetterBtn) {
      const showLet = isVerified && !isResolved;
      this.mobLetterBtn.hidden = !showLet;
      this.mobLetterBtn.dataset.mhId = mh.id;
    }

    const mhKey = mh.id;
    const [hist, rd] = await Promise.all([
      this._fetchCachedHistory(mhKey),
      fetch(`/api/road-depth?lat=${Number(mh.lat).toFixed(6)}&lon=${Number(mh.lon).toFixed(6)}`)
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);

    if (this.inspectedManhole?.id !== mhKey) return;
    if (hist && histEl) {
      histEl.textContent = this._formatHistoryLine(hist, isActiveReport ? 1 : 0);
    }
    if (rd && Number.isFinite(Number(rd.depth_cm)) && depthEl) {
      depthEl.textContent = `${Number(rd.depth_cm).toFixed(1)} cm`;
    }
  }

  updateStreetAudit(info, openCard = false, fromRefresh = false) {
    if (!openCard) return;
    if (fromRefresh && this.streetCard?.hidden) return;
    this.inspectedRoad = info;
    this.inspectedManhole = null;
    if (this.streetCard) this.streetCard.hidden = false;
    if (!fromRefresh && window.innerWidth <= 768) {
      window.floodForgeMobileSheet?.set('telemetry');
    }

    const d = Number(info.depth_cm || 0);
    const elev = Number(info.elevation_msl ?? 4.0);
    const intake = Number(info.intake_lps ?? 0);
    const mins = Number(info.clearance_mins ?? 0);

    document.getElementById('disp-name').textContent = info.name || 'Urban Corridor';
    document.getElementById('disp-elev').textContent = `${elev.toFixed(1)} m MSL`;
    document.getElementById('disp-flow').textContent = info.flow_label || 'Flat / Water Accumulation Zone';
    document.getElementById('disp-surface').textContent = info.surface || 'Semi-Paved Urban Street';
    document.getElementById('disp-intake').textContent = `${intake.toFixed(1)} L/sec`;
    document.getElementById('disp-depth').textContent = `${d.toFixed(1)} cm`;

    const clearEl = document.getElementById('disp-clearance');
    if (clearEl) {
      if (d < 1.5) {
        clearEl.className = 'mono clr-clear';
        clearEl.textContent = 'Immediate (Dry)';
      } else {
        const severeTag = info.local_blocked ? ' (Severe Silt)' : '';
        const durTxt = mins >= 60 ? `~${(mins / 60).toFixed(1)} hrs` : `~${Math.max(5, mins)} mins`;
        clearEl.className = `mono ${d > 7.0 ? 'clr-severe' : 'clr-caution'}`;
        clearEl.textContent = `${durTxt}${severeTag}`;
      }
    }

    const statusEl = document.getElementById('disp-status');
    if (d > 7.0) {
      statusEl.className = 'status-badge flooded';
      statusEl.textContent = 'Severe Flooding (>7cm)';
    } else if (d >= 1.5) {
      statusEl.className = 'status-badge slow-drain';
      statusEl.textContent = 'Caution (1.5–7cm)';
    } else {
      statusEl.className = 'status-badge drained';
      statusEl.textContent = 'Clear (<1.5cm)';
    }

    // Populate plain-English mobile telemetry card + nearby complaint history
    const mName = document.getElementById('mob-audit-name');
    const mSub = document.getElementById('mob-audit-sub');
    const mDepth = document.getElementById('mob-audit-depth');
    const mStatus = document.getElementById('mob-audit-status');
    const mHist = document.getElementById('mob-audit-history');

    if (mName) mName.textContent = info.name || 'Urban Corridor';
    if (mDepth) mDepth.textContent = `${d.toFixed(1)} cm`;
    if (mStatus) {
      mStatus.className = statusEl.className;
      mStatus.textContent = d > 7.0 ? 'Flooded (>7cm)' : (d >= 1.5 ? 'Caution' : 'Clear');
    }
    if (mSub) {
      mSub.textContent = this._plainWaterDesc(d);
    }

    const nearBlocked = this._findNearestBlockedPin(info.lat, info.lon);
    if (this.mobConfirmBtn) {
      this.mobConfirmBtn.hidden = !nearBlocked;
      if (nearBlocked) {
        const c = Number(nearBlocked.confirmations || 1);
        this.mobConfirmBtn.dataset.mhId = nearBlocked.id;
        this.mobConfirmBtn.textContent = `👍 I See This Too (${c})`;
      }
    }
    if (this.mobLetterBtn) {
      const isVer = nearBlocked && Boolean(nearBlocked.verified || nearBlocked.community_status === 'COMMUNITY_VERIFIED' || Number(nearBlocked.confirmations || 1) >= 3);
      this.mobLetterBtn.hidden = !isVer;
      if (isVer) this.mobLetterBtn.dataset.mhId = nearBlocked.id;
    }

    if (mHist) {
      if (nearBlocked) {
        mHist.textContent = this._formatHistoryLine(nearBlocked, 1);
        this._fetchCachedHistory(nearBlocked.id).then(h => {
          if (h && this.inspectedRoad?.lat === info.lat && this.inspectedRoad?.lon === info.lon) {
            mHist.textContent = this._formatHistoryLine(h, 1);
          }
        });
      } else {
        mHist.textContent = 'No prior drain complaints logged here';
      }
    }

    if (this.auditSvBtn) {
      this.auditSvBtn.hidden = !(Number.isFinite(info.lat) && Number.isFinite(info.lon));
    }
  }

  // Header pill refreshes automatically via refreshRewardsWallet()

  async submitCitizenReport() {
    if (!this.capturedProofBase64) {
      this.onToast?.('Please capture a live on-site photo first');
      return;
    }
    this.submitReportBtn.disabled = true;
    const origTxt = this.submitReportBtn.textContent;
    this.submitReportBtn.textContent = 'Verifying & sending...';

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
      const notes = `[${this.selectedIssueType}] ${extraNotes || 'Verified on-site report'}`;
      const ref = this.reporterCoords || this.mapCtrl.userLocation;

      const resp = await fetch('/api/manhole/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: targetMhId,
          notes,
          citizen_id: this.citizenSession?.citizen_id || '',
          citizen_name: this.citizenSession?.citizen_name || '',
          proof_image_base64: this.capturedProofBase64,
          reporter_lat: ref.lat,
          reporter_lon: ref.lon,
          distance_m: Math.round(this.reportDistanceM * 10) / 10,
          capture_mode: this.captureMode,
          demo_override: this.demoGpsSnap,
        }),
      });
      const resJson = await resp.json();
      if (resp.status === 401) {
        this.closeReportModal();
        this._requireCitizenAuth(() => this.openReportModal(this.selectedReportMh, this.reportCoords));
        return;
      }
      if (!resp.ok || resJson.status === 'error') {
        this.onToast?.(resJson.message || 'Verification failed — move within 50m of drain');
        return;
      }

      if (document.getElementById('report-notes')) document.getElementById('report-notes').value = '';
      this.closeReportModal();
      await this.mapCtrl.loadAdminOverlays();
      this.mapCtrl.fetchNearbyAssets(this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon, this.mapCtrl.radiusMeters);
      this.onDrainageOverride?.();
      await this.refreshMyActivity();

      if (resJson.reward_unlocked) {
        this.onToast?.('+50 Civic Credits awarded! Open Rewards to redeem.');
        await this.refreshRewardsWallet();
      } else {
        this.onToast?.('Alert shared with GCC! +50 Civic Credits (Pending Verification).');
        await this.refreshRewardsWallet();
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
    let mobSub = 'Passable • 2 km Zone';
    if (localFlooded.length >= 3) {
      sumEl.classList.add('danger');
      sumEl.textContent = `${localFlooded.length} waterlogged streets reported within 2 km. Use Safe Route to detour.`;
      mobSub = `${localFlooded.length} flooded streets nearby`;
    } else if (localFlooded.length > 0 || nearBlocked > 0) {
      sumEl.classList.add('warn');
      sumEl.textContent = `Mostly passable. Watch for ${localFlooded.length || nearBlocked} minor waterlogging spot${(localFlooded.length || nearBlocked) === 1 ? '' : 's'} nearby.`;
      mobSub = `${localFlooded.length || nearBlocked} minor caution spot${(localFlooded.length || nearBlocked) === 1 ? '' : 's'} nearby`;
    } else {
      sumEl.textContent = 'Roads around you are passable. No severe flooding within 2 km.';
    }
    window.floodForgeMobileSheet?.syncSummary(null, mobSub);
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
        if (window.innerWidth <= 768) {
          window.floodForgeMobileSheet?.set('route');
        }
      });
    });

    this.updateLocalSafetySummary();
  }

  _bindCommunityPopupActions() {
    document.addEventListener('click', e => {
      const confBtn = e.target.closest?.('[data-confirm-mh]');
      if (confBtn) {
        const mhId = confBtn.dataset.confirmMh;
        this.mapCtrl.map?.closePopup?.();
        this.confirmManholeIncident(mhId);
        return;
      }
      const letterBtn = e.target.closest?.('[data-gcc-letter]');
      if (letterBtn) {
        const mhId = letterBtn.dataset.gccLetter;
        this.mapCtrl.map?.closePopup?.();
        this.openGccLetterModal(mhId);
        return;
      }
      const repBtn = e.target.closest?.('[data-report-mh]');
      if (repBtn) {
        const mhId = repBtn.dataset.reportMh;
        const mh = (this.mapCtrl.blockedManholes || []).find(m => m.id === mhId);
        this.mapCtrl.map?.closePopup?.();
        if (mh) this.openReportModal(mh, { lat: mh.lat, lon: mh.lon });
      }
    });
  }

  async confirmManholeIncident(mhId) {
    if (!mhId) return;
    if (!this._requireCitizenAuth(() => this.confirmManholeIncident(mhId))) return;
    try {
      const resp = await fetch(`/api/manhole/${encodeURIComponent(mhId)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          citizen_id: this.citizenSession.citizen_id,
          citizen_name: this.citizenSession.citizen_name,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || data.status === 'error') {
        this.onToast?.(data.message || 'Unable to confirm this report');
        return;
      }
      this.onToast?.(data.message || 'Confirmation recorded');
      await this.mapCtrl.loadAdminOverlays();
      this.mapCtrl.fetchNearbyAssets(this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon, this.mapCtrl.radiusMeters);
      await this.refreshMyActivity();
      await this.refreshRewardsWallet();
    } catch {
      this.onToast?.('Could not submit confirmation right now');
    }
  }

  async refreshMyActivity() {
    const listEl = document.getElementById('list-my-activity');
    const countEl = document.getElementById('my-activity-count');
    if (!listEl) return;
    if (!this.citizenSession?.citizen_id) {
      if (countEl) countEl.textContent = 'Sign in required';
      listEl.innerHTML = `<li class="empty-msg">Sign in to view your submitted drain reports, verification status, and rejections.</li>`;
      return;
    }
    try {
      const res = await fetch(`/api/citizen/activity?citizen_id=${encodeURIComponent(this.citizenSession.citizen_id)}`).then(r => r.json());
      const items = res?.activities || [];
      if (countEl) countEl.textContent = `${items.length} report${items.length === 1 ? '' : 's'}`;
      if (!items.length) {
        listEl.innerHTML = `<li class="empty-msg">No drain reports submitted yet. Tap "+ Report Flooding" when near a blocked drain.</li>`;
        return;
      }
      const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      listEl.innerHTML = items.map(item => {
        const st = item.status || 'PENDING';
        const badgeCls = st === 'COMMUNITY_VERIFIED' ? 'verified' : (st === 'RESOLVED' ? 'resolved' : (st === 'REJECTED' ? 'rejected' : 'pending'));
        const badgeLbl = st === 'COMMUNITY_VERIFIED' ? `✓ Verified (${item.confirmations || 3})` : st;
        const rejectBox = st === 'REJECTED' && item.rejection_reason
          ? `<div class="act-reject-reason">Rejection Reason: ${esc(item.rejection_reason)}</div>`
          : '';
        const letterBtn = st === 'COMMUNITY_VERIFIED'
          ? `<button type="button" class="act-mini-btn act-letter-btn" data-act-letter="${esc(item.id)}">📄 GCC Letter</button>`
          : '';
        const delBtn = item.can_delete
          ? `<button type="button" class="act-mini-btn act-del-btn" data-act-del="${esc(item.id)}">🗑️ Delete</button>`
          : '';
        return `
          <li class="my-activity-item">
            <div class="act-head">
              <strong>${esc(item.id)}</strong>
              <span class="act-status ${badgeCls}">${esc(badgeLbl)}</span>
            </div>
            <div class="act-meta">${esc(item.street)} · 👍 ${item.confirmations || 1} backing</div>
            <div class="act-notes">${esc(item.notes || '')}</div>
            ${rejectBox}
            <div class="act-actions">
              ${letterBtn}
              ${delBtn}
            </div>
          </li>
        `;
      }).join('');

      listEl.querySelectorAll('[data-act-letter]').forEach(btn => {
        btn.addEventListener('click', () => this.openGccLetterModal(btn.dataset.actLetter));
      });
      listEl.querySelectorAll('[data-act-del]').forEach(btn => {
        btn.addEventListener('click', () => this.deleteCitizenReport(btn.dataset.actDel));
      });
    } catch {
      listEl.innerHTML = `<li class="empty-msg">Could not load your activity right now.</li>`;
    }
  }

  async deleteCitizenReport(mhId) {
    if (!mhId || !this.citizenSession?.citizen_id) return;
    try {
      const resp = await fetch(`/api/manhole/${encodeURIComponent(mhId)}?citizen_id=${encodeURIComponent(this.citizenSession.citizen_id)}`, {
        method: 'DELETE',
      });
      const data = await resp.json();
      if (!resp.ok || data.status === 'error') {
        this.onToast?.(data.message || 'Unable to delete report');
        return;
      }
      this.onToast?.(`Removed report ${mhId}`);
      await this.mapCtrl.loadAdminOverlays();
      this.mapCtrl.fetchNearbyAssets(this.mapCtrl.userLocation.lat, this.mapCtrl.userLocation.lon, this.mapCtrl.radiusMeters);
      this.onDrainageOverride?.();
      await this.refreshMyActivity();
    } catch {
      this.onToast?.('Could not delete report right now');
    }
  }

  _initGccLetterModal() {
    this.gccBackdrop = document.getElementById('gcc-letter-backdrop');
    this.closeGccBtn = document.getElementById('btn-close-gcc-letter');
    this.copyGccBtn = document.getElementById('btn-copy-gcc-letter');
    this.emailGccLink = document.getElementById('btn-email-gcc-letter');
    this.gccTextarea = document.getElementById('gcc-letter-textarea');
    this.gccMetaEl = document.getElementById('gcc-letter-meta');

    this.closeGccBtn?.addEventListener('click', () => {
      if (this.gccBackdrop) this.gccBackdrop.hidden = true;
    });
    this.gccBackdrop?.addEventListener('click', e => {
      if (e.target === this.gccBackdrop) this.gccBackdrop.hidden = true;
    });
    this.copyGccBtn?.addEventListener('click', async () => {
      const txt = this.gccTextarea?.value || '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        this.onToast?.('Official GCC complaint letter copied to clipboard');
      } catch {
        this.gccTextarea?.select?.();
        document.execCommand?.('copy');
        this.onToast?.('Letter selected/copied');
      }
    });
  }

  async openGccLetterModal(mhId) {
    if (!mhId || !this.gccBackdrop) return;
    this.gccBackdrop.hidden = false;
    if (this.gccTextarea) this.gccTextarea.value = 'Preparing official GCC Stormwater Drainage letter...';

    try {
      const detail = await fetch(`/api/manholes/${encodeURIComponent(mhId)}`).then(r => r.json());
      const street = detail.street || 'Chennai Public Road';
      const lat = Number(detail.lat || 13.0418).toFixed(6);
      const lon = Number(detail.lon || 80.2341).toFixed(6);
      const wardTxt = detail.ward_id ? `Ward #${detail.ward_id} (${detail.zone_name || 'GCC Zone'})` : (detail.zone_name || 'Greater Chennai Corporation Zone Office');
      let depthCm = Number(detail.road_depth_cm ?? 0);
      if (!Number.isFinite(depthCm) || depthCm === 0) {
        try {
          const rd = await fetch(`/api/road-depth?lat=${lat}&lon=${lon}`).then(r => r.json());
          if (rd && Number.isFinite(Number(rd.depth_cm))) depthCm = Number(rd.depth_cm);
        } catch {}
      }
      const confs = Number(detail.confirmations || 1);
      const ts = detail.last_reported || new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

      if (this.gccMetaEl) {
        this.gccMetaEl.textContent = `${wardTxt} • ${confs} Citizen Confirmations`;
      }

      const subject = `Urgent Desilting Request: Community-Verified Blocked Drain ${mhId} (${street})`;
      const body = [
        `To,`,
        `The Executive Engineer / Assistant Engineer,`,
        `Stormwater Drainage Department (SWD),`,
        `Greater Chennai Corporation — ${wardTxt}.`,
        ``,
        `Subject: ${subject}`,
        ``,
        `Respected Sir/Madam,`,
        ``,
        `We, the residents verified through FloodForge Civic Telemetry, request urgent inspection and desilting/clearance of a community-verified stormwater drain blockage:`,
        ``,
        `• Manhole / Drain ID: ${mhId}`,
        `• Street / Location: ${street}`,
        `• GPS Coordinates: ${lat}, ${lon}`,
        `• Estimated Surface Flood Depth: ${depthCm.toFixed(1)} cm`,
        `• Citizen Confirmations: ${confs} verified residents`,
        `• Timestamp Reported: ${ts}`,
        `• Reported Issue: ${detail.report_notes || 'Stormwater inlet choked / waterlogging hazard'}`,
        ``,
        `Immediate clearance will prevent surface water stagnation along this corridor and keep emergency vehicle routes passable.`,
        ``,
        `Submitted via FloodForge Citizen Telemetry (${this.citizenSession?.citizen_name || 'Verified Citizen'})`,
      ].join('\n');

      if (this.gccTextarea) this.gccTextarea.value = body;
      if (this.emailGccLink) {
        this.emailGccLink.href = `mailto:swd@chennaicorporation.gov.in?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      }
    } catch {
      if (this.gccTextarea) this.gccTextarea.value = 'Unable to load drain telemetry for letter drafting.';
    }
  }
}
