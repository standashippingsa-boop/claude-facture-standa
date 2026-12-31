import type { Metadata, Viewport } from "next";
import { Bricolage_Grotesque, IBM_Plex_Sans, Inter, Public_Sans } from "next/font/google";
import "./globals.css";
import Shell from "@/components/Shell";
import QueryProvider from "@/components/QueryProvider";
import PwaManager from "@/components/PwaManager";
import RouteProgress from "@/components/RouteProgress";
import Toaster from "@/components/Toaster";
import SelectionBar from "@/components/SelectionBar";
import { SelectionProvider } from "@/lib/selection";
import { SITE_URL } from "@/lib/branding";
import { ASSET_RECOVERY_SCRIPT } from "@/lib/asset-recovery";
import { SCREEN_FIT_SCRIPT } from "@/lib/screen-fit";

// Police dédiée à l'espace client (voir app/espace-client/layout.tsx et la
// classe .client-app-font) — n'affecte pas le dashboard staff/admin, qui
// garde la police système. Chargée ici (racine) pour que Next.js l'optimise
// (auto-hébergée, sans flash ni requête externe), exposée via --font-client.
const clientFont = Inter({ subsets: ["latin"], variable: "--font-client", display: "swap" });
// Police de l'administration (classe .staff-app dans app/globals.css).
const staffFont = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-staff", display: "swap" });
// Administration STANDA, style « Affiche » : Public Sans (texte) + Bricolage Grotesque (titres, chiffres).
const adminFont = Public_Sans({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-admin", display: "swap", preload: false });
const displayFont = Bricolage_Grotesque({ subsets: ["latin"], weight: ["600", "700", "800"], variable: "--font-display", display: "swap", preload: false });

export const metadata: Metadata = {
  // Domèn kanonik: tout lyen/aperçu rezoud sou domèn ofisyèl la,
  // JANM sou URL deplwaman an.
  metadataBase: new URL(SITE_URL),
  /*
   * TIT LA — poukisa li chanje
   * ──────────────────────────
   * Ansyen tit la te "Gestion de colis & facturation": se non ZOUTI ENTÈN
   * nan. Lè yon kliyan te pataje yon lyen sou WhatsApp, se sa ki te parèt —
   * yon non ki pa di anyen bay yon moun k ap chèche shipping.
   *
   * `template` fè chak paj mete pwòp tit li devan mak la:
   *     Contact · Standa Commercial
   * epi `default` sèvi lè yon paj pa gen tit pa l.
   */
  title: {
    default: "Standa Commercial · Avec notre service express, vos colis arrivent près de vous en Haïti",
    // Les pages donnent seulement leur sujet ; le nom est ajouté une seule fois, sans majuscules partout.
    template: "%s · Standa Commercial"
  },
  description:
    "Recevez vos achats en ligne des USA en Haïti. Adresse de dépôt "
    + "gratuite à Miami, suivi de colis en temps réel et livraison en agence.",
  applicationName: "Standa Commercial",

  /*
   * ENDEKSAJ — PA DEFO NON.
   * Zouti entèn nan (dashboard, koli, fakti, kliyan) pa gen anyen pou fè nan
   * Google. Sèlman paj piblik yo di `index: true` nan pwòp metadata yo.
   */
  robots: { index: false, follow: false },
  alternates: { canonical: "/accueil" },

  /*
   * APÈSI LYEN (WhatsApp / Facebook / Messenger)
   * Lè yon moun pataje yon lyen, se sa ki parèt. Nou mete akèy PIBLIK la
   * kòm referans — pa yon paj entèn, pa paj enskripsyon an.
   */
  openGraph: {
    type: "website",
    siteName: "Standa Commercial",
    locale: "fr_HT",
    url: "/accueil",
    title: "Standa Commercial",
    description:
      "Adresse de dépôt gratuite à Miami, suivi de colis en temps réel "
      + "et livraison dans nos agences en Haïti."
  },
  twitter: {
    card: "summary_large_image",
    title: "Standa Commercial",
    description: "Vos achats en ligne, des USA jusqu'en Haïti."
  },
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "STANDA"
  },
  formatDetection: { telephone: false },
  // Bloke bànyè "Traduire la page ?" Chrome/Google la — app la deja nan lang kliyan an.
  other: { google: "notranslate" },
  icons: {
    icon: [
      { url: "/icons/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icons/favicon-16.png", sizes: "16x16", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }]
  }
};

export const viewport: Viewport = {
  themeColor: "#122B5C",
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  viewportFit: "cover"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ht" translate="no" className="notranslate" suppressHydrationWarning>
      <head>
        {/* PAGE SANS MISE EN PAGE — si la feuille de style ou un fichier JS n'arrive pas (connexion
            instable, cache abîmé, onglet ouvert avant un déploiement), la page se répare toute seule.
            Voir lib/asset-recovery.ts et le témoin --standa-css dans app/globals.css. Production
            seulement : en développement, les fichiers changent sans cesse de contenu. */}
        {process.env.NODE_ENV === "production" && <script dangerouslySetInnerHTML={{ __html: ASSET_RECOVERY_SCRIPT }} />}
        {/* MODE SOMBRE — appliqué avant l'affichage (pas de flash blanc). Réglage : localStorage « standa:theme »
            = auto (suit le téléphone, par défaut) | dark | light. Les couleurs sombres sont générées par
            scripts/postcss-dark-mode.cjs. */}
        <script dangerouslySetInnerHTML={{ __html: "(function(){try{var m=window.matchMedia('(prefers-color-scheme: dark)');var apply=function(){var t='auto';try{t=localStorage.getItem('standa:theme')||'auto'}catch(e){}var d=t==='dark'||(t==='auto'&&m.matches);document.documentElement.classList.toggle('dark',d);};apply();window.__standaApplyTheme=apply;if(m.addEventListener)m.addEventListener('change',apply);}catch(e){}})();" }} />
        {/* TAILLE D'ÉCRAN — téléphone ou tablette en mode « Site pour ordinateur » de Chrome : la page reprend
            la taille de l'écran réel au lieu d'être dessinée toute petite. Voir lib/screen-fit.ts. */}
        <script dangerouslySetInnerHTML={{ __html: SCREEN_FIT_SCRIPT }} />
        {/*
          FRONTIÈRE SITE / APPLICATION — kouri trè bonè, anvan React monte,
          pou anpeche yon lyen piblik melanje ak yon sesyon deja konekte.
          (Ansyen kòmantè isit la te pale de kapti siyal "enstale app la" —
          bando sa a retire definitivman kounye a: nou gen yon vrè APK sou
          Uptodown, nou pa ankò mande kliyan yo "enstale" sit la kòm PWA.)
        */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){
              /*
               * FRONTIÈRE SITE / APPLICATION
               * ─────────────────────────────
               * sessionStorage est isolé par onglet : un nouvel onglet peut
               * toujours consulter le site public. En revanche, dans l'onglet
               * déjà connecté à une application, une navigation arrière ou un
               * lien public ne doit jamais mélanger les deux produits.
               */
              try {
                var realm = window.sessionStorage.getItem('standa:auth-realm');
                var path = window.location.pathname;
                var publicPages = {
                  '/accueil': true, '/contact': true, '/agences': true, '/app': true,
                  '/login': true, '/inscription': true, '/confidentialite': true,
                  '/reset-password': true, '/nouveau-mot-de-passe': true,
                  '/admin-login': true, '/employe': true, '/point-retrait': true,
                  '/reception-login': true, '/comptable-login': true, '/dokasav-login': true, '/setup': true
                };
                var homes = { client: '/espace-client', agent_retrait: '/espace-remise', agent_reception: '/reception', comptable: '/comptabilite', dokasav: '/espace-dokasav', admin: '/dashboard', employe: '/dashboard' };
                var gates = { client: '/espace-client/connexion', agent_retrait: '/point-retrait', agent_reception: '/reception-login', comptable: '/comptable-login', dokasav: '/dokasav-login', admin: '/admin-login', employe: '/employe' };
                if (realm && homes[realm] && publicPages[path] && path !== gates[realm]) {
                  window.location.replace(homes[realm]);
                  return;
                }
              } catch (_) { /* stockage privé indisponible : le garde React prend le relais. */ }
            })();`
          }}
        />
      </head>
      <body className={`${clientFont.variable} ${staffFont.variable} ${adminFont.variable} ${displayFont.variable}`}>
        <QueryProvider>
          <SelectionProvider>
            <Shell>{children}</Shell>
            <SelectionBar />
          </SelectionProvider>
        </QueryProvider>
        <PwaManager />
        <Toaster />
        <RouteProgress />
      </body>
    </html>
  );
}
