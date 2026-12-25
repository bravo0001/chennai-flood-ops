(() => {
  'use strict';

  const savedTheme = localStorage.getItem('floodforge-theme') === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', savedTheme);
  document.getElementById('rw-theme-btn')?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('floodforge-theme', next);
  });

  const params = new URLSearchParams(window.location.search);
  const lat = Number(params.get('lat')) || 13.0418;
  const lon = Number(params.get('lon')) || 80.2341;
  const area = (params.get('area') || 'T. Nagar').split(',')[0].trim();
  const zoneEl = document.getElementById('rw-zone-label');
  if (zoneEl) zoneEl.textContent = `${area} · 2 km Zone`;

  let session = null;
  try {
    session = JSON.parse(localStorage.getItem('floodforge_citizen_session') || 'null');
  } catch {}
  let revealedCodes = new Set();
  try {
    revealedCodes = new Set(JSON.parse(localStorage.getItem('ff_revealed_vouchers') || '[]'));
  } catch {}

  let storeData = null;
  let activeCat = 'ALL';
  let pendingAction = null;
  let toastTimer = null;

  function toast(msg) {
    const el = document.getElementById('rw-toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
  }

  function esc(v) {
    return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function savingsBadge(title) {
    const t = String(title || '');
    const m = t.match(/(\d+%\s*Off|₹\s*\d+\s*Off)/i);
    if (m) return m[1].toUpperCase();
    return /free/i.test(t) ? 'FREE GIFT' : 'LOCAL DEAL';
  }

  function expiryText(ts) {
    if (!ts) return '72h left';
    const s = Math.max(0, Math.round(ts - Date.now() / 1000));
    const h = Math.floor(s / 3600);
    return s <= 0 ? 'Expired' : `${h}h left`;
  }

  function categoryArtworkSvg(cat) {
    const c = String(cat || '').toLowerCase();
    if (c.includes('food')) {
      return `<svg viewBox="0 0 280 112" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="gFood" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FEF3C7"/><stop offset="100%" stop-color="#FDE68A"/></linearGradient></defs>
        <rect width="280" height="112" fill="url(#gFood)"/>
        <circle cx="235" cy="90" r="46" fill="rgba(255,255,255,0.45)"/>
        <g transform="translate(96,24)">
          <path d="M18,22 L66,22 L60,60 C59,66 25,66 24,60 Z" fill="#92400E"/>
          <rect x="14" y="18" width="56" height="8" rx="4" fill="#B45309"/>
          <path d="M64,28 C76,28 76,48 62,48" fill="none" stroke="#92400E" stroke-width="5" stroke-linecap="round"/>
          <path d="M30,10 Q27,2 33,-2 M44,10 Q41,2 47,-2 M56,10 Q53,2 59,-2" fill="none" stroke="#D97706" stroke-width="2.5" stroke-linecap="round"/>
        </g>
      </svg>`;
    }
    if (c.includes('pharm')) {
      return `<svg viewBox="0 0 280 112" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="gPh" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#DBEAFE"/><stop offset="100%" stop-color="#BFDBFE"/></linearGradient></defs>
        <rect width="280" height="112" fill="url(#gPh)"/>
        <circle cx="46" cy="24" r="38" fill="rgba(255,255,255,0.45)"/>
        <g transform="translate(106,20)">
          <rect x="8" y="8" width="52" height="58" rx="14" fill="#FFFFFF" stroke="#60A5FA" stroke-width="2"/>
          <path d="M34,23 L34,51 M20,37 L48,37" stroke="#1D4ED8" stroke-width="7" stroke-linecap="round"/>
        </g>
      </svg>`;
    }
    if (c.includes('rain')) {
      return `<svg viewBox="0 0 280 112" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="gRn" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#E0F2FE"/><stop offset="100%" stop-color="#BAE6FD"/></linearGradient></defs>
        <rect width="280" height="112" fill="url(#gRn)"/>
        <g transform="translate(96,18)">
          <path d="M12,42 C12,18 76,18 76,42 Z" fill="#0284C7"/>
          <path d="M44,18 L44,68 C44,75 34,75 34,68" fill="none" stroke="#0F172A" stroke-width="3.5" stroke-linecap="round"/>
          <circle cx="18" cy="14" r="3" fill="#0284C7"/><circle cx="72" cy="16" r="3" fill="#0284C7"/>
        </g>
      </svg>`;
    }
    return `<svg viewBox="0 0 280 112" preserveAspectRatio="xMidYMid slice">
      <defs><linearGradient id="gGr" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#D1FAE5"/><stop offset="100%" stop-color="#A7F3D0"/></linearGradient></defs>
      <rect width="280" height="112" fill="url(#gGr)"/>
      <circle cx="228" cy="26" r="42" fill="rgba(255,255,255,0.42)"/>
      <g transform="translate(102,22)">
        <path d="M12,24 L64,24 L56,64 L20,64 Z" fill="#047857"/>
        <path d="M24,24 C24,10 52,10 52,24" fill="none" stroke="#065F46" stroke-width="4" stroke-linecap="round"/>
        <circle cx="38" cy="44" r="9" fill="#FFFFFF"/>
      </g>
    </svg>`;
  }

  function barcodeSvg() {
    return `<svg class="rw-barcode-svg" viewBox="0 0 74 26" aria-hidden="true">
      <rect x="0" y="0" width="3" height="26" fill="#0F172A"/><rect x="5" y="0" width="1.5" height="26" fill="#0F172A"/>
      <rect x="9" y="0" width="4" height="26" fill="#0F172A"/><rect x="16" y="0" width="2" height="26" fill="#0F172A"/>
      <rect x="20" y="0" width="1.5" height="26" fill="#0F172A"/><rect x="24" y="0" width="5" height="26" fill="#0F172A"/>
      <rect x="32" y="0" width="2" height="26" fill="#0F172A"/><rect x="37" y="0" width="3.5" height="26" fill="#0F172A"/>
      <rect x="43" y="0" width="1.5" height="26" fill="#0F172A"/><rect x="47" y="0" width="4" height="26" fill="#0F172A"/>
      <rect x="54" y="0" width="2" height="26" fill="#0F172A"/><rect x="59" y="0" width="3" height="26" fill="#0F172A"/>
      <rect x="65" y="0" width="2" height="26" fill="#0F172A"/><rect x="69" y="0" width="4" height="26" fill="#0F172A"/>
    </svg>`;
  }

  function updateAuthUI() {
    const lbl = document.getElementById('rw-auth-label');
    const out = document.getElementById('rw-logout-btn');
    const avail = Number(storeData?.citizen?.available_credits || 0);
    if (session?.citizen_id) {
      if (lbl) lbl.textContent = `${session.citizen_name} · ${avail} Credits`;
      if (out) out.hidden = false;
    } else {
      if (lbl) lbl.textContent = 'Sign In to Claim';
      if (out) out.hidden = true;
    }
  }

  function render() {
    const cit = storeData?.citizen || {};
    const avail = Number(cit.available_credits || 0);
    const pending = Number(cit.pending_credits || 0);
    const partners = storeData?.partners || [];
    const vouchers = storeData?.vouchers || [];
    const ledger = storeData?.ledger || [];
    const activeCount = vouchers.filter(v => (v.status || 'ACTIVE').toUpperCase() === 'ACTIVE').length;

    updateAuthUI();
    document.getElementById('rw-avail-credits').textContent = String(avail);
    document.getElementById('rw-pending-credits').textContent = String(pending);
    document.getElementById('rw-active-coupons').textContent = String(activeCount);
    document.getElementById('rw-count-deals').textContent = String(partners.length);
    document.getElementById('rw-count-coupons').textContent = String(vouchers.length);

    const grid = document.getElementById('rw-deals-grid');
    const filtered = activeCat === 'ALL'
      ? partners
      : partners.filter(p => String(p.category || '').toLowerCase() === activeCat.toLowerCase());

    grid.innerHTML = filtered.length
      ? filtered.map(p => {
          const cost = Number(p.credit_cost || 50);
          const canClaim = !session?.citizen_id || avail >= cost;
          const btnTxt = !session?.citizen_id ? 'Sign In & Claim' : (avail >= cost ? 'Claim' : `Need ${cost - avail}`);
          return `
            <article class="rw-deal-card" title="${esc(p.terms || '')}">
              <div class="rw-deal-art">
                ${categoryArtworkSvg(p.category)}
                <span class="rw-dist-badge">📍 ${p.distance_km} km</span>
                <span class="rw-deal-pill">${esc(savingsBadge(p.offer_title))}</span>
              </div>
              <div class="rw-deal-content">
                <div class="rw-deal-shop">${esc(p.shop_name)}</div>
                <div class="rw-deal-title">${esc(p.offer_title)}</div>
                <div class="rw-deal-footer">
                  <span class="rw-credit-price mono">🪙 ${cost}</span>
                  <button type="button" class="rw-claim-btn" data-claim-id="${esc(p.id)}" ${canClaim ? '' : 'disabled'}>${btnTxt}</button>
                </div>
              </div>
            </article>
          `;
        }).join('')
      : `<div class="rw-empty">No offers in this category within 2 km.</div>`;

    grid.querySelectorAll('[data-claim-id]').forEach(btn => {
      btn.addEventListener('click', () => claimDeal(btn.dataset.claimId, btn));
    });

    const tGrid = document.getElementById('rw-tickets-grid');
    tGrid.innerHTML = vouchers.length
      ? vouchers.slice(0, 12).map(v => {
          const st = (v.status || 'ACTIVE').toUpperCase();
          const code = v.voucher_code || '';
          const revealed = revealedCodes.has(code);
          return `
            <article class="rw-ticket ${st === 'USED' ? 'is-used' : ''}">
              <div class="rw-ticket-stub">
                <span class="rw-stub-val">${esc(savingsBadge(v.offer_title))}</span>
                <span class="rw-stub-cat">${esc(v.category || 'Offer')}</span>
              </div>
              <div class="rw-ticket-body">
                <div class="rw-ticket-top">
                  <div>
                    <strong>${esc(v.shop_name)}</strong>
                    <small>${esc(v.offer_title)} · ${v.distance_km ?? '--'} km</small>
                  </div>
                  <span class="rw-status-pill ${st === 'USED' ? 'used' : ''}">${st}</span>
                </div>
                ${st === 'ACTIVE'
                  ? (revealed
                      ? `<div class="rw-barcode-box">
                          ${barcodeSvg()}
                          <div>
                            <div class="rw-code-txt mono">${esc(code)}</div>
                            <div class="rw-exp-txt">${esc(expiryText(v.expires_at_ts))}</div>
                          </div>
                          <div class="rw-ticket-btns">
                            <button type="button" class="rw-btn-sm" data-copy="${esc(code)}">Copy</button>
                            <button type="button" class="rw-btn-sm primary" data-use="${esc(code)}">Use</button>
                          </div>
                        </div>`
                      : `<button type="button" class="rw-reveal-btn" data-reveal="${esc(code)}">🔓 Reveal Coupon</button>`
                    )
                  : `<div class="rw-muted mono">${esc(code)} · Redeemed ${esc(v.used_at || '')}</div>`
                }
              </div>
            </article>
          `;
        }).join('')
      : `<div class="rw-empty">No coupons claimed yet. Pick a deal in Nearby Deals!</div>`;

    tGrid.querySelectorAll('[data-reveal]').forEach(b => b.addEventListener('click', () => {
      revealedCodes.add(b.dataset.reveal);
      try { localStorage.setItem('ff_revealed_vouchers', JSON.stringify(Array.from(revealedCodes))); } catch {}
      render();
    }));
    tGrid.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => {
      navigator.clipboard?.writeText(b.dataset.copy).catch(() => {});
      toast(`Copied ${b.dataset.copy}`);
    }));
    tGrid.querySelectorAll('[data-use]').forEach(b => b.addEventListener('click', () => markUsed(b.dataset.use, b)));

    const lEl = document.getElementById('rw-ledger-list');
    lEl.innerHTML = ledger.length
      ? ledger.slice(0, 8).map(item => {
          const ok = item.status === 'CREDITED';
          return `
            <li class="rw-ledger-row">
              <span><b>${esc(item.manhole_id)}</b> · ${esc(item.street || 'Chennai')}</span>
              <span class="rw-pts-pill mono ${ok ? '' : 'pending'}">+${item.credits}</span>
            </li>
          `;
        }).join('')
      : `<li class="rw-ledger-row"><span class="rw-muted">No verified drain reports yet.</span><span class="rw-pts-pill mono">+50 / report</span></li>`;
  }

  async function refreshStore() {
    const qs = new URLSearchParams({
      lat: lat.toFixed(5),
      lon: lon.toFixed(5),
      citizen_id: session?.citizen_id || '',
      citizen_name: session?.citizen_name || '',
    });
    try {
      storeData = await fetch(`/api/rewards/store?${qs.toString()}`).then(r => r.json());
      render();
    } finally {
      window.FloodForgeBootSplash?.hide();
    }
  }

  function switchTab(name) {
    const isStore = name !== 'coupons';
    document.getElementById('rw-tab-store').classList.toggle('active', isStore);
    document.getElementById('rw-tab-coupons').classList.toggle('active', !isStore);
    document.getElementById('rw-panel-store').hidden = !isStore;
    document.getElementById('rw-panel-coupons').hidden = isStore;
    document.getElementById('rw-cat-filters').hidden = !isStore;
  }

  async function claimDeal(partnerId, btn) {
    if (!session?.citizen_id) {
      pendingAction = () => claimDeal(partnerId);
      document.getElementById('rw-auth-backdrop').hidden = false;
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '...'; }
    const resp = await fetch('/api/rewards/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        citizen_id: session.citizen_id,
        citizen_name: session.citizen_name,
        partner_id: partnerId,
        lat,
        lon,
      }),
    });
    const res = await resp.json();
    if (!resp.ok || res.status !== 'success') {
      toast(res.message || 'Unable to claim');
      render();
      return;
    }
    if (res.voucher?.voucher_code) revealedCodes.add(res.voucher.voucher_code);
    await refreshStore();
    switchTab('coupons');
    toast(`Claimed ${res.voucher?.voucher_code}!`);
  }

  async function markUsed(code, btn) {
    if (btn) { btn.disabled = true; btn.textContent = '...'; }
    const res = await fetch('/api/rewards/use-voucher', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voucher_code: code, citizen_id: session?.citizen_id || '' }),
    }).then(r => r.json());
    if (res.status === 'success') {
      await refreshStore();
      toast(`Marked ${code} USED`);
    } else {
      toast(res.message || 'Failed');
      render();
    }
  }

  async function signIn({ citizenId, citizenName, mobile, otp = '2026' }) {
    const resp = await fetch('/api/citizen/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ citizen_id: citizenId || null, citizen_name: citizenName, mobile: mobile || '', otp_code: otp }),
    });
    const data = await resp.json();
    if (!resp.ok || data.status !== 'success') { toast(data.message || 'Sign in failed'); return; }
    session = { citizen_id: data.citizen.citizen_id, citizen_name: data.citizen.citizen_name, mobile: data.citizen.mobile || '', verified: true };
    localStorage.setItem('floodforge_citizen_session', JSON.stringify(session));
    document.getElementById('rw-auth-backdrop').hidden = true;
    await refreshStore();
    toast(`Signed in as ${session.citizen_name}`);
    const fn = pendingAction;
    pendingAction = null;
    if (fn) fn();
  }

  document.getElementById('rw-tab-store').addEventListener('click', () => switchTab('store'));
  document.getElementById('rw-tab-coupons').addEventListener('click', () => switchTab('coupons'));
  document.getElementById('rw-cat-filters').addEventListener('click', e => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    activeCat = b.dataset.cat || 'ALL';
    document.querySelectorAll('#rw-cat-filters .rw-cat').forEach(x => x.classList.toggle('active', x === b));
    render();
  });

  document.getElementById('rw-auth-pill').addEventListener('click', () => {
    if (session?.citizen_id) switchTab('coupons');
    else document.getElementById('rw-auth-backdrop').hidden = false;
  });
  document.getElementById('rw-close-auth').addEventListener('click', () => { document.getElementById('rw-auth-backdrop').hidden = true; });
  document.getElementById('rw-logout-btn').addEventListener('click', () => {
    session = null;
    localStorage.removeItem('floodforge_citizen_session');
    refreshStore();
    toast('Signed out');
  });
  document.getElementById('rw-demo-login').addEventListener('click', () => signIn({ citizenId: 'CIT-ARJUN-2026', citizenName: 'Arjun K.', mobile: '+91 98401 20260', otp: '2026' }));
  document.getElementById('rw-otp-login').addEventListener('click', () => {
    const n = document.getElementById('rw-auth-name').value.trim();
    const m = document.getElementById('rw-auth-mobile').value.trim();
    const o = document.getElementById('rw-auth-otp').value.trim();
    if (!n) return toast('Enter your name');
    signIn({ citizenId: '', citizenName: n, mobile: m, otp: o });
  });

  refreshStore();
})();
