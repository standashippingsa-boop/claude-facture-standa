/**
 * STANDA — TÉLÉPHONE EN MODE « SITE POUR ORDINATEUR » (plugin PostCSS, à la compilation).
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * Dans ce mode, Chrome dessine la page sur 980 px ; lib/screen-fit.ts l'agrandit à la
 * taille de l'écran réel. Mais le CSS, lui, se croit toujours sur 980 px (ou plus, si le
 * zoom de Chrome est sous 100 %). Ce plugin
 * adapte TOUT le CSS produit (Tailwind + globals.css) :
 *   • `@media (min-width: 640px)` : ne s'applique plus quand <html> porte la classe
 *     `fit-lt-640` (écran réel plus étroit que 640 px). `:where()` garde la priorité
 *     des règles inchangée ;
 *   • `@media (max-width: 389px)` : s'applique aussi avec la classe `fit-lt-390` ;
 *   • vh, dvh, vw… : divisés par `--fit-zoom` (1 en temps normal).
 * Hors de ce mode, ni classe ni variable : l'affichage est identique.
 * Doit rester APRÈS postcss-dark-mode.cjs, pour traiter aussi les règles sombres.
 */
const BREAKPOINTS = require("../lib/screen-fit-breakpoints.json");

const SMALLEST = 320;     // aucun téléphone n'est plus étroit
const VIEWPORT_UNIT = /(?<![\w.-])(-?(?:\d+\.?\d*|\.\d+)(?:[dsl]?v(?:h|w|min|max)))(?![\w-])/g;

/** Un seuil oublié donnerait un affichage faux seulement sur ces téléphones : mieux vaut arrêter la compilation. */
function check(limit, params, supported) {
  if (!supported) throw new Error(`postcss-screen-fit : « @media ${params} » n'est pas pris en charge (écrire un seul seuil par règle).`);
  if (!BREAKPOINTS.includes(limit)) throw new Error(`postcss-screen-fit : ajouter ${limit} à lib/screen-fit-breakpoints.json (seuil de « @media ${params} »).`);
}

/** `.a` → `:where(html<cond>) .a` ; `html.dark .a` → `html:where(<cond>).dark .a`. */
function scoped(selector, condition) {
  const s = selector.trim();
  const root = /^(?:html|:root)(?![\w-])/.exec(s);
  if (root) return `${root[0]}:where(${condition})${s.slice(root[0].length)}`;
  return `:where(html${condition}) ${s}`;
}

function scopeRules(container, condition) {
  container.walkRules((rule) => {
    if (rule.parent.type === "atrule" && /keyframes$/.test(rule.parent.name)) return;
    rule.selectors = rule.selectors.map((selector) => scoped(selector, condition));
  });
}

module.exports = () => ({
  postcssPlugin: "standa-screen-fit",
  OnceExit(root, { result }) {
    // Next.js garde le CSS compilé en cache : il doit le refaire quand ce plugin ou la liste changent.
    for (const file of [__filename, require.resolve("../lib/screen-fit-breakpoints.json")]) {
      result.messages.push({ type: "dependency", plugin: "standa-screen-fit", file, parent: result.opts.from });
    }

    root.walkDecls((decl) => {
      if (decl.value.includes("v")) decl.value = decl.value.replace(VIEWPORT_UNIT, "calc($1 / var(--fit-zoom, 1))");
    });

    const wider = [], narrower = [];
    root.walkAtRules("media", (media) => {
      const min = /\(min-width:\s*([\d.]+)px\)/.exec(media.params);
      const max = /\(max-width:\s*([\d.]+)px\)/.exec(media.params);
      // Tous les seuils, même au-delà de 980 px : avec le zoom de Chrome à 90 % ou 80 %, la page fait 1 090 ou 1 225 px.
      if (min && Number(min[1]) > SMALLEST) wider.push({ media, limit: Number(min[1]) });
      if (max && Number(max[1]) >= SMALLEST) narrower.push({ media, limit: Math.floor(Number(max[1])) + 1 });
    });

    for (const { media, limit } of wider) {
      check(limit, media.params, !media.params.includes("max-width"));
      scopeRules(media, `:not(.fit-lt-${limit})`);
    }
    for (const { media, limit } of narrower) {
      check(limit, media.params, /^\(max-width:[^()]+\)$/.test(media.params.trim()));
      const copy = media.clone();
      scopeRules(copy, `.fit-lt-${limit}`);
      media.after(copy.nodes);
    }
  }
});
module.exports.postcss = true;
