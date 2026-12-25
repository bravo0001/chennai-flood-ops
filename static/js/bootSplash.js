(function () {
  var isEmbed = false;
  try {
    isEmbed = new URLSearchParams(window.location.search).get('embed') === '1';
  } catch (e) {}
  if (isEmbed) {
    document.documentElement.classList.add('ff-embedded');
  }

  window.addEventListener('message', function (ev) {
    if (ev && ev.data && ev.data.type === 'ff-theme' && ev.data.theme) {
      document.documentElement.dataset.theme = ev.data.theme;
    }
  });

  window.__ffSplashBusy = !isEmbed;
  var splash = document.getElementById('ff-boot-splash');
  if (isEmbed && splash) {
    splash.hidden = true;
    splash.classList.add('ff-boot-done');
  }
  var minDisplayMs = Number((splash && splash.dataset.splashMin) || 650);
  var startedAt = Date.now();
  var hideQueued = false;

  function syncSteps(c) {
    var steps = document.querySelectorAll('#ff-boot-steps .ff-boot-step');
    if (!steps.length) return;
    var active = c >= 75 ? 3 : (c >= 45 ? 2 : 1);
    steps.forEach(function (el, i) {
      var n = i + 1;
      el.classList.toggle('is-done', n < active || c >= 100);
      el.classList.toggle('is-active', n === active && c < 100);
    });
  }

  window.FloodForgeBootSplash = {
    setProgress: function (p, m) {
      var b = document.getElementById('ff-boot-bar');
      var s = document.getElementById('ff-boot-stage');
      var t = document.getElementById('ff-boot-pct');
      var c = Math.max(0, Math.min(100, Math.round(p)));
      if (b) b.style.width = c + '%';
      if (s && m) s.textContent = m;
      if (t) t.textContent = c + '%';
      syncSteps(c);
    },
    hide: function () {
      var e = document.getElementById('ff-boot-splash');
      if (!e || e.hidden || hideQueued) return;
      hideQueued = true;
      this.setProgress(100, 'Ready');
      var wait = Math.max(0, minDisplayMs - (Date.now() - startedAt));
      setTimeout(function () {
        var exitMs = 450;
        var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        var flyer = null;
        var dstLogo = null;
        if (!reduced) {
          var srcLogo = e.querySelector('.ff-boot-logo');
          dstLogo = document.querySelector('.brand-logo');
          if (srcLogo && dstLogo && typeof srcLogo.animate === 'function') {
            var sr = srcLogo.getBoundingClientRect();
            var dr = dstLogo.getBoundingClientRect();
            if (sr.width && dr.width) {
              flyer = srcLogo.cloneNode(true);
              flyer.className = '';
              flyer.style.cssText =
                'position:fixed;left:' + sr.left + 'px;top:' + sr.top + 'px;width:' + sr.width +
                'px;height:' + sr.height + 'px;border-radius:10px;object-fit:cover;z-index:12050;' +
                'pointer-events:none;margin:0;will-change:transform,opacity;box-shadow:0 8px 22px rgba(29,78,216,.24),0 0 0 2px #FFF;transform-origin:center center;';
              srcLogo.style.opacity = '0';
              dstLogo.style.opacity = '0';
              document.body.appendChild(flyer);
              var dx = (dr.left + dr.width / 2) - (sr.left + sr.width / 2);
              var dy = (dr.top + dr.height / 2) - (sr.top + sr.height / 2);
              var sc = dr.width / sr.width;
              var midX = dx * 0.45 - 18;
              var midY = dy * 0.56 - 14;
              flyer.animate(
                [
                  { transform: 'translate3d(0,0,0) scale(1)' },
                  { transform: 'translate3d(' + midX + 'px,' + midY + 'px,0) scale(' + (1 + (sc - 1) * 0.38) + ')', offset: 0.48 },
                  { transform: 'translate3d(' + dx + 'px,' + dy + 'px,0) scale(' + sc + ')' },
                ],
                { duration: 440, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'forwards' }
              );
            }
          }
        }
        e.classList.add('ff-boot-done');
        setTimeout(function () {
          window.__ffSplashBusy = false;
          if (dstLogo) dstLogo.style.opacity = '';
          if (flyer && flyer.parentNode) flyer.parentNode.removeChild(flyer);
          e.hidden = true;
          window.dispatchEvent(new Event('ff:boot-ready'));
        }, exitMs);
      }, wait);
    },
  };

  if (isEmbed) {
    window.FloodForgeBootSplash.hide = function () {
      window.__ffSplashBusy = false;
      var e = document.getElementById('ff-boot-splash');
      if (e) e.hidden = true;
      window.dispatchEvent(new Event('ff:boot-ready'));
    };
  } else {
    window.FloodForgeBootSplash.setProgress(24, 'Initializing FloodForge workspace...');
    setTimeout(function () {
      var e = document.getElementById('ff-boot-splash');
      if (e && !e.hidden) window.FloodForgeBootSplash.hide();
    }, 12000);
  }
})();
