/**
 * Shared On-Site Live Camera Capture, 50m Haversine Geofence & Canvas Watermarker.
 * Exposes window.FloodForgeCameraProof for both Citizen Map and Admin Panel.
 */
(function (global) {
  'use strict';

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000.0;
    const phi1 = (Number(lat1) * Math.PI) / 180;
    const phi2 = (Number(lat2) * Math.PI) / 180;
    const dPhi = phi2 - phi1;
    const dLon = ((Number(lon2) - Number(lon1)) * Math.PI) / 180;
    const a =
      Math.sin(dPhi * 0.5) * Math.sin(dPhi * 0.5) +
      Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLon * 0.5) * Math.sin(dLon * 0.5);
    return 2.0 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function formatIstTimestamp() {
    try {
      return (
        new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }).format(new Date()) + ' IST'
      );
    } catch {
      return new Date().toLocaleString() + ' IST';
    }
  }

  function stopStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    stream.getTracks().forEach(t => {
      try {
        t.stop();
      } catch {
        /* ignore */
      }
    });
  }

  function stampWatermark(sourceEl, srcWidth, srcHeight, meta) {
    const maxW = 720;
    const w = srcWidth > maxW ? maxW : Math.max(320, srcWidth || 640);
    const ratio = (srcHeight || 480) / Math.max(1, srcWidth || 640);
    const h = Math.max(200, Math.round(w * ratio));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(sourceEl, 0, 0, w, h);

    // Subtle bottom forensic metadata bar (IST, GPS, Manhole ID, Distance)
    const barH = 30;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
    ctx.fillRect(0, h - barH, w, barH);
    ctx.fillStyle = '#F8FAFC';
    ctx.font = '600 11px "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';

    const distText = Number.isFinite(meta.distanceM) ? `${Math.round(meta.distanceM)}m` : '--m';
    const latTxt = Number.isFinite(meta.lat) ? meta.lat.toFixed(5) : '--';
    const lonTxt = Number.isFinite(meta.lon) ? meta.lon.toFixed(5) : '--';
    const line = `${formatIstTimestamp()} • ${latTxt}, ${lonTxt} • ${meta.mhId || 'GCC-MH'} • Distance: ${distText}`;
    ctx.fillText(line, 10, h - barH / 2, w - 20);

    return canvas.toDataURL('image/jpeg', 0.78);
  }

  async function startLiveCamera({ videoEl, fallbackWrapEl, statusEl, onFallbackImage }) {
    if (fallbackWrapEl) {
      fallbackWrapEl.innerHTML = '';
      fallbackWrapEl.hidden = true;
    }

    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
          audio: false,
        });
        if (videoEl) {
          videoEl.setAttribute('playsinline', '');
          videoEl.setAttribute('webkit-playsinline', '');
          videoEl.muted = true;
          videoEl.srcObject = stream;
          videoEl.hidden = false;
          await videoEl.play().catch(() => {});
        }
        if (statusEl) statusEl.textContent = 'Live camera ready — align drain in frame';
        return { stream, mode: 'live_camera' };
      } catch {
        /* Fall through cleanly to environment camera capture fallback */
      }
    }

    if (videoEl) videoEl.hidden = true;
    if (statusEl) statusEl.textContent = 'Tap below to open your device camera and capture the drain';

    if (fallbackWrapEl) {
      fallbackWrapEl.hidden = false;
      const label = document.createElement('label');
      label.className = 'cam-fallback-btn';
      label.textContent = '📷 Open Phone Camera';
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*';
      inp.capture = 'environment';
      inp.setAttribute('capture', 'environment');
      inp.className = 'cam-fallback-input';
      inp.addEventListener('change', () => {
        const file = inp.files && inp.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = ev => {
          const img = new Image();
          img.onload = () => onFallbackImage && onFallbackImage(img);
          img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
      });
      label.appendChild(inp);
      fallbackWrapEl.appendChild(label);
    }

    return { stream: null, mode: 'camera_capture' };
  }

  global.FloodForgeCameraProof = {
    haversineMeters,
    formatIstTimestamp,
    stopStream,
    stampWatermark,
    startLiveCamera,
  };
})(window);
