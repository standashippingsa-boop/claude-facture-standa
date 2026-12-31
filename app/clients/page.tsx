"use client";
import PageHeader from "@/components/PageHeader";
import { useEffect, useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import RefreshButton from "@/components/RefreshButton";
import FilterConsole from "@/components/FilterConsole";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Pencil, Trash2, Plus, UserPlus, X, Copy, Check } from "@/components/icons";
import { DupGroup, deleteClient, findDuplicateGroups, getClients, getVilles, logAction, mergeClients, upsertClient, addDokasavClientCode } from "@/lib/db";
import { adminApi, useRole } from "@/lib/authx";
import { Client, Ville } from "@/lib/types";
import { dateFr } from "@/lib/utils";
import { fuzzyClientIds } from "@/lib/fuzzy";
import { openDepotWhatsApp } from "@/lib/whatsapp";
import { useRememberListContext, withReturnTo } from "@/lib/list-context";

import { useNoticeToast } from "@/lib/notify";
import { getAgences, type Agence } from "@/lib/agences";
import { pickupLabel, pickupLocationForCity } from "@/lib/pickup-location";
import { clientZoneFix, type ZoneFix } from "@/lib/client-zone";
import { supabase } from "@/lib/supabase";
import ClientEditDialog from "@/components/ClientEditDialog";
import { ergensMatcher } from "@/lib/invoice-brand";
const schema = z.object({
  customer_code: z.string().min(1, "Kòd obligatwa"),
  fullname: z.string().min(1, "Non obligatwa"),
  whatsapp: z.string().default(""),
  pickup_location: z.string().default(""),
  email: z.string().email("Email pa valid").or(z.literal("")).default(""),
  ville_id: z.string().min(1, "Chwazi vil kliyan an"),
  account_type: z.enum(["Personnel", "Business", "VIP"], { errorMap: () => ({ message: "Chwazi tip kont lan" }) }),
  // Kont VIP: pri pa liv pwòp kliyan an (obligatwa pou VIP).
  vip_price_per_lb: z.union([z.string(), z.number()]).optional()
}).superRefine((value, ctx) => {
  const price = Number(String(value.vip_price_per_lb ?? "").replace(",", "."));
  if (value.account_type === "VIP" && !(Number.isFinite(price) && price > 0)) {
    ctx.addIssue({ code: "custom", path: ["vip_price_per_lb"], message: "Encodez le prix VIP par livre (ex. 2,50)." });
  }
});
type Form = z.infer<typeof schema>;

