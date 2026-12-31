"use client";
import PageHeader from "@/components/PageHeader";
import { useEffect, useState } from "react";
import Loader, { BusyButton } from "@/components/Loader";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Plus, Trash2, Pencil, MapPin, BookOpen, Check, Copy, ExternalLink, Link2, ArrowLeft, Calculator, Receipt, Mail, DollarSign, Users, Image, Store, Truck, Settings, Sparkles, Package, Banknote } from "@/components/icons";
import { InputRow, rowInput, SettingsGroup, SettingsRow, SwitchRow } from "@/components/SettingsUI";
import Link from "next/link";
import {
  deleteVille, getSettings, getSettingsStrict, getUsdRate,
  fixTrackingColumns, getVilles, logAction, reapplyTarifDisponible, setSetting, setUsdRate, toggleVille, upsertVille, getSpecialArticles, saveSpecialArticles, getCentralAccountCode, setCentralAccountCode } from "@/lib/db";
import { Staff, Ville } from "@/lib/types";
import { SpecialArticle } from "@/lib/pricing";
import { validateUpload, storagePath } from "@/lib/upload";
import { usd } from "@/lib/utils";
import { supabase } from "@/lib/supabase";
import { adminApi, useRole } from "@/lib/authx";

import { notify, useNoticeToast } from "@/lib/notify";
import { safeMessage } from "@/lib/safeerror";
import { loadMcpackSettings, parseCodeList, saveMcpackConfig } from "@/lib/mcpack-payable";
import { DEFAULT_INVOICE_ADVICE, INVOICE_ADVICE_KEY, INVOICE_PATENT_KEY, parseInvoiceAdvice } from "@/lib/invoice-advice";
import { DEFAULT_DOKASAV_ADVICE, DOKASAV_BRAND_KEY, DOKASAV_LOGO, DOKASAV_NAME, parseDokasavBrand, type DokasavBrand } from "@/lib/invoice-brand";
const schema = z.object({
  name: z.string().min(1, "Nom requis"),
  price_personal: z.coerce.number().min(0, "Doit être ≥ 0"),
  price_business: z.coerce.number().min(0, "Doit être ≥ 0"),
  tax_personal: z.coerce.number().min(0, "Doit être ≥ 0"),
  tax_business: z.coerce.number().min(0, "Doit être ≥ 0"),
  fixed_fee: z.coerce.number().min(0, "Doit être ≥ 0"),
  active: z.boolean().default(true)
});
type Form = z.infer<typeof schema>;

const PANELS = [
  { id: "tarifs", title: "Tarifs" },
  { id: "factures", title: "Factures et calcul des prix" },
  { id: "notifications", title: "Notifications clients" },
  { id: "affiliation", title: "Programme d’affiliation" },
  { id: "personnel", title: "Personnel et agents de remise" },
  { id: "guides", title: "Guides et liens" },
  { id: "integrations", title: "MCPACK et intégrations" },
  { id: "maintenance", title: "Maintenance" },
] as const;
type Panel = typeof PANELS[number]["id"];

