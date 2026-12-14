(function () {
  var root = document.getElementById('lunch-punch');
  if (!root) return;
  var API = 'https://trading-ohlcv.sasipudi.workers.dev/lunch';
  var WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var view = null;
  var cursor = null;

  function ist(ms) {
    var t = new Date((Number(ms) || Date.now()) + 330 * 60 * 1000);
    var y = t.getUTCFullYear();
    var m = t.getUTCMonth() + 1;
    var d = t.getUTCDate();
    var hh = t.getUTCHours();
    var mm = t.getUTCMinutes();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return { y: y, m: m, d: d, hh: hh, mm: mm, key: y + '-' + pad(m) + '-' + pad(d), wd: t.getUTCDay() };
  }
  function pretty(hhmm) {
    var h = Number(String(hhmm || '00:00').slice(0, 2));
    var min = String(hhmm || '00:00').slice(3, 5);
    var ap = h >= 12 ? 'PM' : 'AM';
    return (h % 12 || 12) + ':' + min + ' ' + ap;
  }
  function when(day, hhmm) {
    var p = String(day).split('-');
    var bits = String(hhmm).split(':');
    return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]), Number(bits[0]), Number(bits[1])) - 330 * 60 * 1000;
  }
  function wdOf(key) {
    return new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)))).getUTCDay();
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function monthDays(y, m) {
    var n = new Date(Date.UTC(y, m, 0)).getUTCDate();
    var list = [];
    var d;
    for (d = 1; d <= n; d++) {
      var key = y + '-' + pad(m) + '-' + pad(d);
      var wd = wdOf(key);
      if (wd !== 0 && wd !== 6) list.push({ key: key, d: d, wd: wd, m: m });
    }
    return list;
  }
  function shift(y, m, dir) {
    m += dir;
    if (m < 1) { m = 12; y -= 1; }
    if (m > 12) { m = 1; y += 1; }
    return { y: y, m: m };
  }

  var style = document.createElement('style');
  style.textContent = [
    '#lunch-punch{margin:4px 0 18px}',
    '#lunch-punch h2{font-size:28px;font-weight:800;letter-spacing:-.03em;margin:8px 0 0}',
    '#lunch-punch .lp-date{color:#9aa6b5;font-size:16px;margin:2px 0 14px}',
    '#lunch-punch .lp-month{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}',
    '#lunch-punch .lp-month b{font-size:22px;font-weight:800}',
    '#lunch-punch .lp-nav{width:46px;height:46px;border:0;border-radius:14px;background:#1c2430;color:#e8eef6;font-size:22px;font-weight:700;cursor:pointer}',
    '#lunch-punch .lp-stats{text-align:center;color:#9aa6b5;font-size:15px;margin:6px 0 12px}',
    '#lunch-punch .lp-stats .ok{color:#3dbe7a}',
    '#lunch-punch .lp-stats .bad{color:#ff8d8d}',
    '#lunch-punch .lp-times{display:flex;gap:8px;margin:0 0 12px}',
    '#lunch-punch .lp-times label{flex:1;background:#141b24;border:1px solid #2a3442;border-radius:12px;padding:8px 10px;color:#9aa6b5;font-size:11px;font-weight:800}',
    '#lunch-punch .lp-times input{display:block;width:100%;margin-top:4px;border:0;background:transparent;color:#f4f7fb;font:800 16px Inter,system-ui,sans-serif;color-scheme:dark}',
    '#lunch-punch .lp-banner{display:none;align-items:center;gap:10px;margin:0 0 14px;padding:14px 16px;border-radius:16px;background:#3a1c22;border:1px solid #6e3038;color:#ff8d8d;font-weight:800;font-size:16px}',
    '#lunch-punch .lp-banner.on{display:flex}',
    '#lunch-punch .lp-warn{width:22px;height:22px;flex:none}',
    '#lunch-punch .lp-day{background:#171d27;border:1px solid #2a3342;border-radius:18px;padding:14px;margin:0 0 12px}',
    '#lunch-punch .lp-day.today{border-color:#3d4e66}',
    '#lunch-punch .lp-top{display:flex;justify-content:space-between;align-items:baseline;margin:0 0 10px}',
    '#lunch-punch .lp-top b{font-size:20px}',
    '#lunch-punch .lp-top span{color:#9aa6b5;font-size:14px}',
    '#lunch-punch .lp-pair{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
    '#lunch-punch .lp-btn{min-height:74px;border:0;border-radius:16px;background:#241418;color:#ff8b8b;font:800 16px Inter,system-ui,sans-serif;cursor:pointer;padding:10px 8px}',
    '#lunch-punch .lp-btn small{display:block;margin-top:4px;font-size:12px;font-weight:700;opacity:.9}',
    '#lunch-punch .lp-btn.due{background:#1a2230;color:#d5deea}',
    '#lunch-punch .lp-btn.done{background:#10281c;color:#3dbe7a;cursor:default}',
    '#lunch-punch .lp-btn.wait{background:#141b24;color:#6d7688;cursor:default}',
    '#lunch-punch .lp-note{color:#6d7688;font-size:12px;line-height:1.4;margin:0 0 8px}',
    '#lunch-punch .lp-err{color:#ff8d8d;font-size:12px;min-height:16px}'
  ].join('');
  document.head.appendChild(style);

  root.innerHTML = [
    '<h2>Punch Tracker</h2>',
    '<div class="lp-date" id="lp-date">…</div>',
    '<div class="lp-month">',
    '<button type="button" class="lp-nav" id="lp-prev" aria-label="Previous month">‹</button>',
    '<b id="lp-month">…</b>',
    '<button type="button" class="lp-nav" id="lp-next" aria-label="Next month">›</button>',
    '</div>',
    '<div class="lp-stats" id="lp-stats"></div>',
    '<div class="lp-times">',
    '<label>Punch in by<input id="lp-in" type="time" value="10:30"></label>',
    '<label>Punch out by<input id="lp-out" type="time" value="19:30"></label>',
    '</div>',
    '<p class="lp-note">Weekdays, India time. Punch in by 10:30 AM, punch out by 7:30 PM. After a miss, Telegram every 10 minutes until you tap it. Quiet after 11:30 PM.</p>',
    '<div class="lp-banner" id="lp-banner"><svg class="lp-warn" viewBox="0 0 24 24" aria-hidden="true"><path fill="#e6c878" d="M12 3.2 1.8 21h20.4L12 3.2z"/><path fill="#1a1206" d="M11 10h2v6h-2zm0 7h2v2h-2z"/></svg><span id="lp-banner-text"></span></div>',
    '<div id="lp-days"></div>',
    '<div class="lp-err" id="lp-err"></div>'
  ].join('');

  function status(key, kind, deadline) {
    var row = (view.days && view.days[key]) || {};
    var stamped = Number(row[kind]) || 0;
    if (stamped > 0) {
      var at = ist(stamped);
      return { cls: 'done', sub: pretty(pad(at.hh) + ':' + pad(at.mm)), on: false };
    }
    if (key > view.today || key < view.since) return { cls: 'wait', sub: key < view.since ? '—' : 'Later', on: false };
    if (view.now >= when(key, deadline)) return { cls: 'miss', sub: 'Missed – tap now', on: true };
    return { cls: 'due', sub: 'By ' + pretty(deadline), on: true };
  }

  function paint() {
    if (!view) return;
    var nowp = ist(view.now);
    if (!cursor) cursor = { y: nowp.y, m: nowp.m };
    var today = ist(when(view.today, '12:00'));
    document.getElementById('lp-date').textContent = WD[today.wd] + ' ' + today.d + ' ' + SHORT[today.m - 1];
    document.getElementById('lp-month').textContent = MON[cursor.m - 1] + ' ' + cursor.y;
    var outEl = document.getElementById('lp-out');
    var inEl = document.getElementById('lp-in');
    if (document.activeElement !== outEl) outEl.value = view.outBy;
    if (document.activeElement !== inEl) inEl.value = view.inBy;
    var days = monthDays(cursor.y, cursor.m);
    var complete = 0;
    var missed = 0;
    days.forEach(function (day) {
      ['out', 'in'].forEach(function (kind) {
        var st = status(day.key, kind, kind === 'out' ? view.outBy : view.inBy);
        if (st.cls === 'done') complete += 1;
        if (st.cls === 'miss') missed += 1;
      });
    });
    document.getElementById('lp-stats').innerHTML = '<span class="ok">✓ ' + complete + ' complete</span> · <span class="bad">✕ ' + missed + ' missed</span>';
    var outMiss = status(view.today, 'out', view.outBy).cls === 'miss';
    var inMiss = status(view.today, 'in', view.inBy).cls === 'miss';
    var banner = document.getElementById('lp-banner');
    banner.className = 'lp-banner' + ((outMiss || inMiss) ? ' on' : '');
    document.getElementById('lp-banner-text').textContent = (inMiss && outMiss)
      ? "You haven't punched IN or OUT today!"
      : (inMiss ? "You haven't punched IN today!" : (outMiss ? "You haven't punched OUT today!" : ''));
    var ordered = days.filter(function (day) { return day.key === view.today; }).concat(days.filter(function (day) { return day.key !== view.today; }));
    document.getElementById('lp-days').innerHTML = ordered.map(function (day) {
      var o = status(day.key, 'out', view.outBy);
      var i = status(day.key, 'in', view.inBy);
      return '<article class="lp-day' + (day.key === view.today ? ' today' : '') + '">' +
        '<div class="lp-top"><b>' + WD[day.wd] + '</b><span>' + day.d + ' ' + SHORT[day.m - 1] + '</span></div>' +
        '<div class="lp-pair">' +
        btn('in', day.key, 'Punch In', i) +
        btn('out', day.key, 'Punch Out', o) +
        '</div></article>';
    }).join('');
  }

  function btn(kind, day, title, st) {
    return '<button type="button" class="lp-btn ' + st.cls + '" data-kind="' + kind + '" data-day="' + day + '"' + (st.on ? '' : ' disabled') + '>' +
      title + '<small>' + st.sub + '</small></button>';
  }

  function apply(next) {
    if (!next || !next.ok) {
      document.getElementById('lp-err').textContent = 'Punches did not load';
      return;
    }
    view = next;
    document.getElementById('lp-err').textContent = '';
    paint();
  }

  function load() {
    fetch(API, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(apply).catch(function () {
      document.getElementById('lp-err').textContent = 'Punches did not load';
    });
  }

  function send(body) {
    fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(apply)
      .catch(function () { document.getElementById('lp-err').textContent = 'Could not save the punch'; });
  }

  document.getElementById('lp-prev').addEventListener('click', function () {
    cursor = shift(cursor.y, cursor.m, -1);
    paint();
  });
  document.getElementById('lp-next').addEventListener('click', function () {
    cursor = shift(cursor.y, cursor.m, 1);
    paint();
  });
  document.getElementById('lp-days').addEventListener('click', function (e) {
    var button = e.target.closest ? e.target.closest('button[data-day]') : null;
    if (!button || button.disabled) return;
    send({ mark: { day: button.getAttribute('data-day'), kind: button.getAttribute('data-kind') } });
  });
  function saveTimes() {
    send({ outBy: document.getElementById('lp-out').value, inBy: document.getElementById('lp-in').value });
  }
  document.getElementById('lp-out').addEventListener('change', saveTimes);
  document.getElementById('lp-in').addEventListener('change', saveTimes);

  var boot = ist(Date.now());
  cursor = { y: boot.y, m: boot.m };
  load();
  setInterval(load, 60000);

  function show(on) {
    var panel = document.getElementById('punch-panel');
    if (!panel) return;
    if (!on) { panel.style.display = 'none'; panel.classList.remove('on'); return; }
    document.querySelectorAll('.trend-panel').forEach(function (el) {
      if (el.id === 'punch-panel') return;
      el.style.display = 'none';
      el.classList.remove('on');
    });
    ['tf-panels', 'memegate-panel', 'coin-panel', 'antifomo-panel', 'signal-panel'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      el.style.display = 'none';
      el.classList.add('hidden');
    });
    panel.style.display = 'block';
    panel.classList.add('on');
    paint();
    if (panel.scrollIntoView) panel.scrollIntoView({ block: 'start' });
  }
  window.showPunch = show;
  var tabs = document.getElementById('tf-tabs');
  if (tabs) tabs.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest('[data-tf]');
    if (!b || b.getAttribute('data-tf') === 'punch') return;
    show(false);
  }, true);
})();
