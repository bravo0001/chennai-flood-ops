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
    this.auditSvBtn = document.getElementById('btn-audit-streetview');

    this.closeStreetBtn?.addEventListener('click', () => {
      this.streetCard.hidden = true;
      this.inspectedRoad = null;
      this.mapCtrl.clearSelectedRoad?.();
    });

    this.avoidStreetBtn?.addEventListener('click', () => {
      if (this.inspectedRoad) {
        this.routingCtrl.avoidStreet(this.inspectedRoad);
        this.streetCard.hidden = true;
        this.mapCtrl.clearSelectedRoad?.();
      }
    });

    this.reportStreetBtn?.addEventListener('click', () => {
      if (!this.inspectedRoad) return;
      this.openReportModal(null, {
        lat: this.inspectedRoad.lat,
        lon: this.inspectedRoad.lon,
        streetName: this.inspectedRoad.name,
      });
    });

    this.auditSvBtn?.addEventListener('click', () => {
      if (this.inspectedRoad && window.openFloodForgeStreetView) {
        window.openFloodForgeStreetView(this.inspectedRoad.lat, this.inspectedRoad.lon, this.inspectedRoad.name);
      }
    });

    this._initReportModal();
    this._initAuthModal();
    this._initRewardModal();
  }

  _initAuthModal() {
    this.authBackdrop = document.getElementById('citizen-auth-backdrop');
    this.closeAuthBtn = document.getElementById('btn-close-auth-modal');
    this.demoLoginBtn = document.getElementById('btn-demo-citizen-login');
    this.signInBtn = document.getElementById('btn-citizen-signin');
    this.logoutBtn = document.getElementById('btn-citizen-logout');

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

    this.logoutBtn?.addEventListener('click', () => {
      this.citizenSession = null;
      this.rewardsData = null;
      try {
        localStorage.removeItem('floodforge_citizen_session');
      } catch {}
      if (this.rewardBackdrop) this.rewardBackdrop.hidden = true;
      this._updateHeaderAuthPill();
      this.onToast?.('Signed out of Verified Citizen session');
    });
  }

  _requireCitizenAuth(onAuthed) {
    if (this.citizenSession?.citizen_id) {
      onAuthed?.();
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
      await this.refreshRewardsWallet(false);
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
    if (!this.citizenSession?.citizen_id) {
      this.rewardsPillLabel.textContent = 'Sign In to Earn';
      if (this.rewardsNotifyDot) this.rewardsNotifyDot.hidden = true;
      return;
    }
    const avail = Number(this.rewardsData?.citizen?.available_credits ?? 0);
    this.rewardsPillLabel.textContent = `✓ ${this.citizenSession.citizen_name} • ${avail} Credits`;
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
    this.rewardBackdrop = document.getElementById('civic-reward-backdrop');
    this.closeRewardBtn = document.getElementById('btn-close-reward-modal');
    this.walletCitizenBadge = document.getElementById('wallet-citizen-badge');
    this.walletPointsBadge = document.getElementById('wallet-points-badge');
    this.walletCountsMeta = document.getElementById('wallet-counts-meta');
    this.tabStoreBtn = document.getElementById('btn-tab-store');
    this.tabVouchersBtn = document.getElementById('btn-tab-vouchers');
    this.tabStorePanel = document.getElementById('tab-reward-store');
    this.tabVouchersPanel = document.getElementById('tab-reward-vouchers');
    this.walletVouchersList = document.getElementById('wallet-vouchers-list');
    this.walletPartnersList = document.getElementById('wallet-partners-list');
    this.walletLedgerList = document.getElementById('wallet-ledger-list');

    this.rewardsWalletBtn?.addEventListener('click', () => {
      if (!this._requireCitizenAuth(() => this.openRewardsWallet())) return;
      this.openRewardsWallet();
    });
    this.closeRewardBtn?.addEventListener('click', () => {
      if (this.rewardBackdrop) this.rewardBackdrop.hidden = true;
    });
    this.rewardBackdrop?.addEventListener('click', e => {
      if (e.target === this.rewardBackdrop) this.rewardBackdrop.hidden = true;
    });

    this.tabStoreBtn?.addEventListener('click', () => this.switchWalletTab('store'));
    this.tabVouchersBtn?.addEventListener('click', () => this.switchWalletTab('vouchers'));

    this._updateHeaderAuthPill();
    this.refreshRewardsWallet(false);
  }

  switchWalletTab(tab) {
    this.activeWalletTab = tab === 'vouchers' ? 'vouchers' : 'store';
    const isStore = this.activeWalletTab === 'store';
    this.tabStoreBtn?.classList.toggle('active', isStore);
    this.tabVouchersBtn?.classList.toggle('active', !isStore);
    this.tabStoreBtn?.setAttribute('aria-selected', String(isStore));
    this.tabVouchersBtn?.setAttribute('aria-selected', String(!isStore));
    if (this.tabStorePanel) this.tabStorePanel.hidden = !isStore;
    if (this.tabVouchersPanel) this.tabVouchersPanel.hidden = isStore;
  }

  _esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  _formatExpiry(expiresAtTs) {
    if (!expiresAtTs) return '72h validity';
    const secLeft = Math.max(0, Math.round(expiresAtTs - Date.now() / 1000));
    const hrs = Math.floor(secLeft / 3600);
    const mins = Math.floor((secLeft % 3600) / 60);
    return secLeft <= 0 ? 'Expired' : `Expires in ${hrs}h ${mins}m`;
  }

  async openRewardsWallet(tab = 'store') {
    if (!this._requireCitizenAuth(() => this.openRewardsWallet(tab))) return;
    this.switchWalletTab(tab);
    if (this.rewardBackdrop) this.rewardBackdrop.hidden = false;
    await this.refreshRewardsWallet(false);
  }

  async refreshRewardsWallet(openAfter = false) {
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
      this._renderRewardsWallet(data);
      if (openAfter && this.rewardBackdrop) {
        this.rewardBackdrop.hidden = false;
      }
    } catch {
      // Non-fatal if server busy
    }
  }

  _renderRewardsWallet(data) {
    const cit = data?.citizen || {};
    const avail = Number(cit.available_credits || 0);
    const pending = Number(cit.pending_credits || 0);

    this._updateHeaderAuthPill();
    if (this.walletCitizenBadge) {
      this.walletCitizenBadge.textContent = `✓ ${(cit.citizen_name || this.citizenSession?.citizen_name || 'CITIZEN').toUpperCase()} • VERIFIED CITIZEN`;
    }
    if (this.walletPointsBadge) this.walletPointsBadge.textContent = `Available: ${avail} Credits`;
    if (this.walletCountsMeta) this.walletCountsMeta.textContent = `Pending: ${pending} Credits`;

    const areaName = (this.mapCtrl.userLocation?.label || 'T. Nagar, Chennai').split(',')[0].trim();
    const subEl = document.getElementById('reward-zone-sub');
    if (subEl) subEl.textContent = `Redeem Civic Credits at verified partner shops within 2 km of ${areaName}:`;

    // Tab 1: 2 km Neighborhood Reward Store
    if (this.walletPartnersList) {
      const partners = data?.partners || [];
      this.walletPartnersList.innerHTML = partners.length
        ? partners.map(p => {
            const cost = Number(p.credit_cost || 50);
            const short = Math.max(0, cost - avail);
            const canAfford = avail >= cost;
            return `
              <li class="store-offer-card">
                <div class="store-offer-top">
                  <div>
                    <strong>${this._esc(p.offer_title)}</strong>
                    <small>${this._esc(p.shop_name)} · ${p.distance_km} km away</small>
                  </div>
                  <span class="credit-cost-pill mono">${cost} Credits</span>
                </div>
                <div class="store-terms">${this._esc(p.terms || '')}</div>
                <button type="button" class="btn-store-redeem" data-partner-redeem="${this._esc(p.id)}" ${canAfford ? '' : 'disabled'}>
                  ${canAfford ? `Redeem for ${cost} Credits` : `Need ${short} more credits`}
                </button>
              </li>
            `;
          }).join('')
        : `<li class="empty-msg">Move your 2 km zone into Central Chennai / T. Nagar to browse partner offers.</li>`;

      this.walletPartnersList.querySelectorAll('[data-partner-redeem]').forEach(btn => {
        btn.addEventListener('click', () => this.redeemStoreOffer(btn.dataset.partnerRedeem, btn));
      });
    }

    // Tab 2: My Named Vouchers & Credit Activity Ledger
    if (this.walletVouchersList) {
      const vouchers = data?.vouchers || [];
      if (!vouchers.length) {
        this.walletVouchersList.innerHTML = `<div class="empty-msg">No vouchers redeemed yet. Earn +50 Civic Credits per verified report and redeem in the 2 km Store.</div>`;
      } else {
        this.walletVouchersList.innerHTML = vouchers.slice(0, 8).map(v => {
          const st = (v.status || 'ACTIVE').toUpperCase();
          const code = v.voucher_code || '';
          const revealed = this.revealedVoucherCodes.has(code);
          const distLabel = v.distance_km != null ? `${v.distance_km} km away` : 'Within 2 km';
          const badgeCls = st === 'USED' ? 'redeemed' : 'unlocked';

          return `
            <div class="scratch-card is-${badgeCls}">
              <div class="sc-head">
                <div>
                  <div class="sc-shop">${this._esc(v.shop_name)} (${this._esc(distLabel)})</div>
                  <div class="sc-offer">${this._esc(v.offer_title)}</div>
                </div>
                <span class="sc-status-badge ${badgeCls}">${st}</span>
              </div>
              <div class="sc-meta">Issued to: <b>${this._esc(v.issued_to)} • Verified Citizen</b> · ${this._esc(v.terms || '')}</div>
              ${st === 'ACTIVE'
                ? `<div class="scratch-surface">
                    ${revealed
                      ? `<div class="scratch-revealed-body">
                          <div>
                            <div class="sc-code mono">${this._esc(code)}</div>
                            <div class="sc-expiry">${this._esc(this._formatExpiry(v.expires_at_ts))}</div>
                          </div>
                          <button type="button" class="text-link-btn" data-copy-code="${this._esc(code)}">Copy</button>
                        </div>
                        <div class="sc-actions" style="padding:7px 11px;border-top:1px solid rgba(180,83,9,0.18);">
                          <span class="sc-meta">Show at shop counter</span>
                          <button type="button" class="btn-redeem-shop" data-use-voucher="${this._esc(code)}">Show at Shop / Mark Used</button>
                        </div>`
                      : `<button type="button" class="scratch-cover-btn" data-reveal-code="${this._esc(code)}">✨ Tap to Reveal Voucher Code</button>`
                    }
                  </div>`
                : `<div class="sc-meta">Coupon <b class="mono">${this._esc(code)}</b> marked USED · ${this._esc(v.used_at || '')}</div>`
              }
            </div>
          `;
        }).join('');

        this.walletVouchersList.querySelectorAll('[data-reveal-code]').forEach(btn => {
          btn.addEventListener('click', () => {
            const c = btn.dataset.revealCode;
            if (!c) return;
            this.revealedVoucherCodes.add(c);
            try {
              localStorage.setItem('ff_revealed_vouchers', JSON.stringify(Array.from(this.revealedVoucherCodes)));
            } catch {}
            this._renderRewardsWallet(this.rewardsData);
          });
        });

        this.walletVouchersList.querySelectorAll('[data-copy-code]').forEach(btn => {
          btn.addEventListener('click', () => {
            const c = btn.dataset.copyCode;
            navigator.clipboard?.writeText(c).catch(() => {});
            this.onToast?.(`Voucher ${c} copied!`);
          });
        });

        this.walletVouchersList.querySelectorAll('[data-use-voucher]').forEach(btn => {
          btn.addEventListener('click', () => this.useVoucherAtShop(btn.dataset.useVoucher, btn));
        });
      }
    }

    if (this.walletLedgerList) {
      const ledger = data?.ledger || [];
      this.walletLedgerList.innerHTML = ledger.length
        ? ledger.slice(0, 8).map(e => {
            const isCred = e.status === 'CREDITED';
            return `
              <li class="ledger-item">
                <div>
                  <b>${this._esc(e.manhole_id)}</b> · ${this._esc(e.street || 'Chennai Street')}
                  <small>${isCred ? `Verified & Credited · ${this._esc(e.credited_at || '')}` : `Pending Municipal Verification · ${this._esc(e.created_at || '')}`}</small>
                </div>
                <span class="ledger-pts mono ${isCred ? 'credited' : 'pending'}">+${e.credits} ${isCred ? 'Credited' : 'Pending'}</span>
              </li>
            `;
          }).join('')
        : `<li class="empty-msg">Report an on-site blocked drain with live camera proof to earn +50 Civic Credits.</li>`;
    }
  }

  async redeemStoreOffer(partnerId, btnEl) {
    if (!this._requireCitizenAuth(() => this.redeemStoreOffer(partnerId))) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Redeeming...';
    }
    const u = this.mapCtrl.userLocation || { lat: 13.0418, lon: 80.2341 };
    try {
      const resp = await fetch('/api/rewards/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          citizen_id: this.citizenSession.citizen_id,
          citizen_name: this.citizenSession.citizen_name,
          partner_id: partnerId,
          lat: u.lat,
          lon: u.lon,
        }),
      });
      const res = await resp.json();
      if (!resp.ok) {
        this.onToast?.(res.message || 'Unable to redeem offer');
        await this.refreshRewardsWallet(false);
        return;
      }
      if (res.voucher?.voucher_code) {
        this.revealedVoucherCodes.add(res.voucher.voucher_code);
        try {
          localStorage.setItem('ff_revealed_vouchers', JSON.stringify(Array.from(this.revealedVoucherCodes)));
        } catch {}
      }
      this.onToast?.(res.message || '2 km Partner Coupon issued!');
      this.switchWalletTab('vouchers');
      await this.refreshRewardsWallet(false);
    } catch {
      this.onToast?.('Failed to redeem offer');
      await this.refreshRewardsWallet(false);
    }
  }

  async useVoucherAtShop(code, btnEl) {
    if (!code) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Confirming...';
    }
    try {
      const resp = await fetch('/api/rewards/use-voucher', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voucher_code: code,
          citizen_id: this.citizenSession?.citizen_id || null,
        }),
      });
      const res = await resp.json();
      if (!resp.ok) {
        this.onToast?.(res.message || 'Could not mark voucher used');
        await this.refreshRewardsWallet(false);
        return;
      }
      this.onToast?.(res.message || `Coupon ${code} marked USED at shop`);
      await this.refreshRewardsWallet(false);
    } catch {
      this.onToast?.('Failed to mark coupon used');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Show at Shop / Mark Used';
      }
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

  updateStreetAudit(info, openCard = false, fromRefresh = false) {
    if (!openCard) return;
    if (fromRefresh && this.streetCard?.hidden) return;
    this.inspectedRoad = info;
    if (this.streetCard) this.streetCard.hidden = false;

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

    if (this.auditSvBtn) {
      this.auditSvBtn.hidden = !(Number.isFinite(info.lat) && Number.isFinite(info.lon));
    }
  }

  _showCivicRewardCard() {
    this.refreshRewardsWallet(true);
  }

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

      if (resJson.reward_unlocked) {
        this.onToast?.('+50 Civic Credits awarded! Open 2 km Reward Store to redeem.');
        this.switchWalletTab('store');
        await this.refreshRewardsWallet(true);
      } else {
        this.onToast?.('Alert shared with GCC! +50 Civic Credits (Pending Verification).');
        await this.refreshRewardsWallet(false);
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
