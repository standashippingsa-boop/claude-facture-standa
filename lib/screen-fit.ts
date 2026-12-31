import { CLIENT_PREFIXES, PICKUP_AGENT_PREFIXES, PUBLIC_PREFIXES, RECEPTION_AGENT_PREFIXES } from "./access";
import BREAKPOINTS from "./screen-fit-breakpoints.json";

/**
 * TÉLÉPHONE OU TABLETTE EN MODE « SITE POUR ORDINATEUR »
 * ══════════════════════════════════════════════════════
 * Le problème : quand « Site pour ordinateur » est coché dans Chrome (pour ce site,
 * ou pour tous), Chrome ignore la balise viewport et dessine la page sur 980 px de
 * large, puis la réduit pour la faire tenir. Sur un écran de 393 px, tout devient
 * 2,5 fois trop petit. Le réglage vaut aussi pour les applications installées depuis
 * Chrome (Standa Client, Standa Agence), où aucun menu ne permet de le décocher.
 *
 * Ce script est inline dans le <head> (app/layout.tsx). Si la page est plus large que
 * l'écran réel, il agrandit <html> du même rapport : l'application reprend sa taille
 * de téléphone ou de tablette. Le CSS suit grâce à scripts/postcss-screen-fit.cjs :
 *   • classes `fit-lt-640`, `fit-lt-768`… : l'écran réel est plus étroit que ce seuil,
 *     donc les règles `@media (min-width: 640px)` ne doivent pas s'appliquer ;
 *   • `--fit-zoom` : divise les hauteurs et largeurs en vh / vw.
 * Sans ce mode, rien n'est ajouté à la page.
 *
 * Mesures : `documentElement.clientWidth` reste la largeur de la page même agrandie ;
 * `innerWidth` et `innerHeight` changent avec le zoom, il ne faut pas s'en servir ici
 * pour mesurer. `screen.width` donne toujours la vraie largeur de l'appareil.
 *
 * Pages concernées : le site public, l'espace client, l'Agence, la Réception et les
 * affiliés. Les outils du personnel (administration, comptabilité, Dokasav) gardent le
 * choix fait dans Chrome : on peut vouloir y voir les grands tableaux en entier.
 */
const STAFF_DOORS = ["/admin-login", "/employe", "/setup", "/comptable-login", "/dokasav-login"];
const APP_PATHS = [
  ...PUBLIC_PREFIXES.filter((prefix) => !STAFF_DOORS.includes(prefix)),
  ...CLIENT_PREFIXES, ...PICKUP_AGENT_PREFIXES, ...RECEPTION_AGENT_PREFIXES, "/point-retrait"
];

/** ES5 : doit tourner sur les vieux téléphones. */
export const SCREEN_FIT_SCRIPT = `(function () {
  try {
    var PATHS = ${JSON.stringify(APP_PATHS)};
    var BREAKPOINTS = ${JSON.stringify(BREAKPOINTS)};
    var root = document.documentElement;
    var applied = 1;

    function covered() {
      var path = location.pathname;
      for (var i = 0; i < PATHS.length; i++) if (path === PATHS[i] || path.indexOf(PATHS[i] + '/') === 0) return true;
      return false;
    }

    /* Largeur réelle dans le sens actuel (iPhone donne toujours celle du sens vertical). */
    function deviceWidth() {
      var s = window.screen;
      var type = s.orientation && s.orientation.type;
      var landscape = type ? type.indexOf('landscape') === 0 : window.innerWidth > window.innerHeight;
      return landscape ? Math.max(s.width, s.height) : Math.min(s.width, s.height);
    }

    function fit() {
      if (!document.querySelector('meta[name="viewport"]')) return; /* balise pas encore lue */
      var page = root.clientWidth;
      var device = deviceWidth();
      /* page : 980 px, ou autre chose si le zoom de Chrome n'est pas à 100 % (≈ 890 px à 110 %, 1 090 px à 90 %). */
      var on = navigator.maxTouchPoints > 0 && device > 0 && device < 970 && page >= 640 && page > device * 1.08 && covered();
      var zoom = on ? page / device : 1;
      for (var i = 0; i < BREAKPOINTS.length; i++) root.classList.toggle('fit-lt-' + BREAKPOINTS[i], on && device < BREAKPOINTS[i]);
      /* style.zoom vide alors que le mode est actif : React a recréé <html> (après une erreur) et l'a effacé. */
      if (zoom === applied && (!on || root.style.zoom)) return;
      applied = zoom;
      root.style.zoom = on ? zoom : '';
      if (on) root.style.setProperty('--fit-zoom', zoom); else root.style.removeProperty('--fit-zoom');
    }

    window.__standaFit = fit;
    fit();
    document.addEventListener('DOMContentLoaded', fit);
    window.addEventListener('load', fit);
    window.addEventListener('pageshow', fit);
    /* Rotation : attendre que la largeur soit à jour (sinon un téléphone normal pourrait être agrandi un instant). */
    var settle = 0;
    function later() { clearTimeout(settle); settle = setTimeout(fit, 200); }
    window.addEventListener('resize', later);
    window.addEventListener('orientationchange', later);
    /* Impression : le papier suit ses propres règles (globals.css remet le zoom à 1), comme sur un téléphone normal. */
    window.addEventListener('beforeprint', function () {
      for (var j = 0; j < BREAKPOINTS.length; j++) root.classList.remove('fit-lt-' + BREAKPOINTS[j]);
    });
    window.addEventListener('afterprint', fit);
  } catch (e) {}
})();`;
