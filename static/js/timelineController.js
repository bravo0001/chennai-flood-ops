export class TimelineController {
  constructor({ mapController, onHorizonApply, onNowcastUpdate }) {
    this.mapCtrl = mapController;
    this.onHorizonApply = onHorizonApply;
    this.onNowcastUpdate = onNowcastUpdate;

    // Plain-language 0-3 hour Citizen forecast horizons
    this.horizons = [0, 30, 60, 120, 180];
    this.labels = ['Right Now', 'In 30m', 'In 1 hr', 'In 2 hrs', 'In 3 hrs'];
    this.stepIdx = 0;
    this.playTimer = null;
    this.nowcastAbort = null;
    this.latestNowcast = null;
    this.cityCoords = {
      chennai: { lat: 13.0418, lon: 80.2341, zoom: 13, label: 'Chennai' },
      indore: { lat: 22.7196, lon: 75.8577, zoom: 12, label: 'Indore' },
    };
  }

  init() {
    this.slider = document.getElementById('timeline-slider');
    this.playBtn = document.getElementById('btn-timeline-play');
    this.labelEl = document.getElementById('timeline-active-label');
    this.rainBadge = document.getElementById('timeline-rain-badge');
    this.citySelect = document.getElementById('select-city');

    this.slider.addEventListener('input', () => {
      this.stopPlayback();
      this.setStepIndex(parseInt(this.slider.value, 10));
    });

    this.playBtn.addEventListener('click', () => {
      if (this.playTimer) this.stopPlayback();
      else this.startPlayback();
    });

    document.querySelectorAll('.timeline-tick').forEach(btn => {
      btn.addEventListener('click', () => {
        this.stopPlayback();
        this.setStepIndex(parseInt(btn.dataset.stepIdx, 10));
      });
    });

    this.citySelect.addEventListener('change', () => {
      const val = this.citySelect.value;
      const preset = this.cityCoords[val];
      if (preset) {
        this.mapCtrl.map.flyTo([preset.lat, preset.lon], preset.zoom, { duration: 0.7 });
        this.fetchNowcast(preset.lat, preset.lon);
      }
    });

    this.fetchNowcast(13.0827, 80.2707);
    setInterval(() => {
      const c = this.mapCtrl.map.getCenter();
      this.fetchNowcast(c.lat, c.lng);
    }, 180000);
  }

  async fetchNowcast(lat, lon) {
    if (this.nowcastAbort) this.nowcastAbort.abort();
    this.nowcastAbort = new AbortController();
    try {
      const res = await fetch(`/api/nowcast?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`, {
        signal: this.nowcastAbort.signal,
      });
      if (!res.ok) return;
      this.latestNowcast = await res.json();
      this.renderStepOverlay();
      if (this.onNowcastUpdate) this.onNowcastUpdate(this.latestNowcast);
    } catch (err) {
      if (err.name !== 'AbortError') console.error('Forecast fetch error:', err);
    }
  }

  setStepIndex(idx) {
    this.stepIdx = Math.max(0, Math.min(this.horizons.length - 1, idx));
    this.slider.value = String(this.stepIdx);
    const horizon = this.horizons[this.stepIdx];
    this.labelEl.textContent = this.labels[this.stepIdx] || 'Right Now';

    document.querySelectorAll('.timeline-tick').forEach(b => {
      b.classList.toggle('active', parseInt(b.dataset.stepIdx, 10) === this.stepIdx);
    });

    const estRain = this.renderStepOverlay();
    if (this.onHorizonApply) this.onHorizonApply(horizon, estRain);
  }

  startPlayback() {
    this.playBtn.textContent = '⏸ Pause';
    this.playBtn.classList.add('playing');
    this.playTimer = setInterval(() => {
      const next = (this.stepIdx + 1) % this.horizons.length;
      this.setStepIndex(next);
    }, 1500);
  }

  stopPlayback() {
    if (this.playTimer) {
      clearInterval(this.playTimer);
      this.playTimer = null;
    }
    this.playBtn.textContent = '▶ Play';
    this.playBtn.classList.remove('playing');
  }

  _describeRain(rainMmHr) {
    if (rainMmHr >= 35) return 'Heavy Rain';
    if (rainMmHr >= 12) return 'Moderate Rain';
    if (rainMmHr >= 1.5) return 'Light Rain';
    return 'Clear & Dry';
  }

  renderStepOverlay() {
    const grp = this.mapCtrl.layers.nowcast;
    if (!this.latestNowcast) return null;

    const horizon = this.horizons[this.stepIdx];
    const originCells = this.latestNowcast.active_cells || [];
    const trajSteps = this.latestNowcast.trajectory || [];

    let cellsToDraw = originCells;
    let estRain = this.latestNowcast.summary?.current_rain_mm_hr ?? 0.0;

    if (horizon > 0) {
      const match = trajSteps.find(s => s.horizon_min === horizon);
      if (match) {
        cellsToDraw = match.projected_cells || originCells;
        estRain = match.est_rain_mm_hr;
      }
    }

    if (this.rainBadge) {
      this.rainBadge.textContent = this._describeRain(Number(estRain));
    }

    if (!this.mapCtrl.map.hasLayer(grp)) return estRain;

    if (this.mapCtrl.cloudLayer) {
      this.mapCtrl.cloudLayer.setNowcastData(this.latestNowcast, this.mapCtrl.userLocation);
      this.mapCtrl.cloudLayer.setHorizonMinutes(horizon);
    }

    return estRain;
  }
}
