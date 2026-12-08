/*
 * ACH Preflight website analytics events (Google Analytics 4).
 * Privacy: the free browser tools process files locally; this script never reads file
 * contents. It only reports WHICH link was clicked and that a tool was used.
 * If the visitor blocks analytics, window.gtag is missing and every call is a no-op.
 */
(function () {
  'use strict';
  function send(name, params) {
    try {
      if (typeof window.gtag === 'function') {
        window.gtag('event', name, Object.assign({ page_path: location.pathname, transport_type: 'beacon' }, params || {}));
      }
    } catch (e) { /* never break the page */ }
  }

  function platformOf(file) {
    var f = String(file || '').toLowerCase();
    if (/\.(exe|msi)$/.test(f)) return 'windows';
    if (/\.dmg$/.test(f)) return 'macos';
    if (/\.(deb|appimage|rpm)$/.test(f)) return 'linux';
    return 'other';
  }

  // 1) Installer downloads (any link into downloads/ or to an installer file type)
  // 2) Clicks that send a visitor from a tool/guide page to the download page
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var clean = href.split('#')[0].split('?')[0];
    var file = clean.split('/').pop();

    if (/(^|\/)downloads\/[^/]+\.(exe|msi|dmg|deb|appimage|rpm)$/i.test(clean) || /\.(exe|msi|dmg|deb|appimage|rpm)$/i.test(clean)) {
      send('download_click', {
        file_name: file,
        platform: platformOf(file),
        link_url: a.href,
        link_text: (a.textContent || '').trim().slice(0, 60)
      });
      return;
    }
    if (/(^|\/)downloads\.html$/i.test(clean) && !/downloads\.html$/i.test(location.pathname)) {
      send('cta_to_download', {
        source_page: location.pathname,
        link_text: (a.textContent || '').trim().slice(0, 60)
      });
    }
  }, true);

  // 3) First real use of a free tool on the page (once per page view).
  var TOOL_PAGES = /(ach-validator|nacha-decoder|aba-routing-checker|ach-comparator|ach-control-totals|ach-date-calculator|ach-return-viewer|ach-return-codes|nacha-to-csv|ach-file-generator|ach-reconciliation)\.html$/i;
  if (TOOL_PAGES.test(location.pathname)) {
    var used = false;
    var markUsed = function (how) {
      if (used) return;
      used = true;
      send('tool_use', { tool: location.pathname.replace(/^\/|\.html$/g, ''), interaction: how });
    };
    document.addEventListener('change', function (e) {
      var t = e.target;
      if (t && t.type === 'file') markUsed('file_picked');
    }, true);
    document.addEventListener('drop', function () { markUsed('file_dropped'); }, true);
    document.addEventListener('paste', function () { markUsed('pasted'); }, true);
    document.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('main button, .tool button, button.btn') : null;
      if (b) markUsed('button_clicked');
    }, true);
  }
})();