export default function ClientsPage() {
  const pathname = usePathname() ?? "/clients";
  const [clients, setClients] = useState<Client[]>([]);
  const [villes, setVilles] = useState<Ville[]>([]);
  const [agences, setAgences] = useState<Agence[]>([]);
  // Contrôle des zones : clients dont la ville, la zone ou l'agence ne correspondent pas.
  const [zoneFixes, setZoneFixes] = useState<ZoneFix[] | null>(null);
  const [zoneBusy, setZoneBusy] = useState(false);
  const [editing, setEditing] = useState<Client | null>(null);
  const [editDialog, setEditDialog] = useState<Client | null>(null);
  const [showForm, setShowForm] = useState(false);
  // Nouveau client créé par STANDA pour Dokasav : il rejoint la liste Dokasav (compte VIP).
  const [forDokasav, setForDokasav] = useState(false);
  const [search, setSearch] = useState("");
  // Deux listes, même moteur : clients STANDA et clients Ergens (Dokasav, Blic, clients Dokasav).
  const [group, setGroup] = useState<"standa" | "ergens">("standa");
  const [ergensCodes, setErgensCodes] = useState("");
  const [cityF, setCityF] = useState("");
  const [accountTypeF, setAccountTypeF] = useState("");
  const [accountStatusF, setAccountStatusF] = useState("");
  const [fromF, setFromF] = useState("");
  const [toF, setToF] = useState("");
  useRememberListContext("clients", { search, cityF, accountTypeF, accountStatusF, fromF, toF }, (saved) => {
    const text = (name: string) => typeof saved[name] === "string" ? saved[name] : "";
    setSearch(text("search")); setCityF(text("cityF")); setAccountTypeF(text("accountTypeF"));
    setAccountStatusF(text("accountStatusF")); setFromF(text("fromF")); setToF(text("toF"));
  });
  const [notice, setNotice] = useState<string | null>(null);
  useNoticeToast(notice, setNotice);
  const [mcClient, setMcClient] = useState<Client | null>(null);  // modal "Créer un compte MCPACK"
  const [mcCopied, setMcCopied] = useState<string | null>(null);  // liy ki fèk kopye nan modal MCPACK la
  const copyMc = async (key: string, value: string) => {
    if (!value) return;
    try { await navigator.clipboard.writeText(value); }
    catch {
      const t = document.createElement("textarea"); t.value = value; document.body.appendChild(t);
      t.select(); try { document.execCommand("copy"); } catch { /* ignore */ } t.remove();
    }
    setMcCopied(key); window.setTimeout(() => setMcCopied((k) => (k === key ? null : k)), 1500);
  };
  const [mcCode, setMcCode] = useState("");
  // Apre aktivasyon: kredansyèl yo (pou montre + voye WhatsApp)
  const [creds, setCreds] = useState<{ client: Client; username: string; password: string } | null>(null);
  const { role } = useRole();
  const isAdmin = role === "admin";
  const [dups, setDups] = useState<DupGroup[] | null>(null);   // modal Fusionner
  const [primaryPick, setPrimaryPick] = useState<Record<string, string>>({});
  const [merging, setMerging] = useState(false);

  const scanDups = async () => {
    const g = await findDuplicateGroups();
    const picks: Record<string, string> = {};
    g.forEach((gr) => {
      const def = gr.clients.find((c) => c.customer_code) ?? gr.clients[0];
      picks[gr.key] = def.id!;
    });
    setPrimaryPick(picks);
    setDups(g);
  };

  const doMerge = async (gr: DupGroup) => {
    const primary = gr.clients.find((c) => c.id === primaryPick[gr.key]);
    if (!primary) return;
    const others = gr.clients.filter((c) => c.id !== primary.id);
    if (!confirm(`Fusionner ${gr.clients.length} kont (${gr.reason}) sou "${[primary.fullname, primary.surname].filter(Boolean).join(" ")}" ` +
      `(${primary.customer_code || "san kòd"})? Tout koli/fakti ap transfere, lòt kont yo ap efase.`)) return;
    setMerging(true);
    try {
      for (const sec of others) await mergeClients(primary, sec);
      setNotice(`✅ Fusion fèt · ${others.length} kont doub efase, tout done yo sou ${primary.customer_code || primary.fullname}.`);
      setDups((prev) => (prev ?? []).filter((x) => x.key !== gr.key));
      load();
    } catch (e: any) { setNotice("Erè fusion: " + e.message); }
    finally { setMerging(false); }
  };

  const { register, handleSubmit, reset, watch, setValue, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema) });

  const load = () => Promise.all([getClients(), getVilles(), getAgences().catch(() => [] as Agence[])])
    .then(([c, v, a]) => { setClients(c); setVilles(v); setAgences(a); })
    .catch((e) => setNotice("Erè: " + e.message));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    supabase.from("app_settings").select("value").eq("key", "mcpack_ergens_codes").maybeSingle()
      .then(({ data: row }: { data: { value?: string } | null }) => setErgensCodes(row?.value ?? ""));
  }, []);
  const isErgens = useMemo(() => ergensMatcher(ergensCodes), [ergensCodes]);
  const ergensOf = (c: Client) => isErgens(c.customer_code, [c.fullname, c.surname].filter(Boolean).join(" "));
  const ergensCount = clients.filter(ergensOf).length;

  const openNew = () => {
    const dokasav = group === "ergens" && isAdmin;
    setEditing(null); setForDokasav(dokasav);
    reset({ customer_code: "", fullname: "", whatsapp: "", pickup_location: "", email: "", ville_id: "", account_type: dokasav ? "VIP" : "Personnel", vip_price_per_lb: "" });
    setShowForm(true);
  };
  // Modification : fenêtre complète, recopie côté serveur dans colis, factures, retraits, connexion.
  const openEdit = (c: Client) => { if (c.id) { setShowForm(false); setEditDialog(c); return; } setEditing(c); reset({ ...c, email: c.email ?? "", ville_id: c.ville_id ?? "", account_type: c.account_type ?? "Personnel", vip_price_per_lb: c.vip_price_per_lb ? String(c.vip_price_per_lb) : "" }); setShowForm(true); };

  const onSubmit = async (f: Form) => {
    try {
      if (!editing && forDokasav && f.account_type !== "VIP") { setNotice("Un client Dokasav est un compte VIP : choisissez VIP et son prix par livre."); return; }
      await upsertClient({ ...f, id: editing?.id, vip_price_per_lb: f.account_type === "VIP" ? Number(String(f.vip_price_per_lb ?? "").replace(",", ".")) : null } as Client);
      let dokasavNote = "";
      if (!editing && forDokasav) {
        try { await addDokasavClientCode(f.customer_code); dokasavNote = " · ajouté aux clients Dokasav"; }
        catch (e: any) { dokasavNote = ` · ajout à Dokasav impossible (${e?.message ?? e}) : ajoutez le code dans Paramètres › MCPACK et intégrations`; }
      }
      setShowForm(false);
      setNotice(editing ? `Client ${f.customer_code} modifié.` : `Client ${f.customer_code} ajouté${dokasavNote}.`);
      load();
    } catch (e: any) {
      setNotice(e.message?.includes("duplicate") ? `Kòd "${f.customer_code}" egziste deja.` : "Erè: " + e.message);
    }
  };

  const saveMcCode = async () => {
    if (!mcClient || !mcCode.trim()) return;
    try {
      const j = await adminApi("activate_client", { client_id: mcClient.id, mc_code: mcCode.trim() });
      if (!j.ok) { setNotice("Erè: " + (j.reason ?? "aktivasyon echwe")); return; }
      // Sistèm nan: aktive + username = MC-XXXXX + modpas inisyal jenere otomatikman
      setCreds({
        client: { ...mcClient, customer_code: j.username, account_status: "Actif" },
        username: j.username,
        password: j.password
      });
      await logAction("Activation Client", `${mcClient.fullname} activé`, "", j.username);
      setMcClient(null); setMcCode("");
      load();
    } catch (e: any) {
      setNotice("Erè: " + (e.message ?? String(e)));
    }
  };

  /** 🔑 Bay yon nouvo modpas lè kliyan an bliye pa li. */
  const resetClientPassword = async (c: Client) => {
    if (!confirm(`Bay yon nouvo modpas pou ${c.fullname} (${c.customer_code})?`)) return;
    const j = await adminApi("reset_client_password", { client_id: c.id });
    if (!j.ok) { setNotice("Erè: " + (j.reason ?? "echwe")); return; }
    setCreds({ client: c, username: j.username, password: j.password });
  };

  /** Compare chaque client à sa ville et à l'agence de cette ville. */
  const checkZones = () => {
    const fixes = clients.filter((c) => c.customer_code || c.ville_id || c.city).map((c) => clientZoneFix(c, villes, agences));
    setZoneFixes(fixes.filter((fix) => fix.problem || Object.keys(fix.patch).length));
  };
  const applyZoneFixes = async () => {
    if (!zoneFixes) return;
    const todo = zoneFixes.filter((fix) => Object.keys(fix.patch).length && fix.client.id);
    if (!todo.length || !confirm(`Corriger ${todo.length} client(s) : ville, zone de récupération et agence ?`)) return;
    setZoneBusy(true);
    let done = 0; const failed: string[] = [];
    try {
      for (const fix of todo) {
        const { error } = await supabase.from("clients").update(fix.patch).eq("id", fix.client.id!);
        if (error) failed.push(fix.client.customer_code || fix.client.fullname); else done++;
      }
      await logAction("Zones clients corrigées", `${done} client(s) mis en correspondance ville → zone → agence${failed.length ? ` · échecs : ${failed.join(", ")}` : ""}`, "", "");
      setNotice(failed.length ? `${done} corrigé(s), ${failed.length} échec(s) : ${failed.join(", ")}` : `${done} client(s) corrigé(s).`);
      await load();
      setZoneFixes(null);
    } finally { setZoneBusy(false); }
  };

  const remove = async (c: Client) => {
    if (!confirm(`Efase client ${c.customer_code} · ${c.fullname}?`)) return;
    await deleteClient(c.id!); load();
  };

  const q = search.trim().toLowerCase();
  // Rechèch flou (fòt òtograf, aksan) : s'ajoute sou rechèch egzak la, li pa ranplase l.
  const fuzzyHits = useMemo(() => fuzzyClientIds(clients, q), [clients, q]);
  const filtered = clients.filter((c) => {
    if (ergensOf(c) !== (group === "ergens")) return false;
    const date = String(c.created_at ?? "").slice(0, 10);
    const status = c.account_status ?? "Actif";
    if (cityF && c.ville_id !== cityF) return false;
    if (accountTypeF && (c.account_type ?? "Personnel") !== accountTypeF) return false;
    if (accountStatusF && status !== accountStatusF) return false;
    if (fromF && date < fromF) return false;
    if (toF && date > toF) return false;
    return !q || (c.customer_code ?? "").toLowerCase().includes(q) ||
      c.fullname.toLowerCase().includes(q) || (c.surname ?? "").toLowerCase().includes(q) ||
      (c.email ?? "").toLowerCase().includes(q) || (c.phone ?? "").toLowerCase().includes(q) ||
      c.whatsapp.toLowerCase().includes(q) || (c.id ? fuzzyHits.has(c.id) : false);
  });
  const clearFilters = () => { setSearch(""); setCityF(""); setAccountTypeF(""); setAccountStatusF(""); setFromF(""); setToF(""); };

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <PageHeader title="Clients" count={clients.length || undefined} />
        <div className="flex flex-wrap gap-2 sm:gap-3">
          <button className="btn btn-ghost border border-line" onClick={scanDups} title="Detekte kliyan ki egziste 2 fwa">
          Fusionner les comptes
        </button>
        <button className="btn btn-ghost border border-line" onClick={checkZones} title="Ville, zone de récupération et agence de chaque client">Vérifier les zones</button>
        <RefreshButton onRefresh={load} />
        <button className="btn" onClick={openNew}><Plus size={15} /> Nouveau client</button>
        </div>
      </div>

      {zoneFixes && (
        <section className="card space-y-3 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-navy">Zones de récupération</h2>
              <p className="text-xs text-mute mt-0.5">La ville choisie décide de la zone (agent de remise) et de l&apos;agence. {zoneFixes.length === 0 ? "Tous les clients sont corrects." : ""}</p>
            </div>
            <div className="flex gap-2">
              {zoneFixes.some((fix) => Object.keys(fix.patch).length) && <button className="btn" disabled={zoneBusy} onClick={() => void applyZoneFixes()}>{zoneBusy ? "Correction…" : `Corriger ${zoneFixes.filter((fix) => Object.keys(fix.patch).length).length} client(s)`}</button>}
              <button className="btn btn-ghost border border-line" onClick={() => setZoneFixes(null)} disabled={zoneBusy}>Fermer</button>
            </div>
          </div>
          {zoneFixes.length > 0 && <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr>{["Client", "Ville actuelle", "Agence actuelle", "Correction"].map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
              <tbody>{zoneFixes.map((fix) => (
                <tr key={fix.client.id ?? fix.client.customer_code}>
                  <td className="td"><b className="text-navy">{fix.client.customer_code || "·"}</b> <span className="text-xs text-mute">{fix.client.fullname}</span></td>
                  <td className="td text-xs">{fix.client.ville?.name ?? fix.client.city ?? "·"}</td>
                  <td className="td text-xs">{fix.client.pickup_location || "·"}</td>
                  <td className="td text-xs">{Object.keys(fix.patch).length
                    ? <span className="text-emerald-700 font-semibold">→ {fix.ville?.name}{fix.pickup ? ` · ${fix.pickup}` : ""}</span>
                    : null}
                    {fix.problem && <span className="block text-amber-700">{fix.problem}</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>}
        </section>
      )}

      <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Liste de clients">
        {([["standa", "Clients STANDA", clients.length - ergensCount], ["ergens", "Clients Ergens", ergensCount]] as const).map(([key, label, n]) => (
          <button key={key} type="button" role="tab" aria-selected={group === key} onClick={() => setGroup(key)}
            className={`rounded-lg px-4 py-2 text-sm font-bold transition ${group === key ? "bg-navy text-white" : "border border-line bg-white text-navy hover:border-navy/40"}`}>
            {label} <span className={group === key ? "text-white/70" : "text-mute"}>({n})</span>
          </button>
        ))}
        {group === "ergens" && <span className="text-xs text-mute">Dokasav, Blic Express et les clients Dokasav (Paramètres, MCPACK & Ergens). Leur argent est suivi à part du budget STANDA.</span>}
      </div>

      <FilterConsole query={search} onQueryChange={setSearch} queryPlaceholder="Code, nom, téléphone, WhatsApp, courriel…"
        resultCount={filtered.length} onClear={clearFilters}
        fields={[
          { key: "city", label: "Ville", type: "select", value: cityF, onChange: setCityF, options: villes.flatMap((ville) => ville.id ? [{ value: ville.id, label: ville.name }] : []) },
          { key: "type", label: "Type de compte", type: "select", value: accountTypeF, onChange: setAccountTypeF, options: [{ value: "Personnel", label: "Personnel" }, { value: "Business", label: "Business" }, { value: "VIP", label: "VIP" }] },
          { key: "status", label: "Statut du compte", type: "select", value: accountStatusF, onChange: setAccountStatusF, options: Array.from(new Set(clients.map((client) => client.account_status || "Actif"))).map((value) => ({ value: value ?? "Actif", label: value ?? "Actif" })) },
          { key: "from", label: "Créé à partir du", type: "date", value: fromF, onChange: setFromF },
          { key: "to", label: "Créé jusqu'au", type: "date", value: toF, onChange: setToF },
        ]} />

      {editDialog && (
        <ClientEditDialog client={editDialog} onClose={() => setEditDialog(null)}
          onSaved={(_code, message) => { setEditDialog(null); setNotice(message); void load(); }} />
      )}

      {showForm && (
        <form onSubmit={handleSubmit(onSubmit)} className="card p-5">
          <h2 className="text-sm font-bold text-navy uppercase tracking-wide mb-4">
            {editing ? `Modifier ${editing.customer_code}` : "Nouveau client"}
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {([["customer_code", "Code client *", "Ex: 36191"],
               ["fullname", "Nom complet *", "Ex. : Jean Baptiste"],
               ["whatsapp", "WhatsApp", "Ex: +509 3712 3456"],
               ["email", "Email", "ex@mail.com"]] as const).map(([k, label, ph]) => (
              <label key={k} className="block">
                <span className="text-xs font-medium text-slate-500">{label}</span>
                <input className="input mt-1" placeholder={ph} {...register(k)} />
                {errors[k] && <span className="text-xs text-red-600">{errors[k]!.message}</span>}
              </label>
            ))}
            <label className="block">
              <span className="text-xs font-medium text-slate-500">Ville *</span>
              <select className="input mt-1" {...register("ville_id")}>
                <option value="">Chwazi vil la</option>
                {villes.filter((v) => v.active || v.id === editing?.ville_id).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}{!v.active ? " · inactif" : ""}
                  </option>
                ))}
              </select>
              {errors.ville_id && <span className="text-xs text-red-600">{errors.ville_id.message}</span>}
              {villes.length === 0 && (
                <span className="text-xs text-amber-600">Poko gen vil · ajoute yo nan Paramètres &gt; Tarification.</span>
              )}
            </label>
            {(() => {
              // Agence déduite de la ville (pas de saisie libre) : enregistrée automatiquement.
              const ville = villes.find((v) => v.id === watch("ville_id"));
              const agency = ville ? pickupLocationForCity(ville.name, agences) : null;
              return <div className="block">
                <span className="text-xs font-medium text-slate-500">Lieu de récupération (automatique)</span>
                <p className={`input mt-1 flex items-center ${agency ? "bg-slate-50 text-navy font-semibold" : "bg-amber-50 text-amber-800"}`}>
                  {!ville ? "Choisissez la ville" : agency ? pickupLabel(agency) : `Aucune agence active pour ${ville.name}`}
                </p>
              </div>;
            })()}
            <label className="block">
              <span className="text-xs font-medium text-slate-500">Type de compte *</span>
              <select className="input mt-1" {...register("account_type")}>
                <option value="Personnel">Personnel</option>
                <option value="Business">Business</option>
                {/* VIP : seul l'administrateur attribue ce tarif. */}
                {(isAdmin || editing?.account_type === "VIP") && <option value="VIP">VIP (tarif spécial)</option>}
              </select>
              {errors.account_type && <span className="text-xs text-red-600">{errors.account_type.message}</span>}
            </label>
            {watch("account_type") === "VIP" && (
              <label className="block">
                <span className="text-xs font-medium text-slate-500">Prix VIP par livre (USD) *</span>
                <input className="input mt-1" type="number" inputMode="decimal" step="0.01" min="0.01" placeholder="ex. 2.50"
                  readOnly={!isAdmin} {...register("vip_price_per_lb")} />
                <span className="mt-0.5 block text-[11px] text-slate-500">Poids additionnés comme Business · pas de tarif petit colis · pas de taxe fixe.{!isAdmin && " Seul l'administrateur peut modifier ce prix."}</span>
                {errors.vip_price_per_lb && <span className="text-xs text-red-600">{String(errors.vip_price_per_lb.message ?? "")}</span>}
              </label>
            )}
          </div>
          {!editing && isAdmin && (
            <label className="mt-4 flex items-center gap-2 text-sm font-semibold text-navy">
              <input type="checkbox" className="h-4 w-4" checked={forDokasav}
                onChange={(e) => { setForDokasav(e.target.checked); if (e.target.checked) setValue("account_type", "VIP"); }} />
              Client Dokasav (compte VIP, visible dans l’espace Dokasav)
            </label>
          )}
          <div className="mt-4 flex gap-3">
            <button type="submit" className="btn" disabled={isSubmitting}>
              {isSubmitting ? "Enregistrement..." : "Enregistrer"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setShowForm(false)}>Annuler</button>
          </div>
        </form>
      )}

      <div className="card overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr>
            {["Code", "Nom", "Statut", "Type", "Ville", "WhatsApp", "Lieu de récupération", "Email", "Créé le", ""].map((h) => (
              <th key={h} className="thc">{h}</th>))}
          </tr></thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={10} className="text-center py-10 text-mute">Aucun client.</td></tr>
            ) : filtered.map((c, i) => (
              <tr key={c.id} className={i % 2 ? "bg-mist" : ""}>
                <td className="tdc whitespace-nowrap font-bold text-navy">
                  {c.customer_code ? (
                    <Link className="hover:underline" href={withReturnTo(`/clients/${encodeURIComponent(c.customer_code)}`, pathname)}>
                      {c.customer_code}
                    </Link>
                  ) : <span className="text-slate-400 font-normal text-xs">pa gen kòd</span>}
                </td>
                <td className="tdc max-w-[130px] truncate" title={[c.fullname, c.surname].filter(Boolean).join(" ")}>
                  {c.import_new && (
                    <span className="mr-1.5 inline-block h-2.5 w-2.5 rounded-full bg-red-500 align-middle"
                      title="Nouveau client : créé par l'import des colis (n'était pas enregistré)" aria-label="Nouveau client importé" />
                  )}
                  {[c.fullname, c.surname].filter(Boolean).join(" ")}</td>
                <td className="tdc">
                  <span className={`badge ${c.account_status === "Actif" || !c.account_status
                    ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
                    {c.account_status ?? "Actif"}
                  </span>
                </td>
                <td className="tdc">
                  <span className={`badge ${c.account_type === "VIP" ? "bg-amber-100 text-amber-800" : c.account_type === "Business"
                    ? "bg-purple-100 text-purple-700" : "bg-slate-100 text-slate-600"}`}>
                    {c.account_type ?? "Personnel"}{c.account_type === "VIP" && c.vip_price_per_lb ? ` · ${Number(c.vip_price_per_lb).toFixed(2)}/lb` : ""}
                  </span>
                </td>
                <td className="tdc">
                  {c.ville ? (
                    <span className={`badge ${c.ville.active ? "bg-blue-50 text-navy" : "bg-slate-200 text-slate-500"}`}>
                      {c.ville.name}
                    </span>
                  ) : <span className="text-xs text-amber-600">Aucune ville</span>}
                </td>
                <td className="tdc">{c.whatsapp}</td>
                <td className="tdc">{c.pickup_location}</td>
                <td className="tdc">{c.email}</td>
                <td className="tdc">{dateFr(c.created_at)}</td>
                <td className="tdc text-right whitespace-nowrap">
                  {!c.customer_code ? (
                    <button className="btn !py-0.5 !px-2 !text-[11px] mr-1"
                      title="Wè enfòmasyon yo epi antre kòd MC a"
                      onClick={() => { setMcClient(c); setMcCode(""); }}>
                      <UserPlus size={12} /> MCPACK
                    </button>
                  ) : (
                    <>
                      {(c.whatsapp || c.phone) && (
                        <button className="mr-2 text-lg" title="📲 Voye adrès depo sou WhatsApp"
                          onClick={() => openDepotWhatsApp(c)}>📲</button>
                      )}
                      <button className="mr-2" title="🔑 Bay kliyan an yon nouvo modpas"
                        onClick={() => resetClientPassword(c)}>🔑</button>
                    </>
                  )}
                  <button className="text-navy hover:text-navy-light mr-3" onClick={() => openEdit(c)}><Pencil size={15} /></button>
                  {role === "admin" && (
                    <button className="text-slate-400 hover:text-red-600" onClick={() => remove(c)}><Trash2 size={15} /></button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>


      {/* ===== Modal: Fusionner les comptes (V7.2) ===== */}
      {dups !== null && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
          onClick={() => setDups(null)}>
          <div className="card p-6 max-w-2xl w-full max-h-[90vh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide">🔗 Fusionner les comptes</h2>
              <button className="text-slate-400 hover:text-navy" onClick={() => setDups(null)}><X size={18} /></button>
            </div>
            {dups.length === 0 ? (
              <p className="text-sm text-slate-500 py-6 text-center">✅ Pa gen okenn kliyan an doub · tout kont yo pwòp.</p>
            ) : dups.map((gr) => (
              <div key={gr.key} className="border border-line rounded-lg p-4 space-y-2">
                <p className="text-xs font-semibold text-amber-700">Menm {gr.reason} · chwazi kont pou KENBE a:</p>
                {gr.clients.map((c) => (
                  <label key={c.id} className="flex items-center gap-3 text-sm py-1 cursor-pointer">
                    <input type="radio" name={`g-${gr.key}`} checked={primaryPick[gr.key] === c.id}
                      onChange={() => setPrimaryPick((p) => ({ ...p, [gr.key]: c.id! }))} />
                    <span className="font-bold text-navy w-28">{c.customer_code || "san kòd"}</span>
                    <span className="flex-1 truncate">{[c.fullname, c.surname].filter(Boolean).join(" ")}</span>
                    <span className="text-xs text-slate-400 truncate max-w-[140px]">{c.email || c.whatsapp || c.phone}</span>
                    <span className={`badge ${c.account_status === "Actif" || !c.account_status
                      ? "bg-emerald-100 text-emerald-700" : "bg-amber-100 text-amber-700"}`}>
                      {c.account_status ?? "Actif"}</span>
                  </label>
                ))}
                <button className="btn !py-1.5 !text-xs" disabled={merging} onClick={() => doMerge(gr)}>
                  {merging ? "Ap fusione..." : "Fusionner ce groupe"}
                </button>
              </div>
            ))}
            <p className="text-[11px] text-slate-400">
              Koli, fakti ak retraits kont sekondè yo transfere sou kont ou kenbe a; answit kont doub yo efase.
              Anyen pa pèdi.
            </p>
          </div>
        </div>
      )}

      {/* ===== Modal: Kredansyèl kliyan (apre aktivasyon oswa reset) ===== */}
      {creds && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
          onClick={() => setCreds(null)}>
          <div className="card p-6 max-w-md w-full space-y-4" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-sm font-bold text-navy uppercase tracking-wide">
              ✅ Kont {[creds.client.fullname, creds.client.surname].filter(Boolean).join(" ")} aktive
            </h2>
            <div className="text-sm border border-line rounded-lg divide-y divide-line">
              <div className="flex justify-between gap-4 px-3 py-2">
                <span className="text-slate-500 text-xs">Nom d&apos;utilisateur</span>
                <span className="font-mono font-bold select-all">{creds.username}</span>
              </div>
              <div className="flex justify-between gap-4 px-3 py-2">
                <span className="text-slate-500 text-xs">Mot de passe</span>
                <span className="font-mono font-bold select-all">{creds.password}</span>
              </div>
            </div>
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              ⚠️ Modpas sa a parèt <b>yon sèl fwa</b>. Voye l bay kliyan an kounye a. Li rete valab
              jiskaske kliyan an chwazi chanje li nan espas pèsonèl li.
            </p>
            <div className="flex gap-3">
              {(creds.client.whatsapp || creds.client.phone) && (
                <button className="btn" onClick={() => openDepotWhatsApp(creds.client, creds.password)}>
                  📲 Voye adrès depo + kredansyèl yo
                </button>
              )}
              <button className="btn btn-ghost" onClick={() => setCreds(null)}>Fèmen</button>
            </div>
          </div>
        </div>
      )}

      {/* ===== Modal: Créer un compte MCPACK ===== */}
      {mcClient && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
          onClick={() => setMcClient(null)}>
          <div className="card p-6 max-w-lg w-full max-h-[90vh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-navy uppercase tracking-wide">
                Créer un compte MCPACK{[mcClient.fullname, mcClient.surname].filter(Boolean).join(" ")}
              </h2>
              <button className="text-slate-400 hover:text-navy" onClick={() => setMcClient(null)}><X size={18} /></button>
            </div>

            <div className="text-sm border border-line rounded-lg divide-y divide-line">
              {([["Non", mcClient.fullname],
                 ["Siyati", mcClient.surname ?? ""],
                 ["Imèl", mcClient.email ?? ""],
                 ["Telefòn", mcClient.phone ?? ""],
                 ["WhatsApp", mcClient.whatsapp],
                 ["Peyi", mcClient.country ?? ""],
                 ["Vil", [mcClient.city, mcClient.city2].filter(Boolean).join(" / ")],
                 ["Adrès", mcClient.address ?? ""],
                 ["Tip pyès", mcClient.id_type ?? ""],
                 ["Nimewo pyès", mcClient.id_number ?? ""]] as const)
                .map(([k, v]) => (
                <div key={k} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="text-slate-500 text-xs shrink-0">{k}</span>
                  <span className="ml-auto font-semibold text-right select-all break-all">{v || "·"}</span>
                  <button type="button" disabled={!v} onClick={() => copyMc(k, String(v ?? ""))}
                    aria-label={`Kopye ${k}`} title={`Kopye ${k}`}
                    className={`shrink-0 inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors disabled:opacity-30 ${mcCopied === k ? "border-emerald-500 bg-emerald-50 text-emerald-600" : "border-line text-navy hover:bg-navy/5"}`}>
                    {mcCopied === k ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
              ))}
            </div>

            <label className="block">
              <span className="text-xs font-semibold text-slate-600">Code MC *</span>
              <input className="input mt-1 font-mono" placeholder="Ex: MC-2547" value={mcCode}
                onChange={(e) => setMcCode(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && saveMcCode()} />
              <span className="text-[11px] text-slate-400">
                Lè w sove: kont lan vin <b>Actif</b> otomatikman epi bouton 📲 "Voye adrès depo" a ap parèt.
              </span>
            </label>

            <div className="flex gap-3">
              <button className="btn" onClick={saveMcCode} disabled={!mcCode.trim()}>Enregistrer le code</button>
              <button className="btn btn-ghost" onClick={() => setMcClient(null)}>Annuler</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
