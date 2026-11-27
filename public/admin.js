(function () {
  var form = document.getElementById('edForm');
  if (!form) return;
  var csrf = form.getAttribute('data-csrf');
  var field = document.getElementById('imagesField');
  var list = document.getElementById('imgList');
  var file = document.getElementById('imgFile');
  var status = document.getElementById('imgStatus');
  var save = document.getElementById('saveBtn');
  var imgs = [];
  try { imgs = JSON.parse(field.value || '[]').map(function (i) { return { f: i.f, cap: i.cap || '' }; }); } catch (e) {}
  var busy = 0;

  function sync() { field.value = JSON.stringify(imgs.map(function (i) { return { f: i.f, cap: (i.cap || '').trim() }; })); }
  function render() {
    list.textContent = '';
    imgs.forEach(function (im, i) {
      var row = document.createElement('div'); row.className = 'imgrow';
      var t = document.createElement('img'); t.src = '/uploads/' + im.f; t.alt = '';
      var mid = document.createElement('div');
      if (i === 0) { var tg = document.createElement('div'); tg.className = 'tagc'; tg.textContent = 'Cover photo'; mid.appendChild(tg); }
      var cap = document.createElement('input'); cap.type = 'text'; cap.maxLength = 160; cap.placeholder = 'Caption (optional)'; cap.value = im.cap;
      cap.setAttribute('aria-label', 'Photo caption');
      cap.addEventListener('input', function () { im.cap = cap.value; sync(); });
      mid.appendChild(cap);
      var acts = document.createElement('div'); acts.className = 'acts';
      if (i > 0) {
        var up = document.createElement('button'); up.type = 'button'; up.className = 'btn ghost sm'; up.textContent = 'Make cover';
        up.addEventListener('click', function () { imgs.splice(i, 1); imgs.unshift(im); sync(); render(); });
        acts.appendChild(up);
      }
      var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'btn ghost sm'; rm.textContent = 'Remove';
      rm.addEventListener('click', function () { imgs.splice(i, 1); sync(); render(); });
      acts.appendChild(rm);
      row.appendChild(t); row.appendChild(mid); row.appendChild(acts); list.appendChild(row);
    });
  }
  function shrink(f) {
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) return Promise.resolve(f);
    return createImageBitmap(f).then(function (bmp) {
      var sc = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      var c = document.createElement('canvas'); c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (res) { c.toBlob(function (b) { res(b || f); }, 'image/jpeg', 0.85); });
    }).catch(function () { return f; });
  }
  function upload(f) {
    return shrink(f).then(function (b) {
      return fetch('/admin/upload', { method: 'POST', headers: { 'x-csrf': csrf, 'Content-Type': b.type || 'application/octet-stream' }, body: b });
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Upload failed'); return j; }); });
  }
  document.getElementById('addImg').addEventListener('click', function () { file.click(); });
  file.addEventListener('change', function () {
    var files = Array.prototype.slice.call(file.files || []); file.value = '';
    if (!files.length) return;
    save.disabled = true;
    files.reduce(function (p, f, n) {
      return p.then(function () {
        busy++; status.textContent = 'Uploading photo ' + (n + 1) + ' of ' + files.length + '...';
        return upload(f).then(function (j) { imgs.push({ f: j.name, cap: '' }); sync(); render(); })
          .catch(function (err) { status.textContent = err.message || 'A photo could not be uploaded.'; })
          .then(function () { busy--; });
      });
    }, Promise.resolve()).then(function () {
      if (!busy) { save.disabled = false; if (/^Uploading/.test(status.textContent)) status.textContent = ''; }
    });
  });
  form.addEventListener('submit', sync);
  render();
})();
