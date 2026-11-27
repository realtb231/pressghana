(function () {
  var root = document.documentElement;
  try { var t = localStorage.getItem('pg-theme'); if (t) root.setAttribute('data-theme', t); } catch (e) {}
  var btn = document.getElementById('themeBtn');
  if (btn) btn.addEventListener('click', function () {
    var dark = root.getAttribute('data-theme') === 'dark' || (!root.getAttribute('data-theme') && matchMedia('(prefers-color-scheme: dark)').matches);
    var next = dark ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('pg-theme', next); } catch (e) {}
  });
  document.addEventListener('submit', function (ev) {
    var m = ev.target.getAttribute && ev.target.getAttribute('data-confirm');
    if (m && !window.confirm(m)) ev.preventDefault();
  });
  document.addEventListener('error', function (ev) {
    var el = ev.target;
    if (el && el.tagName === 'IMG' && el.parentNode && el.parentNode.classList.contains('art')) {
      el.parentNode.classList.remove('has-img'); el.remove();
    }
  }, true);
})();
