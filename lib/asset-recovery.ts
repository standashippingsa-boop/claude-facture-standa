/**
 * RÉCUPÉRATION AUTOMATIQUE DES FICHIERS DE L'APPLICATION (CSS et JS)
 * ══════════════════════════════════════════════════════════════════
 * Le problème : sur une connexion instable (tablette, données mobiles), la
 * feuille de style peut échouer alors que le reste arrive. La page s'affiche
 * alors « nue » (titres en Times, boutons gris, liens bleus soulignés) et reste
 * inutilisable tant que personne ne pense à la recharger. Même chose si une
 * copie abîmée reste en cache, ou si un onglet ouvert avant un déploiement
 * demande un fichier qui n'existe plus.
 *
 * Ce script (inline dans le <head>, voir app/layout.tsx) répare tout seul :
 *  1. une feuille de style /_next/static/css/ échoue, ou le témoin
 *     `--standa-css` (app/globals.css) manque après le chargement
 *     → on la redemande UNE fois avec `?r=…` (contourne tout cache) ;
 *  2. si ça échoue encore, ou si un fichier JS /_next/static/ échoue
 *     → on recharge la page, au plus 2 fois en 3 minutes par onglet ;
 *  3. sinon (limite atteinte, hors ligne, ou quelqu'un tape dans un champ :
 *     on n'efface jamais une saisie) → un bandeau « Recharger la page ».
 * Vérifié au chargement, au retour sur l'onglet et toutes les 15 s (coût : une
 * lecture de style). Écrit en ES5 : il doit tourner sur les vieilles tablettes.
 */
export const ASSET_RECOVERY_SCRIPT = `(function () {
  try {
    var CSS = '/_next/static/css/';
    var KEY = 'standa:asset-heal';
    var root = document.documentElement;
    var tried = {};
    var pending = 0;
    var reloadWhenVisible = false;
    var bannerShown = false;

    function cssOk() {
      try {
        if (getComputedStyle(root).getPropertyValue('--standa-css').trim() === '1') return true;
        /* Filet : navigateur sans variables CSS, ou témoin absent du CSS compilé. */
        var sheets = document.styleSheets;
        for (var i = 0; i < sheets.length; i++) {
          try {
            var s = sheets[i];
            if (s.href && s.href.indexOf(CSS) > -1 && s.cssRules && s.cssRules.length > 500) return true;
          } catch (e) {}
        }
        return false;
      } catch (e) { return true; }
    }

    function typing() {
      var el = document.activeElement;
      var tag = el && el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(el && el.isContentEditable);
    }

    function banner() {
      if (bannerShown || !document.body) return;
      bannerShown = true;
      var font = 'system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif';
      var bar = document.createElement('div');
      bar.setAttribute('role', 'alert');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;background:#141414;color:#fff;font:15px/1.4 ' + font;
      var text = document.createElement('span');
      text.textContent = "La page ne s'est pas chargée correctement (connexion instable).";
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Recharger la page';
      btn.style.cssText = 'border:0;border-radius:999px;padding:10px 18px;background:#fff;color:#141414;cursor:pointer;font:700 14px ' + font;
      btn.onclick = function () { location.reload(); };
      bar.appendChild(text);
      bar.appendChild(btn);
      document.body.appendChild(bar);
    }

    function reloadOnce() {
      /* Bandeau affiché : c'est la personne qui décide (elle a peut-être tapé quelque chose). */
      if (bannerShown) return;
      if (document.visibilityState === 'hidden') { reloadWhenVisible = true; return; }
      if (navigator.onLine === false || typing()) { banner(); return; }
      var s = null;
      try { s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
      if (!s || !(Date.now() - s.t < 180000)) s = { n: 0, t: Date.now() };
      if (s.n >= 2) { banner(); return; }
      try { sessionStorage.setItem(KEY, JSON.stringify({ n: s.n + 1, t: s.t })); } catch (e) { banner(); return; }
      location.reload();
    }

    function isAppCss(link) {
      return /stylesheet/i.test(link.rel || '') && (link.getAttribute('href') || '').indexOf(CSS) > -1;
    }

    function retry(link) {
      var base = (link.getAttribute('href') || '').split('?')[0];
      if (!base || tried[base]) return false;
      tried[base] = 1;
      pending++;
      var copy = document.createElement('link');
      copy.rel = 'stylesheet';
      copy.href = base + '?r=' + Date.now();
      copy.setAttribute('data-standa-retry', '');
      copy.onload = function () { pending--; if (!pending && !cssOk()) reloadOnce(); };
      copy.onerror = function () { pending--; reloadOnce(); };
      if (link.parentNode) link.parentNode.insertBefore(copy, link.nextSibling);
      else document.head.appendChild(copy);
      return true;
    }

    function check() {
      if (pending || cssOk()) return;
      var links = document.getElementsByTagName('link');
      var retried = false;
      for (var i = 0; i < links.length; i++) {
        if (isAppCss(links[i]) && !links[i].hasAttribute('data-standa-retry') && retry(links[i])) retried = true;
      }
      if (!retried) reloadOnce();
    }

    window.addEventListener('error', function (e) {
      var t = e && e.target;
      if (!t || t === window || !t.tagName) return;
      if (t.tagName === 'LINK' && isAppCss(t)) {
        if (!t.hasAttribute('data-standa-retry') && !retry(t)) check();
      } else if (t.tagName === 'SCRIPT' && (t.getAttribute('src') || '').indexOf('/_next/static/') > -1) {
        reloadOnce();
      }
    }, true);
    window.addEventListener('load', function () { setTimeout(check, 500); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) check(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (reloadWhenVisible) { reloadWhenVisible = false; reloadOnce(); } else check();
    });
    setInterval(function () { if (document.visibilityState === 'visible') check(); }, 15000);
  } catch (e) {}
})();`;