export default function SettingsPage() {
  const { role, loading: roleLoading } = useRole();
  const [villes, setVilles] = useState<Ville[]>([]);
  const [editing, setEditing] = useState<Ville | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [footer, setFooter] = useState("");
  const [mcpackConduceUrl, setMcpackConduceUrl] = useState("");
  const [autoPricing, setAutoPricing] = useState(true);
  const [taxFixOn, setTaxFixOn] = useState(false);
  const [taxDgaOn, setTaxDgaOn] = useState(false);
  const [spMin, setSpMin] = useState("0.10");
  const [spMax, setSpMax] = useState("0.99");
  const [spPrice, setSpPrice] = useState("3.70");
  // ── Atik a pri fiks (fòfè): telefòn, laptòp, kamera… ──
  const [articles, setArticles] = useState<SpecialArticle[]>([]);
  const [artMsg, setArtMsg] = useState<string | null>(null);
  useNoticeToast(artMsg, setArtMsg);
  // ── Kont santral biznis (ex: MC-36191) ──
  const [centralCode, setCentralCode] = useState("");
  const [centralMsg, setCentralMsg] = useState<string | null>(null);
  useNoticeToast(centralMsg, setCentralMsg);
  const [rate, setRate] = useState("0");
  const [notice, setNotice] = useState<string | null>(null);
  useNoticeToast(notice, setNotice);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  useEffect(() => {
    const read = () => {
      const id = new URLSearchParams(window.location.search).get("s");
      setPanel(PANELS.some((item) => item.id === id) ? id as Panel : null);
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  const { register, handleSubmit, reset, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema) });

  // Les erreurs de lecture sont signalées ici : load() est aussi appelée après chaque action sur une ville.
  const load = async () => {
    try { await loadAll(); }
    catch (error) { notify.error(safeMessage(error), { title: "Paramètres non chargés" }); }
  };
  const loadAll = async () => {
    setVilles(await getVilles());
    const [s, r] = await Promise.all([getSettingsStrict(), getUsdRate()]);
    setFooter(s.invoice_footer ?? "");
    setMcpackConduceUrl(s.mcpack_conduce_url ?? "");
    setTaxFixOn(s.tax_fix_enabled === "true");
    setTaxDgaOn(s.tax_dga_enabled === "true");
    setSpMin(s.small_parcel_min ?? "0.10");
    setSpMax(s.small_parcel_max ?? "0.99");
    setSpPrice(s.small_parcel_price ?? "3.70");
    setArticles(await getSpecialArticles());
    setCentralCode(await getCentralAccountCode());
    setAutoPricing(s.auto_pricing !== "false");
    setRate(String(r));
    setLoaded(true);
  };
  useEffect(() => { void load(); }, []);

  const openNew = () => {
    setEditing(null);
    reset({ name: "", price_personal: 0, price_business: 0, tax_personal: 0, tax_business: 0, fixed_fee: 0, active: true });
    setShowForm(true);
  };
  const openEdit = (v: Ville) => { setEditing(v); reset(v); setShowForm(true); };

  const onSubmit = async (f: Form) => {
    try {
      await upsertVille({ ...f, id: editing?.id });
      await logAction("Modification Prix", `Ville ${f.name}: ${f.price_personal}/${f.price_business} USD/lb`, "", "");
      let extra = "";
      if (editing) {
        const n = await reapplyTarifDisponible();
        extra = n > 0 ? ` · ${n} colis recalculés` : "";
      }
      setShowForm(false);
      setNotice(`${editing ? "Ville modifiée" : "Ville ajoutée"}${extra}`);
      load();
    } catch (e: any) {
      setNotice(e.message?.includes("duplicate")
        ? `La ville ${f.name} existe déjà.` : "Erreur : " + e.message);
    }
  };

  const remove = async (v: Ville) => {
    if (!confirm(`Supprimer la ville ${v.name} ?\nSes clients n’auront plus de ville.`)) return;
    try { await deleteVille(v.id!); load(); }
    catch (e: any) { setNotice("Erreur : " + e.message); }
  };

  const toggle = async (v: Ville) => {
    await toggleVille(v.id!, !v.active);
    load();
  };

  const corrigerTracking = async () => {
    if (!confirm("Analyser toute la base et corriger les colonnes Tracking ID / Tracking Number mal placées ?")) return;
    try {
      const r = await fixTrackingColumns();
      setNotice(`Correction terminée : ${r.swapped} inversés, ${r.movedToId} corrigés, ${r.movedToManual} nettoyés.`);
    } catch (e: any) { setNotice("Erreur : " + e.message); }
  };

  // « Tarification automatique » n'est pas ici : elle s'enregistre tout de suite (Raccourcis).
  const saveGeneral = async () => {
    try {
      await setSetting("invoice_footer", footer);
      await setSetting("mcpack_conduce_url", mcpackConduceUrl);
      await setSetting("tax_fix_enabled", String(taxFixOn));
      await setSetting("tax_dga_enabled", String(taxDgaOn));
      await setSetting("small_parcel_min", String(Number(spMin) || 0.1));
      await setSetting("small_parcel_max", String(Number(spMax) || 0.99));
      await setSetting("small_parcel_price", String(Number(spPrice) || 3.7));
      notify.success("Paramètres enregistrés");
    } catch (error) { notify.error(safeMessage(error), { title: "Paramètres non enregistrés" }); }
  };

  /** Raccourcis de l'écran principal : enregistrés tout de suite, sans bouton. */
  const quick = async (key: string, next: boolean, set: (value: boolean) => void) => {
    setQuickBusy(true); set(next);
    try { await setSetting(key, String(next)); notify.success("Paramètre enregistré"); }
    catch (error) { set(!next); notify.error(safeMessage(error), { title: "Paramètre non enregistré" }); }
    finally { setQuickBusy(false); }
  };

  if (roleLoading) return <Loader inline />;
  if (role !== "admin") {
    return (
      <div className="card p-10 max-w-md mx-auto text-center space-y-3">
        <h1 className="text-lg font-extrabold text-navy">Accès refusé</h1>
        <p className="text-sm text-slate-500">Accès réservé à l’administrateur.</p>
      </div>
    );
  }
  const go = (next: Panel | null) => {
    setPanel(next);
    try { window.history.pushState(null, "", next ? `?s=${next}` : window.location.pathname); } catch { /* ignore */ }
    window.scrollTo({ top: 0 });
  };
  const current = PANELS.find((item) => item.id === panel);

  return (
    <div className="space-y-6">
      {current ? (
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Retour" onClick={() => go(null)} className="-ml-2 grid h-11 w-11 place-items-center rounded-full text-ink transition hover:bg-mist">
            <ArrowLeft size={22} />
          </button>
          <h1 className="h-page">{current.title}</h1>
        </div>
      ) : (
        <PageHeader title="Paramètres" />
      )}

      {!current && (
        <>
          <SettingsGroup title="Raccourcis">
            <SwitchRow icon={<Sparkles size={17} />} title="Tarification automatique" sub="À la synchro MCPACK" checked={autoPricing} disabled={!loaded || quickBusy}
              onChange={(next) => void quick("auto_pricing", next, setAutoPricing)} />
          </SettingsGroup>

          <SettingsGroup title="Tarifs et factures">
            <SettingsRow icon={<Calculator size={19} />} title="Tarifs" onClick={() => go("tarifs")} />
            <SettingsRow icon={<Receipt size={19} />} title="Factures et calcul des prix" onClick={() => go("factures")} />
          </SettingsGroup>

          <SettingsGroup title="Clients">
            <SettingsRow icon={<Mail size={19} />} title="Notifications clients" onClick={() => go("notifications")} />
            <SettingsRow icon={<DollarSign size={19} />} title="Programme d’affiliation" onClick={() => go("affiliation")} />
          </SettingsGroup>

          <SettingsGroup title="Équipe">
            <SettingsRow icon={<Users size={19} />} title="Personnel et agents de remise" onClick={() => go("personnel")} />
            <SettingsRow icon={<BookOpen size={19} />} title="Guides et liens" onClick={() => go("guides")} />
          </SettingsGroup>

          <SettingsGroup title="Site public">
            <SettingsRow icon={<Image size={19} />} title="Images du site" href="/settings/site-images" />
            <SettingsRow icon={<Store size={19} />} title="Agences et points de retrait" href="/settings/agences" />
          </SettingsGroup>

          <SettingsGroup title="Système">
            <SettingsRow icon={<Truck size={19} />} title="MCPACK et intégrations" onClick={() => go("integrations")} />
            <SettingsRow icon={<Settings size={19} />} title="Maintenance" onClick={() => go("maintenance")} />
          </SettingsGroup>
        </>
      )}

      {panel === "guides" && (
        <>
      <section className="card p-5">
        <div className="flex items-start gap-3"><div><h2 className="text-sm font-bold text-navy">Guides d’utilisation</h2></div></div>
        <div className="mt-4 grid gap-2 sm:grid-cols-3"><Link href="/guide" className="rounded-xl border border-line bg-mist px-3 py-3 text-sm font-bold text-navy transition hover:border-brand/40 hover:bg-brand/5">Guide administrateur</Link><Link href="/guide/employe" className="rounded-xl border border-line bg-mist px-3 py-3 text-sm font-bold text-navy transition hover:border-brand/40 hover:bg-brand/5">Guide employé</Link><Link href="/guide/agent-retrait" className="rounded-xl border border-line bg-mist px-3 py-3 text-sm font-bold text-navy transition hover:border-brand/40 hover:bg-brand/5">Guide agence</Link></div>
      </section>

      <PlatformLinksSection />
        </>
      )}

      {panel === "tarifs" && (
        <>
      {/* ===== Tarification par ville ===== */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[15px] font-bold text-ink flex items-center gap-2">
            <MapPin size={15} /> Tarification par ville
          </h2>
          <button className="btn" onClick={openNew}><Plus size={15} /> Ajouter une ville</button>
        </div>
        <p className="text-xs bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-2">
          <b>Petits colis :</b> poids × prix/lb de la ville, sauf en mode « Contrôle des petits colis ».
        </p>

        {showForm && (
          <form onSubmit={handleSubmit(onSubmit)} className="card p-5">
            <h3 className="text-sm font-bold text-navy mb-4">
              {editing ? `Modifier ${editing.name}` : "Nouvelle ville"}
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              {([["name", "Ville *", "Ex. : Gonaïves"],
                 ["price_personal", "Prix Personnel / lb (USD) *", "1.90"],
                 ["price_business", "Prix Business / lb (USD) *", "1.60"],
                 ["tax_personal", "Taxe Personnel / lb (USD)", "0.20"],
                 ["tax_business", "Taxe Business / lb (USD)", "0.15"],
                 ["fixed_fee", "Frais fixes (USD)", "0"]] as const).map(([k, label, ph]) => (
                <label key={k} className="block">
                  <span className="text-xs font-medium text-slate-500">{label}</span>
                  <input className="input mt-1" placeholder={ph} {...register(k)} />
                  {errors[k] && <span className="text-xs text-red-600">{String(errors[k]!.message)}</span>}
                </label>
              ))}
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input type="checkbox" {...register("active")} /> Ville active
            </label>
            <div className="mt-4 flex gap-3">
              <button type="submit" className="btn" disabled={isSubmitting}>Enregistrer</button>
              <button type="button" className="btn btn-ghost" onClick={() => setShowForm(false)}>Annuler</button>
            </div>
          </form>
        )}

        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr>{["Ville", "Prix Perso/lb", "Prix Business/lb", "Taxe Perso/lb", "Taxe Business/lb", "Frais fixes", "Statut", ""]
              .map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
            <tbody>
              {villes.length === 0 ? (
                <tr><td colSpan={8} className="text-center py-8 text-slate-400">
                  Aucune ville. Ajoutez la première.
                </td></tr>
              ) : villes.map((v, i) => (
                <tr key={v.id} className={i % 2 ? "bg-mist" : ""}>
                  <td className="td font-semibold text-navy">{v.name}</td>
                  <td className="td">{usd(v.price_personal)}</td>
                  <td className="td">{usd(v.price_business)}</td>
                  <td className="td">{usd(v.tax_personal)}</td>
                  <td className="td">{usd(v.tax_business)}</td>
                  <td className="td">{Number(v.fixed_fee) ? usd(v.fixed_fee) : "·"}</td>
                  <td className="td">
                    <button onClick={() => toggle(v)}
                      className={`badge cursor-pointer ${v.active
                        ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-500"}`}
                      title="Activer ou désactiver">
                      {v.active ? "Actif" : "Inactif"}
                    </button>
                  </td>
                  <td className="td text-right whitespace-nowrap">
                    <button className="text-navy mr-3" onClick={() => openEdit(v)}><Pencil size={15} /></button>
                    <button className="text-slate-400 hover:text-red-600" onClick={() => remove(v)}><Trash2 size={15} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ===== Taux de change ===== */}
      <section className="card p-5 space-y-3">
        <h2 className="text-[15px] font-bold text-ink">Taux de change</h2>
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-navy">1 USD =</span>
          <input className="input !w-32 text-right" type="number" step="0.01" value={rate}
            onChange={(e) => setRate(e.target.value)} />
          <span className="text-sm font-semibold text-navy">HTG</span>
          <button className="btn" onClick={async () => {
            const r = Number(rate);
            if (!r || r <= 0) { setNotice("Le taux doit être supérieur à 0."); return; }
            try {
              await setUsdRate(r);
              setNotice(`Taux enregistré : 1 USD = ${r.toFixed(2)} HTG`);
            } catch (error) { notify.error(safeMessage(error), { title: "Taux non enregistré" }); }
          }}>Enregistrer le taux</button>
        </div>
      </section>

      {/* ===== Compte central business ===== */}
      <section className="card p-5 space-y-3">
        <h2 className="text-[15px] font-bold text-ink">Compte central business</h2>
        <p className="text-xs text-slate-500 bg-mist rounded-lg px-3 py-2 leading-relaxed">
          Les clients business <b>sans compte propre</b> passent par ce compte. Il n’est lié à aucune ville :
          à la facture, choisissez la ville de destination, son tarif s’applique.
        </p>
        <label className="block">
          <span className="text-xs font-medium text-slate-500">Code du compte central</span>
          <div className="flex gap-2 mt-1">
            <input className="input font-mono uppercase" placeholder="MC-36191"
              value={centralCode} onChange={(e) => setCentralCode(e.target.value.toUpperCase())} />
            <button className="btn !text-xs whitespace-nowrap"
              onClick={async () => {
                try { await setCentralAccountCode(centralCode); setCentralMsg("Enregistré"); }
                catch (error) { notify.error(safeMessage(error), { title: "Compte central non enregistré" }); }
              }}>Enregistrer</button>
          </div>
          <span className="text-[11px] text-mute">
            Laissez vide pour désactiver. Le code doit correspondre exactement à un client existant.
          </span>
        </label>
      </section>

      {/* ===== Articles à prix fixe (forfaits) ===== */}
      <section className="card p-5 space-y-3">
        <h2 className="text-[15px] font-bold text-ink">Articles à prix fixe</h2>
        <p className="text-xs text-slate-500 bg-mist rounded-lg px-3 py-2 leading-relaxed">
          Pour les colis qui ne se facturent pas à la livre (ordinateur, téléphone…). À la facture,
          choisissez l’article : son <b>prix forfaitaire</b> s’applique.
        </p>

        <div className="divide-y divide-line">
          {articles.map((a, i) => (
            <div key={i} className="flex items-center gap-2 py-2">
              <input className="input !py-1 !text-sm flex-1" placeholder="Nom de l'article"
                value={a.label}
                onChange={(e) => setArticles((prev) => prev.map((x, j) =>
                  j === i ? { ...x, label: e.target.value } : x))} />
              <div className="relative shrink-0">
                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400 text-sm">$</span>
                <input className="input !py-1 !text-sm !w-24 !pl-5 text-right" type="number" step="0.01" min="0"
                  value={a.price || ""}
                  onChange={(e) => setArticles((prev) => prev.map((x, j) =>
                    j === i ? { ...x, price: Number(e.target.value) || 0 } : x))} />
              </div>
              <button className="text-red-500 hover:text-red-700 text-xs font-semibold px-2 shrink-0"
                onClick={() => setArticles((prev) => prev.filter((_, j) => j !== i))}>
                Retirer
              </button>
            </div>
          ))}
          {articles.length === 0 && (
            <p className="py-4 text-center text-xs text-slate-400">Aucun article. Ajoutez le premier plus bas.</p>
          )}
        </div>

        <div className="flex gap-2">
          <button className="btn btn-ghost border border-line !text-xs"
            onClick={() => setArticles((prev) => [...prev,
              { id: `art_${Date.now().toString(36)}`, label: "", price: 0 }])}>
            + Ajouter un article
          </button>
          <button className="btn !text-xs"
            onClick={async () => {
              const clean = articles
                .map((a) => ({ id: a.id || `art_${Math.random().toString(36).slice(2, 8)}`,
                               label: a.label.trim(), price: Number(a.price) || 0 }))
                .filter((a) => a.label && a.price > 0);
              try {
                await saveSpecialArticles(clean);
                setArticles(clean);
                setArtMsg(`${clean.length} article${clean.length > 1 ? "s" : ""} enregistré${clean.length > 1 ? "s" : ""}`);
              } catch (error) { notify.error(safeMessage(error), { title: "Articles non enregistrés" }); }
            }}>
            Enregistrer les articles
          </button>
        </div>
        <p className="text-[11px] text-slate-400">
          Un article sans nom ou sans prix est ignoré à l&apos;enregistrement.
        </p>
      </section>

        </>
      )}

      {panel === "factures" && (
        <>
      {/* ===== Général : mêmes groupes que l'écran principal ===== */}
      <div className="space-y-6">
        <SettingsGroup title="Taxes">
          <SwitchRow title="Taxe fixe" checked={taxFixOn} onChange={setTaxFixOn} />
          <SwitchRow title="Taxe DGA" checked={taxDgaOn} onChange={setTaxDgaOn} />
        </SettingsGroup>

        <SettingsGroup title="Petits colis" footer={`Mode « Contrôle des petits colis » : prix fixe de ${spMin.replace(".", ",")} à ${spMax.replace(".", ",")} lb.`}>
          <InputRow icon={<Package size={17} />} title="Poids minimum (lb)" id="sp-min">
            <input id="sp-min" type="number" step="0.01" min="0" inputMode="decimal" className={rowInput} value={spMin} onChange={(e) => setSpMin(e.target.value)} />
          </InputRow>
          <InputRow icon={<Package size={17} />} title="Poids maximum (lb)" id="sp-max">
            <input id="sp-max" type="number" step="0.01" min="0" inputMode="decimal" className={rowInput} value={spMax} onChange={(e) => setSpMax(e.target.value)} />
          </InputRow>
          <InputRow icon={<Banknote size={17} />} title="Prix fixe (USD)" id="sp-price">
            <input id="sp-price" type="number" step="0.01" min="0" inputMode="decimal" className={rowInput} value={spPrice} onChange={(e) => setSpPrice(e.target.value)} />
          </InputRow>
        </SettingsGroup>

        <SettingsGroup title="Synchronisation MCPACK">
          <label className="set-row relative block px-4 py-3">
            <span className="block text-[13px] font-medium text-mute">Lien d’un manifeste · <code>{"{num}"}</code> = numéro</span>
            <input className="input mt-1.5 font-mono text-xs" placeholder="https://mcpack.exemple.com/conduce/{num}"
              value={mcpackConduceUrl} onChange={(e) => setMcpackConduceUrl(e.target.value)} />
          </label>
        </SettingsGroup>

        <SettingsGroup title="Factures">
          <label className="set-row relative block px-4 py-3">
            <span className="block text-[13px] font-medium text-mute">Pied de page</span>
            <input className="input mt-1.5" value={footer} onChange={(e) => setFooter(e.target.value)} />
          </label>
        </SettingsGroup>

        <button className="btn" disabled={!loaded} onClick={() => void saveGeneral()}>Enregistrer</button>
      </div>

      <InvoiceAdviceSection onNotice={setNotice} />
        </>
      )}

      {panel === "notifications" && (
        <>
      <EmailNotificationsSection />
      <NotificationQueueSection />
        </>
      )}

      {panel === "affiliation" && <AffiliateSettingsSection onNotice={setNotice} />}

      {panel === "personnel" && <EmployesSection onNotice={setNotice} />}

      {panel === "integrations" && (
        <>
      <McpackErgensSection onNotice={setNotice} />
      <ApiTokensSection onNotice={setNotice} />
        </>
      )}

      {panel === "maintenance" && (
        <>
      {/* ===== MAINTENANCE (V8.5) ===== */}
      <section className="card p-6 space-y-3">
        <h2 className="text-[15px] font-bold text-ink">Maintenance</h2>
        <button className="btn btn-ghost border border-line" onClick={corrigerTracking}>
          Corriger les colonnes Tracking
        </button>
      </section>

        </>
      )}
    </div>
  );
}

const PLATFORM_ORIGIN = "https://www.standacommercialsa.com";

/** Liens de partage officiels : les destinataires arrivent toujours sur leur porte de connexion dédiée. */
function PlatformLinksSection() {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const platforms = [
    { label: "Site web STANDA", description: "Site public et informations générales", path: "/accueil" },
    { label: "Inscription client", description: "Créer un nouveau compte client", path: "/inscription" },
    { label: "Espace client", description: "Connexion à l’application client", path: "/espace-client/connexion" },
    { label: "Plateforme administrateur", description: "Connexion réservée à l’administration", path: "/admin-login" },
    { label: "Plateforme employé", description: "Connexion réservée au personnel", path: "/employe" },
    { label: "Plateforme réception", description: "Connexion pour les agents de réception", path: "/reception-login" },
    { label: "Point de retrait", description: "Connexion pour les agents de remise", path: "/point-retrait" },
    { label: "Programme d’affiliation", description: "Présentation et demande d’affiliation", path: "/affiliation" },
    { label: "Espace affilié", description: "Connexion des affiliés approuvés", path: "/espace-affilie/login" },
    { label: "Nos agences", description: "Liste publique des agences STANDA", path: "/agences" },
    { label: "Guide et aide (à envoyer aux clients)", description: "Adresse SHEIN / Amazon case par case, fonctionnement de l’expédition et prix shipping par ville (compte Personnel)", path: "/guide-aide" },
    { label: "Guide adresse SHEIN / Amazon", description: "Seulement le guide d’adresse (page cachée du site)", path: "/guide-adresse" }
  ];

  const copy = async (path: string) => {
    const value = PLATFORM_ORIGIN + path;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const field = document.createElement("textarea");
      field.value = value;
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.appendChild(field);
      field.select();
      document.execCommand("copy");
      field.remove();
    }
    setCopiedPath(path);
    window.setTimeout(() => setCopiedPath((current) => current === path ? null : current), 1800);
  };

  return <section className="card p-5">
    <div className="flex items-start gap-3"><span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand/10 text-brand"><Link2 size={19} /></span><div><h2 className="text-sm font-bold text-navy">Liens des plateformes</h2><p className="mt-1 text-xs leading-relaxed text-slate-500">Copiez un lien et partagez le. Chaque personne arrive directement sur l’espace qui correspond à son rôle.</p></div></div>
    <div className="mt-4 grid gap-2 lg:grid-cols-2">
      {platforms.map((platform) => {
        const url = PLATFORM_ORIGIN + platform.path;
        const copied = copiedPath === platform.path;
        return <article key={platform.path} className="rounded-xl border border-line bg-mist/60 p-3">
          <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h3 className="text-sm font-bold text-navy">{platform.label}</h3><p className="mt-0.5 text-[11px] text-slate-500">{platform.description}</p></div><a href={url} target="_blank" rel="noreferrer" title="Ouvrir le lien" className="shrink-0 rounded-lg p-2 text-slate-500 transition hover:bg-white hover:text-brand"><ExternalLink size={16} /></a></div>
          <div className="mt-2 flex gap-2"><input readOnly value={url} aria-label={`Lien ${platform.label}`} onFocus={(event) => event.currentTarget.select()} className="min-w-0 flex-1 rounded-lg border border-line bg-white px-2 py-2 font-mono text-[10px] text-slate-600 outline-none focus:border-brand" /><button type="button" onClick={() => void copy(platform.path)} className={`inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-bold transition ${copied ? "bg-emerald-600 text-white" : "bg-navy text-white hover:bg-brand"}`}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copié" : "Copier"}</button></div>
        </article>;
      })}
    </div>
  </section>;
}

// ================= MCPACK & ERGENS (admin) =================
// Tarif MCPACK par livre et comptes Ergens (Dokasav, Blic Express) utilisés par
// le graphique « À payer à MCPACK » du tableau de bord. Sans code, Ergens est reconnu par le nom.
// Les codes des clients Dokasav servent aussi au modèle de facture Dokasav (lib/invoice-brand.ts).
function McpackErgensSection({ onNotice }: { onNotice: (s: string) => void }) {
  const [rate, setRate] = useState("3");
  const [dokasav, setDokasav] = useState("");
  // Liste lue à l'ouverture : sert à garder les codes ajoutés entre-temps par le compte Dokasav.
  const [loadedDokasav, setLoadedDokasav] = useState<string[]>([]);
  const [blic, setBlic] = useState("");
  const [brand, setBrand] = useState<DokasavBrand>(parseDokasavBrand(""));
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    Promise.all([
      loadMcpackSettings(),
      supabase.from("app_settings").select("value").eq("key", DOKASAV_BRAND_KEY).maybeSingle(),
    ]).then(([settings, brandRow]) => {
      setRate(String(settings.rate)); setDokasav(settings.codes.dokasav.join("\n")); setLoadedDokasav(settings.codes.dokasav); setBlic(settings.codes.blic.join(", "));
      setBrand(parseDokasavBrand((brandRow as { data: { value?: string } | null }).data?.value ?? ""));
      setReady(true);
    }).catch(() => setReady(true));
  }, []);
  const setB = (k: keyof DokasavBrand) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setBrand({ ...brand, [k]: e.target.value });
  const dokasavCount = parseCodeList(dokasav).length;
  const save = async () => {
    setBusy(true);
    try {
      // Codes créés depuis l'espace Dokasav pendant que cette page était ouverte : on les garde
      // (seuls les codes que l'administrateur a vus puis retirés sont supprimés).
      const latest = await loadMcpackSettings();
      const typed = parseCodeList(dokasav);
      const addedMeanwhile = latest.codes.dokasav.filter((c) => !loadedDokasav.includes(c) && !typed.includes(c));
      const codes = { dokasav: [...typed, ...addedMeanwhile], blic: parseCodeList(blic) };
      await saveMcpackConfig(Number(rate.replace(",", ".")), codes);
      const clean = parseDokasavBrand(brand);
      const { error } = await supabase.from("app_settings").upsert({ key: DOKASAV_BRAND_KEY, value: JSON.stringify(clean) });
      if (error) throw new Error(error.message);
      setDokasav(codes.dokasav.join("\n")); setLoadedDokasav(codes.dokasav); setBlic(codes.blic.join(", ")); setBrand(clean);
      onNotice(`Réglages enregistrés : ${codes.dokasav.length} client(s) Dokasav.`);
    } catch (error) { onNotice("Erreur : " + (error instanceof Error ? error.message : "enregistrement impossible")); }
    finally { setBusy(false); }
  };
  return (
    <section className="space-y-3">
      <h2 className="text-[15px] font-bold text-ink">MCPACK & Ergens</h2>
      <div className="card p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <label className="block"><span className="text-xs font-medium text-slate-500">Tarif MCPACK (USD par livre)</span>
            <input className="input mt-1" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} disabled={!ready} /></label>
          <label className="block"><span className="text-xs font-medium text-slate-500">Codes Blic Express</span>
            <input className="input mt-1 font-mono" value={blic} onChange={(e) => setBlic(e.target.value)} placeholder="Ex. MC-45273" disabled={!ready} /></label>
        </div>
        <div className="rounded-xl border border-line p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={DOKASAV_LOGO} alt={DOKASAV_NAME} className="h-10 w-auto rounded" />
            <div>
              <p className="text-sm font-bold text-navy">{DOKASAV_NAME}</p>
            </div>
          </div>
          <label className="block"><span className="text-xs font-medium text-slate-500">Codes des clients Dokasav ({dokasavCount}) · un code par ligne ou séparés par des virgules</span>
            <textarea className="input mt-1 min-h-28 font-mono" value={dokasav} onChange={(e) => setDokasav(e.target.value)} placeholder={"MC-36578\nMC-40001\nMC-40002"} disabled={!ready} /></label>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="block"><span className="text-xs font-medium text-slate-500">Téléphone et WhatsApp Dokasav</span>
              <input className="input mt-1" value={brand.phone} onChange={setB("phone")} disabled={!ready} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Courriel Dokasav</span>
              <input className="input mt-1" value={brand.email} onChange={setB("email")} disabled={!ready} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Adresse Dokasav</span>
              <input className="input mt-1" value={brand.address} onChange={setB("address")} disabled={!ready} /></label>
          </div>
          <label className="block"><span className="text-xs font-medium text-slate-500">Bas de page des factures Dokasav (vide = « {DOKASAV_NAME} · Merci de votre confiance. »)</span>
            <textarea className="input mt-1 min-h-16 text-[13px]" value={brand.footer} onChange={setB("footer")} maxLength={600} disabled={!ready} /></label>
          <label className="block"><span className="text-xs font-medium text-slate-500">Conseils des factures Dokasav · un par ligne (vide = conseils proposés)</span>
            <textarea className="input mt-1 min-h-24 text-[13px]" value={brand.advice} onChange={setB("advice")} placeholder={DEFAULT_DOKASAV_ADVICE.join("\n")} disabled={!ready} /></label>
        </div>
        <BusyButton className="btn" onClick={save} busy={busy} busyLabel="Enregistrement…">Enregistrer</BusyButton>
      </div>
    </section>
  );
}

// ================= EMPLOYÉS (v9 — admin sèlman) =================
const ROLE_LOGIN_PATH: Record<string, string> = {
  admin: "/admin-login", agent_retrait: "/point-retrait", agent_reception: "/reception-login", comptable: "/comptable-login", dokasav: "/dokasav-login", employe: "/employe"
};
const ROLE_LABEL: Record<string, string> = {
  admin: "Administrateur", agent_retrait: "Agent de remise", agent_reception: "Agent de réception", comptable: "Comptable", dokasav: "Partenaire Dokasav", employe: "Employé"
};
function EmployesSection({ onNotice }: { onNotice: (s: string) => void }) {
  const [list, setList] = useState<Staff[]>([]);
  const [zones, setZones] = useState<Ville[]>([]);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ nom: "", prenom: "", email: "", phone: "", id_number: "",
    username: "", password: "", role: "employe" as "employe" | "admin" | "agent_retrait" | "agent_reception" | "comptable" | "dokasav", pickup_ville_id: "" });
  const [photo, setPhoto] = useState<File | null>(null);
  const [resetting, setResetting] = useState<Staff | null>(null);
  const [newPassword, setNewPassword] = useState("");
  // Modifier un compte existant (infos, zone, nom d'utilisateur, nouveau mot de passe).
  const [editing, setEditing] = useState<Staff | null>(null);
  const [ef, setEf] = useState({ nom: "", prenom: "", email: "", phone: "", id_number: "", username: "", password: "", pickup_ville_id: "" });
  // Identifiants affichés à l'admin juste après une création / un nouveau mot de passe.
  // Les mots de passe existants ne sont jamais lisibles (Supabase ne garde qu'une empreinte).
  const [credentials, setCredentials] = useState<{ name: string; username: string; password: string; loginPath: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = () => supabase.from("staff").select("*").order("created_at", { ascending: false })
    .then(({ data }: { data: Staff[] | null }) => setList((data ?? []) as Staff[]));
  useEffect(() => { load(); getVilles().then(setZones).catch(() => setZones([])); }, []);

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.value });

  const save = async () => {
    if (!f.nom || !f.prenom || !f.username || f.password.length < 10) {
      onNotice("Nom, prénom, nom d’utilisateur et mot de passe (10 caractères minimum) obligatoires."); return;
    }
    if (f.role === "agent_retrait" && !f.pickup_ville_id) {
      onNotice("Chwazi zòn/pwen rekiperasyon ajan an."); return;
    }
    setBusy(true);
    try {
      let id_photo_url = "";
      if (photo) {
        // SEKIRITE: verifye tip/gwosè vre anvan telechajman
        const check = validateUpload(photo, "image-or-pdf");
        if (!check.ok) { onNotice(check.reason ?? "Fichier refusé."); return; }
        const path = storagePath(check.filename, "id/");
        const { error } = await supabase.storage.from("staff-docs")
          .upload(path, photo, { upsert: false, contentType: photo.type || "application/octet-stream" });
        if (!error) id_photo_url = supabase.storage.from("staff-docs").getPublicUrl(path).data.publicUrl;
      }
      const j = await adminApi("create_staff", { ...f, id_photo_url });
      if (!j.ok) { onNotice("Erreur : " + j.reason); return; }
      const loginPath = ROLE_LOGIN_PATH[f.role] ?? "/employe";
      const roleLabel = ROLE_LABEL[f.role] ?? "Employé";
      onNotice(`${roleLabel} ${f.username} créé · connexion sur ${loginPath}`);
      setCredentials({ name: `${f.prenom} ${f.nom}`.trim(), username: f.username.trim(), password: f.password, loginPath });
      setShow(false);
      setF({ nom: "", prenom: "", email: "", phone: "", id_number: "", username: "", password: "", role: "employe", pickup_ville_id: "" });
      setPhoto(null);
      load();
    } finally { setBusy(false); }
  };

  const remove = async (s: Staff) => {
    if (!confirm(`Supprimer le compte ${s.username} (${s.prenom} ${s.nom}) ?`)) return;
    const j = await adminApi("delete_staff", { staff_id: s.id });
    if (!j.ok) { onNotice("Erreur : " + j.reason); return; }
    load();
  };

  const resetPassword = async () => {
    if (!resetting) return;
    if (newPassword.length < 10) {
      onNotice("Le mot de passe doit contenir au moins 10 caractères."); return;
    }
    setBusy(true);
    try {
      const j = await adminApi("reset_staff_password", { staff_id: resetting.id, password: newPassword });
      if (!j.ok) { onNotice("Erreur : " + j.reason); return; }
      const loginPath = ROLE_LOGIN_PATH[resetting.role] ?? "/employe";
      onNotice(`Mot de passe de ${resetting.username} modifié · connexion sur ${loginPath}`);
      setCredentials({ name: `${resetting.prenom} ${resetting.nom}`.trim(), username: resetting.username, password: newPassword, loginPath });
      setResetting(null); setNewPassword("");
    } finally { setBusy(false); }
  };

  const startEdit = (member: Staff) => {
    setResetting(null); setShow(false); setCredentials(null);
    setEditing(member);
    setEf({ nom: member.nom ?? "", prenom: member.prenom ?? "", email: member.email ?? "", phone: member.phone ?? "", id_number: member.id_number ?? "",
      username: member.username ?? "", password: "", pickup_ville_id: member.pickup_ville_id ?? "" });
  };
  const setE = (k: keyof typeof ef) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setEf({ ...ef, [k]: e.target.value });
  const saveEdit = async () => {
    if (!editing) return;
    if (!ef.username.trim()) { onNotice("Nom d'utilisateur obligatoire."); return; }
    if (ef.password && ef.password.length < 10) { onNotice("Le mot de passe doit contenir au moins 10 caractères."); return; }
    if (editing.role === "agent_retrait" && !ef.pickup_ville_id) { onNotice("Chwazi zòn/pwen rekiperasyon ajan an."); return; }
    setBusy(true);
    try {
      const j = await adminApi("update_staff", { staff_id: editing.id, ...ef });
      if (!j.ok) { onNotice("Erreur : " + j.reason); return; }
      const loginPath = ROLE_LOGIN_PATH[editing.role] ?? "/employe";
      onNotice(`Compte "${ef.username.trim()}" mis à jour.`);
      if (ef.password || ef.username.trim() !== editing.username) {
        setCredentials({ name: `${ef.prenom} ${ef.nom}`.trim(), username: ef.username.trim(), password: ef.password, loginPath });
      }
      setEditing(null);
      load();
    } finally { setBusy(false); }
  };
  /** Mot de passe facile à dicter : lettres et chiffres sans caractères qui se confondent. */
  const generatePassword = () => {
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const buf = new Uint32Array(10);
    crypto.getRandomValues(buf);
    return Array.from(buf, (n) => chars[n % chars.length]).join("");
  };
  const copyCredentials = async () => {
    if (!credentials) return;
    const text = `Nom d'utilisateur : ${credentials.username}${credentials.password ? `\nMot de passe : ${credentials.password}` : ""}\nConnexion : ${window.location.origin}${credentials.loginPath}`;
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch { /* noop */ }
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
          <h2 className="text-[15px] font-bold text-ink">Personnel et agents de remise</h2>
          <button className="btn" onClick={() => setShow((s) => !s)}>+ Nouveau compte</button>
      </div>

      {show && (
        <div className="card p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <label className="block"><span className="text-xs font-medium text-slate-500">Nom *</span>
              <input className="input mt-1" value={f.nom} onChange={set("nom")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Prénom *</span>
              <input className="input mt-1" value={f.prenom} onChange={set("prenom")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Email</span>
              <input className="input mt-1" value={f.email} onChange={set("email")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Téléphone</span>
              <input className="input mt-1" value={f.phone} onChange={set("phone")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">No Passeport / Carte d&apos;identité</span>
              <input className="input mt-1" value={f.id_number} onChange={set("id_number")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Photo Passeport / CIN</span>
              <input type="file" accept="image/*,.pdf" className="input mt-1 !py-1.5"
                onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Nom d&apos;utilisateur *</span>
              <input className="input mt-1" value={f.username} onChange={set("username")} placeholder="Ex. jean.baptiste" autoCapitalize="none" /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Mot de passe * (10+)</span>
              <span className="mt-1 flex gap-2"><input type="text" className="input min-w-0 flex-1 font-mono" value={f.password} onChange={set("password")} autoComplete="new-password" autoCapitalize="none" />
                <button type="button" className="btn btn-ghost shrink-0" onClick={() => setF({ ...f, password: generatePassword() })}>Générer</button></span></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Rôle</span>
              <select className="input mt-1" value={f.role} onChange={set("role")}>
                <option value="employe">Employé</option>
                <option value="agent_retrait">Agent de remise</option>
                <option value="agent_reception">Agent de réception</option>
                <option value="comptable">Comptable</option>
                <option value="dokasav">Partenaire Dokasav (ses clients seulement)</option>
                <option value="admin">Administrateur</option>
              </select></label>
            {f.role === "agent_retrait" && <label className="block"><span className="text-xs font-medium text-slate-500">Zone / agence *</span>
              <select className="input mt-1" value={f.pickup_ville_id} onChange={set("pickup_ville_id")}>
                <option value="">Choisir une zone</option>
                {zones.filter((v) => v.active).map((v) => <option key={v.id} value={v.id ?? ""}>{v.name}</option>)}
              </select>
              <span className="mt-1 block text-[11px] text-slate-500">L&apos;agent ne verra que les colis disponibles des clients de cette zone.</span>
            </label>}
          </div>
          <div className="flex gap-3">
            <BusyButton className="btn" onClick={save} busy={busy} busyLabel="Création…">Enregistrer</BusyButton>
            <button className="btn btn-ghost" onClick={() => setShow(false)}>Annuler</button>
          </div>
        </div>
      )}

      {credentials && (
        <div className="card p-4 border border-emerald-200 bg-emerald-50/60 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-navy">Identifiants de connexion{credentials.name ? ` · ${credentials.name}` : ""}</p>
              <p className="text-xs text-mute mt-0.5">Copiez le mot de passe. Il ne sera plus affiché.</p>
            </div>
            <button className="text-slate-400 hover:text-slate-600 text-xs" onClick={() => setCredentials(null)} aria-label="Fermer">✕</button>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            <div className="rounded-lg bg-white px-3 py-2"><p className="text-[11px] text-mute">Nom d&apos;utilisateur</p><p className="font-mono text-base font-bold text-navy break-all">{credentials.username}</p></div>
            <div className="rounded-lg bg-white px-3 py-2"><p className="text-[11px] text-mute">Mot de passe</p><p className="font-mono text-base font-bold text-navy break-all">{credentials.password || "inchangé"}</p></div>
            <div className="rounded-lg bg-white px-3 py-2"><p className="text-[11px] text-mute">Page de connexion</p><p className="font-mono text-sm font-semibold text-navy break-all">{credentials.loginPath}</p></div>
          </div>
          <button className="btn" onClick={() => void copyCredentials()}>{copied ? "Copié ✓" : "Copier les identifiants"}</button>
        </div>
      )}

      {editing && (
        <div className="card p-5 space-y-4 border border-blue-200">
          <div>
            <p className="text-sm font-bold text-navy">Modifier le compte « {editing.username} »</p>
            <p className="text-xs text-mute mt-0.5">{ROLE_LABEL[editing.role] ?? "Employé"} · laissez le mot de passe vide pour le garder.</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <label className="block"><span className="text-xs font-medium text-slate-500">Nom</span>
              <input className="input mt-1" value={ef.nom} onChange={setE("nom")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Prénom</span>
              <input className="input mt-1" value={ef.prenom} onChange={setE("prenom")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Email</span>
              <input className="input mt-1" value={ef.email} onChange={setE("email")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">Téléphone</span>
              <input className="input mt-1" value={ef.phone} onChange={setE("phone")} /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500">No Passeport / Carte d&apos;identité</span>
              <input className="input mt-1" value={ef.id_number} onChange={setE("id_number")} /></label>
            {editing.role === "agent_retrait" && <label className="block"><span className="text-xs font-medium text-slate-500">Zone / agence *</span>
              <select className="input mt-1" value={ef.pickup_ville_id} onChange={setE("pickup_ville_id")}>
                <option value="">Choisir une zone</option>
                {zones.filter((v) => v.active || v.id === ef.pickup_ville_id).map((v) => <option key={v.id} value={v.id ?? ""}>{v.name}</option>)}
              </select></label>}
            <label className="block"><span className="text-xs font-medium text-slate-500">Nom d&apos;utilisateur (connexion) *</span>
              <input className="input mt-1 font-mono" value={ef.username} onChange={setE("username")} autoCapitalize="none" /></label>
            <label className="block md:col-span-2"><span className="text-xs font-medium text-slate-500">Nouveau mot de passe (optionnel, 10+)</span>
              <span className="mt-1 flex gap-2"><input type="text" className="input min-w-0 flex-1 font-mono" value={ef.password} onChange={setE("password")} autoComplete="new-password" autoCapitalize="none" placeholder="Laisser vide pour ne pas changer" />
                <button type="button" className="btn btn-ghost shrink-0" onClick={() => setEf({ ...ef, password: generatePassword() })}>Générer</button></span></label>
          </div>
          <div className="flex gap-3">
            <BusyButton className="btn" onClick={saveEdit} busy={busy} busyLabel="Enregistrement…">Enregistrer les modifications</BusyButton>
            <button className="btn btn-ghost" onClick={() => setEditing(null)} disabled={busy}>Annuler</button>
          </div>
        </div>
      )}

      {resetting && (
        <div className="card p-4 border border-amber-200 bg-amber-50/50 space-y-3">
          <div>
            <p className="text-sm font-bold text-navy">Réinitialiser le mot de passe</p>
            <p className="text-xs text-mute mt-0.5">Nouveau mot de passe pour <b>{resetting.prenom} {resetting.nom}</b> ({resetting.username}).</p>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input type="text" className="input flex-1 font-mono" value={newPassword} autoComplete="new-password" autoCapitalize="none"
              placeholder="Nouveau mot de passe" onChange={(event) => setNewPassword(event.target.value)} />
            <button type="button" className="btn btn-ghost" onClick={() => setNewPassword(generatePassword())} disabled={busy}>Générer</button>
            <BusyButton className="btn" onClick={resetPassword} busy={busy} disabled={newPassword.length < 10}
              busyLabel="Mise à jour…">
              Enregistrer le mot de passe
            </BusyButton>
            <button className="btn btn-ghost" onClick={() => { setResetting(null); setNewPassword(""); }} disabled={busy}>Annuler</button>
          </div>
        </div>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr>{["Utilisateur", "Nom", "Rôle", "Zone", "Téléphone", "Pièce", ""].map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
          <tbody>
            {list.length === 0 ? (
              <tr><td colSpan={7} className="text-center py-8 text-slate-400">Aucun compte.</td></tr>
            ) : list.map((s, i) => (
              <tr key={s.id} className={i % 2 ? "bg-mist" : ""}>
                <td className="td font-bold text-navy">{s.username}</td>
                <td className="td">{s.prenom} {s.nom}</td>
                <td className="td"><span className={`badge ${s.role === "admin" ? "bg-blue-100 text-blue-700" : s.role === "agent_retrait" ? "bg-orange-100 text-orange-700" : s.role === "agent_reception" ? "bg-purple-100 text-purple-700" : s.role === "comptable" ? "bg-amber-100 text-amber-800" : s.role === "dokasav" ? "bg-sky-100 text-sky-800" : "bg-emerald-100 text-emerald-700"}`}>
                  {ROLE_LABEL[s.role] ?? "Employé"}</span></td>
                <td className="td text-xs">{s.role === "agent_retrait" ? (zones.find((v) => v.id === s.pickup_ville_id)?.name ?? "À configurer") : "·"}</td>
                <td className="td">{s.phone}</td>
                <td className="td text-xs">{s.id_number}{s.id_photo_url && <> · <button type="button" className="text-navy underline" onClick={() => void openStaffDoc(s.id_photo_url)}>foto</button></>}</td>
                <td className="td text-right space-x-2">
                  <button className="text-navy hover:text-accent text-xs font-semibold" onClick={() => startEdit(s)}>
                    Modifier
                  </button>
                  <button className="text-navy hover:text-accent text-xs font-semibold" onClick={() => { setEditing(null); setCredentials(null); setResetting(s); setNewPassword(""); }}>
                    Réinitialiser
                  </button>
                  <button className="text-slate-400 hover:text-red-600 text-xs" onClick={() => remove(s)}>✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ============ NOTIFICATIONS EMAIL — dyagnostik + tès (admin sèlman) ============
// Poukisa: imèl "Reçu à Miami" / "Disponible" yo pati atravè Resend. Lè yo pa
// rive kliyan yo, se prèske toujou konfigirasyon (RESEND_API_KEY absan, domèn
// poko verifye sou Resend, DNS manke). Seksyon sa a rele /api/notify ak
// { probe } pou montre rezon egzat la — san bezwen gade lòg Vercel.
interface EmailDiag {
  resend_key_present: boolean;
  email_from: string;
  from_domain: string;
  from_is_default: boolean;
  domain_matches_expected: boolean;
  vapid_ready?: boolean;
  firebase_present?: boolean;
  firebase_project?: string;
}

// ================= PWOGRAM AFFILIATION (admin sèlman) =================
function AffiliateSettingsSection({ onNotice }: { onNotice: (s: string) => void }) {
  const [amount, setAmount] = useState("10");
  const [pdfUrl, setPdfUrl] = useState("");
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getSettings().then((s) => {
      setAmount(s.affiliate_commission_amount || "10");
      setPdfUrl(s.affiliate_contract_pdf_url || "");
    });
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      let url = pdfUrl;
      if (pdfFile) {
        const check = validateUpload(pdfFile, "pdf");
        if (!check.ok) { onNotice(check.reason ?? "Fichier refusé."); return; }
        const path = storagePath(check.filename, "affiliate-contracts/");
        const { error } = await supabase.storage.from("staff-docs")
          .upload(path, pdfFile, { upsert: false, contentType: "application/pdf" });
        if (error) { onNotice("Erreur d’envoi : " + error.message); return; }
        url = supabase.storage.from("staff-docs").getPublicUrl(path).data.publicUrl;
      }
      await setSetting("affiliate_commission_amount", String(Number(amount) || 10));
      await setSetting("affiliate_contract_pdf_url", url);
      setPdfUrl(url); setPdfFile(null);
      onNotice("Programme d’affiliation enregistré");
    } catch (error) { onNotice("Erreur : " + safeMessage(error)); }
    finally { setBusy(false); }
  };

  return (
    <section className="card p-6 space-y-3">
      <h2 className="text-[15px] font-bold text-ink">Programme d’affiliation</h2>
      <label className="block max-w-xs">
        <span className="text-xs text-slate-600">Commission par facture qualifiée (USD)</span>
        <input className="input mt-1" type="number" step="0.01" min="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label className="block">
        <span className="text-xs text-slate-600">Contrat affilié PDF</span>
        <input className="input mt-1" type="file" accept="application/pdf" onChange={(e) => setPdfFile(e.target.files?.[0] ?? null)} />
        {pdfUrl && !pdfFile && (
          <a href={pdfUrl} onClick={(e) => { e.preventDefault(); void openStaffDoc(pdfUrl); }} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs font-semibold text-accent hover:underline">
            Voir le contrat actuellement enregistré
          </a>
        )}
      </label>
      <BusyButton className="btn" onClick={save} busy={busy} busyLabel="Enregistrement…">Enregistrer</BusyButton>
    </section>
  );
}

const NL = String.fromCharCode(10);

/** Conseils imprimés en bas de chaque facture PDF (un conseil par ligne). */
function InvoiceAdviceSection({ onNotice }: { onNotice: (s: string) => void }) {
  const [text, setText] = useState("");
  const [patent, setPatent] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void getSettings().then((s) => {
      setText(parseInvoiceAdvice(s[INVOICE_ADVICE_KEY]).join(NL));
      setPatent(s[INVOICE_PATENT_KEY] ?? "");
      setLoaded(true);
    });
  }, []);
  const lines = () => text.split(NL).map((l) => l.trim()).filter(Boolean);
  const count = lines().length;
  const save = async () => {
    setBusy(true);
    try {
      await setSetting(INVOICE_ADVICE_KEY, lines().join(NL));
      await setSetting(INVOICE_PATENT_KEY, patent.trim());
      onNotice("Enregistré · visible sur les prochaines factures");
    } catch (error) { onNotice("Erreur : " + safeMessage(error)); }
    finally { setBusy(false); }
  };
  return (
    <section className="card p-6 space-y-3">
      <h2 className="text-[15px] font-bold text-ink">Facture : patente et conseils</h2>
      <label className="block">
        <span className="text-xs font-medium text-slate-500">Numéro de patente (en tête de facture)</span>
        <input className="input mt-1" value={patent} onChange={(e) => setPatent(e.target.value)} disabled={!loaded} placeholder="Numéro de patente" />
        <span className="mt-1 block text-[11px] text-slate-400">Laissé vide, aucune ligne Patente n'apparaît sur les factures.</span>
      </label>
      <textarea className="input min-h-[220px] font-normal leading-relaxed" value={text} onChange={(e) => setText(e.target.value)} disabled={!loaded} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn" disabled={busy || !loaded} onClick={() => void save()}>{busy ? "Enregistrement…" : "Enregistrer"}</button>
        <button type="button" className="btn btn-ghost border border-line" disabled={busy} onClick={() => setText(DEFAULT_INVOICE_ADVICE.join(NL))}>Conseils proposés par défaut</button>
        <span className="text-xs text-slate-500">{count} conseil{count > 1 ? "s" : ""}{count > 20 ? " (les 20 premiers seront imprimés)" : ""}</span>
      </div>
    </section>
  );
}

function EmailNotificationsSection() {
  const [diag, setDiag] = useState<EmailDiag | null>(null);
  const [testTo, setTestTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);
  useNoticeToast(result ? { ok: result.ok, text: result.msg } : null, setResult);

  const callProbe = async (probe: "diag" | "test" | "sample", to?: string, sample?: "recu_miami" | "disponible") => {
    const { data } = await supabase.auth.getSession();
    const res = await fetch("/api/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ probe, to, sample, token: data.session?.access_token ?? "" }),
    });
    return res.json();
  };

  /** Voye VRÈ modèl imèl kliyan an (fo done) pou wè jan li parèt sou telefòn. */
  const sendSample = async (sample: "recu_miami" | "disponible") => {
    setBusy(true); setResult(null);
    try {
      const j = await callProbe("sample", testTo.trim(), sample);
      setResult(j?.ok
        ? { ok: true, msg: `Exemple envoyé à ${j.to}. Ouvrez ce message sur votre téléphone (vérifiez aussi le dossier des courriers indésirables).` }
        : { ok: false, msg: j?.error || j?.reason || "Échec inconnu." });
    } catch (e) {
      setResult({ ok: false, msg: "Erreur réseau : " + (e instanceof Error ? e.message : String(e)) });
    } finally { setBusy(false); }
  };

  useEffect(() => {
    callProbe("diag").then((j) => { if (j?.config) setDiag(j.config as EmailDiag); }).catch(() => {});
  }, []);

  const runTest = async () => {
    setBusy(true); setResult(null);
    try {
      const j = await callProbe("test", testTo.trim());
      if (j?.config) setDiag(j.config as EmailDiag);
      if (j?.ok) {
        setResult({ ok: true, msg: `Envoyé à ${j.to}. Vérifiez la boîte de réception ET le dossier des courriers indésirables.` });
      } else {
        setResult({ ok: false, msg: j?.error || j?.reason || "Échec inconnu." });
      }
    } catch (e) {
      setResult({ ok: false, msg: "Erreur réseau : " + (e instanceof Error ? e.message : String(e)) });
    } finally { setBusy(false); }
  };

  return (
    <section className="card p-6 space-y-3">
      <h2 className="text-[15px] font-bold text-ink">Notifications courriel</h2>

      {diag && (
        <div className="text-xs bg-mist rounded-lg px-3 py-2 space-y-1">
          <div>
            <b>Clé Resend :</b>{" "}
            {diag.resend_key_present
              ? <span className="text-emerald-700">✓ configurée</span>
              : <span className="text-red-600 font-semibold">✗ absente · aucun courriel ne part</span>}
          </div>
          <div><b>Expéditeur :</b> <code className="text-[11px]">{diag.email_from}</code>{diag.from_is_default && <span className="text-slate-400"> · valeur par défaut</span>}</div>
          <div>
            <b>Domaine :</b> <code className="text-[11px]">{diag.from_domain}</code>{" "}
            {!diag.domain_matches_expected && (
              <span className="text-amber-700">⚠ différent du domaine attendu · il doit être vérifié sur Resend</span>
            )}
          </div>
          <div>
            <b>Notifications navigateur (VAPID) :</b>{" "}
            {diag.vapid_ready ? <span className="text-emerald-700">✓ configurées</span> : <span className="text-red-600 font-semibold">✗ clés absentes · aucune notification navigateur</span>}
          </div>
          <div>
            <b>Notifications app Android (Firebase) :</b>{" "}
            {diag.firebase_present
              ? <span className={diag.firebase_project === "planning-with-ai-d1512" ? "text-emerald-700" : "text-red-600 font-semibold"}>
                  {diag.firebase_project === "planning-with-ai-d1512" ? "✓ configurées" : `✗ clé d'un autre projet Firebase (${diag.firebase_project || "inconnu"}) · l'app Android attend « planning-with-ai-d1512 »`}
                </span>
              : <span className="text-red-600 font-semibold">✗ FIREBASE_SERVICE_ACCOUNT_JSON absent · aucune notification dans l&apos;app Android</span>}
          </div>
        </div>
      )}

      <div className="flex gap-2 items-end flex-wrap">
        <label className="block">
          <span className="text-xs text-slate-600">Envoyer un courriel de test à</span>
          <input className="input mt-1" type="email" placeholder="votre@email.com"
            value={testTo} onChange={(e) => setTestTo(e.target.value)} />
        </label>
        <BusyButton className="btn" onClick={runTest} busy={busy} disabled={!testTo.trim()} busyLabel="Envoi…">
          Envoyer le test
        </BusyButton>
      </div>
      <div className="rounded-lg border border-line p-3">
        <p className="text-xs font-semibold text-navy">Voir le courriel que reçoivent les clients</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className="btn btn-ghost border border-line" disabled={busy || !testTo.trim()} onClick={() => void sendSample("recu_miami")}>Exemple « Reçu à Miami »</button>
          <button type="button" className="btn btn-ghost border border-line" disabled={busy || !testTo.trim()} onClick={() => void sendSample("disponible")}>Exemple « Disponible »</button>
        </div>
      </div>


      <details className="text-xs text-slate-500">
        <summary className="cursor-pointer font-semibold text-navy">Si le test échoue…</summary>
        <ol className="list-decimal ml-5 mt-2 space-y-1.5">
          <li><b>Clé absente</b> : Vercel → Settings → Environment Variables → ajouter <code>RESEND_API_KEY</code> et si besoin <code>EMAIL_FROM</code>, puis <b>Redeploy</b>.</li>
          <li><b>« mode test » / « domaine non vérifié »</b> : sur <code>resend.com/domains</code>, ajouter le domaine <code>{diag?.from_domain || "standacommercialsa.com"}</code> et publier les enregistrements DNS SPF + DKIM chez le registrar. Tant que ce n&apos;est pas fait, Resend n&apos;envoie qu&apos;à l&apos;adresse du compte Resend.</li>
          <li><b>Reçu, mais dans les courriers indésirables</b> : le domaine est vérifié mais DKIM/DMARC incomplets · complétez les enregistrements DNS.</li>
          <li><b>« client sans courriel »</b> : la fiche client n&apos;a pas d&apos;adresse électronique.</li>
        </ol>
      </details>
    </section>
  );
}

// ================= FILE D'ATTENTE DES NOTIFICATIONS (admin) =================
type OutboxLine = { id: string; customer_code: string; event: string; state: string; attempts: number; email_state: string | null; push_count: number; last_error: string | null; created_at: string; sent_at: string | null; next_attempt_at: string };
type DispatchRun = { at: string; groups: number; emails: number; pushes: number; retried: number; failed: number; skipped: number; errors?: string[] };

/**
 * Suivi des courriels et notifications envoyés automatiquement aux clients :
 * ce qui est parti, ce qui attend un nouvel essai, ce qui a échoué et pourquoi.
 */
function NotificationQueueSection() {
  const [lines, setLines] = useState<OutboxLine[] | null>(null);
  const [lastRun, setLastRun] = useState<DispatchRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useNoticeToast(message, setMessage);

  const load = async () => {
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const [{ data }, { data: run }] = await Promise.all([
      supabase.from("notification_outbox")
        .select("id, customer_code, event, state, attempts, email_state, push_count, last_error, created_at, sent_at, next_attempt_at")
        .gte("created_at", since).order("created_at", { ascending: false }).limit(1000),
      supabase.from("app_settings").select("value").eq("key", "notify_dispatch_last_run").maybeSingle(),
    ]);
    setLines((data ?? []) as OutboxLine[]);
    try { setLastRun(run?.value ? JSON.parse(String(run.value)) as DispatchRun : null); } catch { setLastRun(null); }
  };
  useEffect(() => { void load(); }, []);

  const dispatch = async (action: "run" | "retry_failed") => {
    setBusy(true);
    try {
      const { data } = await supabase.auth.getSession();
      const res = await fetch("/api/notify-dispatch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, token: data.session?.access_token ?? "" }),
      });
      const j = await res.json().catch(() => ({ ok: false, reason: "Réponse illisible." }));
      setMessage(j.ok
        ? { ok: true, text: `${j.emails} courriel(s) et ${j.pushes} notification(s) envoyés${j.retried ? `, ${j.retried} colis en attente d'un nouvel essai` : ""}${j.failed ? `, ${j.failed} échec(s)` : ""}.` }
        : { ok: false, text: j.reason || "Envoi impossible." });
      await load();
    } catch (e) {
      setMessage({ ok: false, text: "Erreur réseau : " + (e instanceof Error ? e.message : String(e)) });
    } finally { setBusy(false); }
  };

  const count = (state: string) => (lines ?? []).filter((line) => line.state === state).length;
  const problems = (lines ?? []).filter((line) => line.state === "failed" || (line.state === "pending" && line.attempts > 0)).slice(0, 15);
  const waiting = (lines ?? []).filter((line) => line.state === "pending" || line.state === "processing");
  const oldestNew = waiting.filter((line) => line.attempts === 0)
    .reduce<string | null>((min, line) => (!min || line.created_at < min ? line.created_at : min), null);
  // Une notification jamais tentée depuis plus de 10 minutes : l'envoi automatique ne tourne pas.
  const stuck = !!oldestNew && Date.now() - Date.parse(oldestNew) > 10 * 60000;
  const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "·";

  return (
    <section className="card p-6 space-y-3">
      <h2 className="text-[15px] font-bold text-ink">Suivi des notifications clients</h2>
      <p className="text-sm text-[#475467]">7 derniers jours</p>
      {lines === null ? <Loader inline /> : lines.length === 0 && !lastRun ? (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">Aucune notification.</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
            {([["sent", "Envoyées", "text-emerald-700"], ["pending", "En attente", "text-navy"], ["failed", "Échouées", "text-red-600"], ["skipped", "Sans moyen de contact", "text-slate-500"]] as const).map(([state, label, cls]) => (
              <div key={state} className="rounded-lg bg-mist px-2 py-2.5">
                <p className={`text-lg font-extrabold tabular-nums ${cls}`}>{count(state) + (state === "pending" ? count("processing") : 0)}</p>
                <p className="text-[11px] text-slate-500">{label}</p>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-slate-500">
            Dernier passage de l&apos;envoi automatique : <b>{when(lastRun?.at ?? null)}</b>
            {lastRun ? ` · ${lastRun.emails} courriel(s), ${lastRun.pushes} notification(s)` : ""}
          </p>
          {stuck && (
            <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-800">
              Des notifications attendent depuis plus de 10 minutes : l&apos;envoi automatique ne tourne pas. Cliquez « Envoyer maintenant » ; si cela continue, vérifiez la tâche « standa-notify-dispatch » dans Supabase → Integrations → Cron.
            </p>
          )}
          {problems.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
              <p className="font-bold">À vérifier</p>
              <ul className="mt-1 space-y-0.5">
                {problems.map((line) => (
                  <li key={line.id}>
                    <b>{line.customer_code}</b> · {line.event === "recu_miami" ? "Reçu à Miami" : "Disponible"} · {when(line.created_at)} ·{" "}
                    {line.state === "failed" ? "échec définitif" : `nouvel essai ${when(line.next_attempt_at)}`} : {line.last_error || line.email_state || "erreur inconnue"}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <BusyButton className="btn" onClick={() => dispatch("run")} busy={busy} busyLabel="Envoi…">Envoyer maintenant</BusyButton>
        <button type="button" className="btn btn-ghost border border-line" disabled={busy || !count("failed")} onClick={() => void dispatch("retry_failed")}>Relancer les échecs ({count("failed")})</button>
        <button type="button" className="btn btn-ghost border border-line" disabled={busy} onClick={() => void load()}>Actualiser</button>
      </div>
    </section>
  );
}

// ================= API TOKENS (Extension Chrome — admin sèlman) =================
function ApiTokensSection({ onNotice }: { onNotice: (s: string) => void }) {
  const [tokens, setTokens] = useState<import("@/lib/db").ApiToken[]>([]);
  const [label, setLabel] = useState("Extension Chrome");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /*
   * ⚠️ KORÈKSYON — "peze Générer un token, sistèm nan pa fè anyen"
   * ─────────────────────────────────────────────────────────────
   * Se pa t yon bug lojik: kreyasyon an te vre fèt (oswa echwe) san pwoblèm.
   * Men SÈL repons vizyèl la (`onNotice`) te rann yon paragraf ki parèt
   * TOUT ANBA PAJ PARAMÈTRES LA — apre tout seksyon Employés la, ki long.
   * Yon admin ki klike bouton an nan mitan paj la pa t janm wè mesaj la:
   * li te deyò ekran an. Kat "✅ Nouvo token" a te gen menm pwoblèm nan.
   *
   * Kounye a chak rezilta (siksè OSWA erè) parèt ISIT LA, DIRÈKTEMAN anba
   * bouton an — pa gen tan pou li vwayaje jouk anba paj la.
   */
  const [localErr, setLocalErr] = useState<string | null>(null);
  useNoticeToast(localErr, setLocalErr, { tone: "error" });

  const load = async () => {
    const { getApiTokens } = await import("@/lib/db");
    setTokens(await getApiTokens());
  };
  useEffect(() => { load(); }, []);

  const create = async () => {
    setBusy(true); setLocalErr(null); setNewToken(null);
    try {
      const { createApiToken } = await import("@/lib/db");
      const t = await createApiToken(label);
      setNewToken(t);
      await load();
    } catch (e) {
      const msg = (e as { message?: string })?.message || "Création du token impossible.";
      setLocalErr(msg);
      onNotice("Erreur : " + msg);   // gade tou nan istorik jeneral la
    }
    finally { setBusy(false); }
  };

  const toggle = async (id: string, active: boolean) => {
    const { setApiTokenActive } = await import("@/lib/db");
    await setApiTokenActive(id, active); await load();
  };
  const remove = async (id: string) => {
    if (!confirm("Supprimer ce token ? Les extensions qui l’utilisent ne fonctionneront plus.")) return;
    const { deleteApiToken } = await import("@/lib/db");
    await deleteApiToken(id); await load();
  };

  return (
    <section className="card p-6 space-y-3">
      <h2 className="text-[15px] font-bold text-ink">API · Extension Chrome</h2>

      <div className="flex gap-2 items-end flex-wrap">
        <label className="block">
          <span className="text-xs text-slate-600">Non</span>
          <input className="input mt-1" value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <BusyButton className="btn" onClick={create} busy={busy} busyLabel="Création…">
          Générer un token
        </BusyButton>
      </div>

      {/* Repons DIRÈK, jis anba bouton an — pa gen mesaj ki disparèt nan lwen. */}

      {newToken && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
          <p className="text-xs font-bold text-emerald-800 mb-1">Nouveau token. Copiez-le, il ne sera plus affiché.</p>
          <code className="block bg-white border border-emerald-200 rounded px-2 py-1.5 text-xs break-all select-all">{newToken}</code>
          <button className="text-xs text-emerald-700 underline mt-1"
            onClick={() => { navigator.clipboard?.writeText(newToken); onNotice("Token copié"); }}>
            Copier le token
          </button>
        </div>
      )}

      {tokens.length > 0 && (
        <table className="w-full text-sm mt-2">
          <thead><tr className="text-left text-slate-500 text-xs border-b border-line">
            <th className="th">Non</th><th className="th">État</th><th className="th">Dernière utilisation</th><th className="th"></th>
          </tr></thead>
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id} className="border-b border-line/60">
                <td className="td">{t.label}</td>
                <td className="td">
                  <button className={t.active ? "text-emerald-600" : "text-slate-400"}
                    onClick={() => toggle(t.id, !t.active)}>
                    {t.active ? "● Actif" : "○ Inactif"}
                  </button>
                </td>
                <td className="td text-slate-500 text-xs">{t.last_used_at ? new Date(t.last_used_at).toLocaleString() : "·"}</td>
                <td className="td text-right">
                  <button className="text-slate-400 hover:text-red-600 text-xs" onClick={() => remove(t.id)}>✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Documents internes (compartiment privé) : le serveur fournit un lien de 5 minutes. */
async function openStaffDoc(url: string) {
  const tab = window.open("", "_blank");
  const j = await adminApi("staff_doc_url", { url });
  if (j?.ok && j.url) { if (tab) tab.location.href = j.url; else window.location.href = j.url; }
  else { tab?.close(); alert(j?.reason ?? "Document indisponible."); }
}
