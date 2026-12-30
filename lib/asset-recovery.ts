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
 * Ce script est inline dans le <head>, en production seulement (app/layout.tsx).
 * React 19 place les feuilles de style et la plupart des fichiers JS initiaux AVANT
 * lui (le runtime webpack, lui, est en bas du <body>) : il ne s'exécute qu'une fois
 * les feuilles arrivées ou ratées, et peut donc manquer leur erreur. D'où le
 * contrôle du témoin juste après le chargement de la page.
 *  1. Feuille ratée : une feuille /_next/static/css/ vide ou absente (Chrome garde
 *     une feuille VIDE quand le fichier échoue), ou le témoin `--standa-css`
 *     (app/globals.css) absent → on redemande la feuille ratée UNE fois avec `r=…`
 *     (contourne tout cache). Seule la feuille principale (celle du témoin) peut
 *     faire recharger la page ; une petite feuille (polices) est seulement redemandée.
 *  2. On recharge la page si : la feuille principale manque toujours ; ou un
 *     fichier JS INITIAL échoue avant le démarrage de l'application (fichier
 *     /_next/static/ écrit dans la page : sans l'attribut data-webpack que webpack
 *     met sur les modules qu'il charge lui-même, comme Sentry) ; ou l'application
 *     n'a pas démarré 20 s après le chargement (un fichier a échoué avant que ce
 *     script n'écoute), ou 60 s après la lecture de la page si un fichier bloque
 *     le chargement. Au plus 2 fois en 3 minutes par onglet, et seulement si le
 *     serveur répond (sans erreur 5xx, en moins de 8 s) : sinon on tomberait sur la
 *     page d'erreur du navigateur, une impasse dans l'application Android. Après la
 *     réponse, on revérifie que c'est toujours nécessaire (l'application a pu
 *     démarrer entre-temps) — sauf pour un fichier JS initial raté, qui recharge
 *     toujours (Next.js a pu afficher sa page d'erreur). Onglet caché : on attend
 *     son retour à l'écran.
 *  3. Sinon (limite atteinte, pas de réseau, ou la personne a déjà saisi quelque
 *     chose sur la page ou se trouve dans un champ : on n'efface jamais une saisie)
 *     → un bandeau « Recharger la page », qui vérifie lui aussi le réseau avant de
 *     recharger, et que l'on peut fermer.
 * Une fois l'application démarrée (window.__standaBooted, posé par PwaManager et
 * par app/global-error.tsx), un fichier JS raté (préchargement d'un lien, module
 * chargé à la demande, Sentry) est laissé à Next.js : il ne fait JAMAIS recharger
 * la page sous les doigts. Un navigateur trop ancien pour exécuter l'application
 * (test `canRun`) n'est jamais rechargé pour « application non démarrée ». NB :
 * `canRun` utilise `new Function` ; une future CSP script-src sans 'unsafe-eval'
 * le rendrait faux et couperait seulement ce rechargement-là (voir next.config.mjs).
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
    var loadedAt = 0;
    var dirty = false;
    var reloading = false;
    var bannerShown = false;
    var deferred = null;
    var canRun = true;
    try { new Function('async function f() {} var o = { ...{} };'); } catch (e) { canRun = false; }

    function now() { return window.performance && performance.now ? performance.now() : Date.now(); }
    function booted() { return !!window.__standaBooted; }

    function cssOk() {
      try {
        if (getComputedStyle(root).getPropertyValue('--standa-css').trim() === '1') return true;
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
    function cssMissing() { return !cssOk(); }
    function notBooted() { return !booted(); }

    function broken(link) {
      try { var s = link.sheet; return !s || !s.cssRules || !s.cssRules.length; } catch (e) { return false; }
    }

    function busy() {
      if (dirty) return true;
      var el = document.activeElement;
      var tag = el && el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(el && el.isContentEditable);
    }

    /* Le serveur répond-il ? HEAD n'est pas intercepté par le service worker (GET seulement).
       Une erreur 5xx compte comme « pas de réponse » : recharger afficherait une page d'erreur. */
    function probe(ok, fail) {
      var settled = false;
      var ctrl = null;
      try { if (typeof AbortController === 'function') ctrl = new AbortController(); } catch (e) {}
      var timer = setTimeout(function () { end(fail); try { if (ctrl) ctrl.abort(); } catch (e) {} }, 8000);
      function end(fn) { if (settled) return; settled = true; clearTimeout(timer); fn(); }
      if (typeof fetch !== 'function') { end(ok); return; }
      try {
        fetch(location.pathname + location.search, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', signal: ctrl ? ctrl.signal : undefined })
          .then(function (r) { end(r && r.status >= 500 ? fail : ok); }, function () { end(fail); });
      } catch (e) { end(ok); }
    }

    function banner() {
      if (bannerShown || !document.body) return;
      bannerShown = true;
      var font = 'system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif';
      var bar = document.createElement('div');
      bar.setAttribute('role', 'alert');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 16px;background:#141414;color:#fff;font:15px/1.4 ' + font;
      var text = document.createElement('span');
      text.style.cssText = 'flex:1 1 220px';
      text.textContent = "La page ne s'est pas chargée correctement (connexion instable).";
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Recharger la page';
      btn.style.cssText = 'border:0;border-radius:999px;padding:10px 18px;background:#fff;color:#141414;cursor:pointer;font:700 14px ' + font;
      btn.onclick = function () {
        btn.disabled = true;
        probe(function () { location.reload(); }, function () {
          btn.disabled = false;
          text.textContent = 'Impossible de joindre le serveur. Réessayez dans un instant.';
        });
      };
      var close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', 'Fermer');
      close.textContent = '\\u00d7';
      close.style.cssText = 'border:0;background:transparent;color:#fff;cursor:pointer;width:44px;height:44px;font:400 26px/1 ' + font;
      close.onclick = function () { if (bar.parentNode) bar.parentNode.removeChild(bar); };
      bar.appendChild(text);
      bar.appendChild(btn);
      bar.appendChild(close);
      document.body.appendChild(bar);
    }

    /* needed (facultatif) : revérifié après la réponse du serveur. Onglet caché : reporté à son retour. */
    function always() { return true; }
    function reloadOnce(needed) {
      if (bannerShown || reloading) return;
      if (document.visibilityState === 'hidden') { deferred = needed || always; return; }
      if (busy()) { banner(); return; }
      var s = null;
      try { s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
      if (!s || !(Date.now() - s.t < 180000)) s = { n: 0, t: Date.now() };
      if (s.n >= 2) { banner(); return; }
      reloading = true;
      probe(function () {
        reloading = false;
        if (needed && !needed()) return;
        if (busy()) { banner(); return; }
        try { sessionStorage.setItem(KEY, JSON.stringify({ n: s.n + 1, t: s.t })); } catch (e) { banner(); return; }
        reloading = true;
        location.reload();
      }, function () { reloading = false; banner(); });
    }

    function isAppCss(link) {
      return /stylesheet/i.test(link.rel || '') && (link.getAttribute('href') || '').indexOf(CSS) > -1;
    }

    function retry(link) {
      var href = link.getAttribute('href') || '';
      if (!href || tried[href]) return false;
      tried[href] = 1;
      pending++;
      var finished = false;
      var copy = document.createElement('link');
      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        pending--;
        if (!pending && !cssOk()) reloadOnce(cssMissing);
      }
      var timer = setTimeout(finish, 20000);
      copy.rel = 'stylesheet';
      copy.href = href + (href.indexOf('?') > -1 ? '&' : '?') + 'r=' + Date.now();
      copy.setAttribute('data-standa-retry', '');
      copy.onload = finish;
      copy.onerror = finish;
      if (link.parentNode) link.parentNode.insertBefore(copy, link.nextSibling);
      else document.head.appendChild(copy);
      return true;
    }

    function check(atLoad) {
      if (pending) { if (atLoad) setTimeout(function () { check(true); }, 1000); return; }
      var ok = cssOk();
      if (ok && !atLoad) return;
      var links = document.getElementsByTagName('link');
      var retried = false;
      for (var i = 0; i < links.length; i++) {
        var l = links[i];
        if (!isAppCss(l) || l.hasAttribute('data-standa-retry')) continue;
        if (broken(l) && retry(l)) retried = true;
      }
      if (!ok && !retried) reloadOnce(cssMissing);
    }

    function bootCheck() {
      if (canRun && loadedAt && !booted() && now() - loadedAt >= 20000) reloadOnce(notBooted);
    }

    function verify() { check(false); bootCheck(); }

    function markDirty() { dirty = true; }
    document.addEventListener('input', markDirty, true);
    document.addEventListener('change', markDirty, true);

    window.addEventListener('error', function (e) {
      var t = e && e.target;
      if (!t || t === window || !t.tagName) return;
      if (t.tagName === 'LINK' && isAppCss(t)) {
        if (!t.hasAttribute('data-standa-retry') && !retry(t)) check(false);
      } else if (t.tagName === 'SCRIPT' && !booted() && !t.hasAttribute('data-webpack') && (t.getAttribute('src') || '').indexOf('/_next/static/') > -1) {
        reloadOnce();
      }
    }, true);
    window.addEventListener('load', function () {
      loadedAt = now();
      setTimeout(function () { check(true); }, 500);
      setTimeout(bootCheck, 20500);
    });
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(function () { if (!loadedAt) { loadedAt = now() - 20000; bootCheck(); } }, 60000);
    });
    window.addEventListener('pageshow', function (e) { if (e.persisted) verify(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (deferred) { var d = deferred; deferred = null; reloadOnce(d); }
      verify();
    });
    setInterval(function () { if (document.visibilityState === 'visible') verify(); }, 15000);
  } catch (e) {}
})();`;
