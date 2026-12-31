/**
 * RÉCLAMATIONS DES CLIENTS DOKASAV (serveur, clé service).
 * ═════════════════════════════════════════════════════════
 * Les clients Dokasav font leurs réclamations depuis leur espace client, comme
 * ceux de STANDA. L'espace Dokasav les voit et les traite ici ; l'administration
 * STANDA peut aussi les traiter (/reclamations). L'appelant (app/api/dokasav-portal)
 * a déjà vérifié le rôle et fournit la liste des codes Dokasav.
 */
type Row = Record<string, any>;
type Fail = { ok: false; reason: string; status: number };

const STATUSES = ["En attente", "Créée", "Résolue", "Refusée"];
const COLUMNS = "id, customer_code, customer_name, ville, tracking_number, product_description, carrier, status, staff_note, handled_by, handled_at, created_at, updated_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const code = (value: unknown) => String(value ?? "").trim();

/** Réclamations des clients Dokasav, la plus récente d'abord. */
export async function dokasavClaims(db: any, codes: string[]): Promise<Row[]> {
  if (!codes.length) return [];
  const out: Row[] = [];
  for (let i = 0; i < codes.length; i += 300) {
    const { data, error } = await db.from("claims").select(COLUMNS).in("customer_code", codes.slice(i, i + 300))
      .order("created_at", { ascending: false }).limit(1000);
    if (error) throw error;
    out.push(...((data ?? []) as Row[]));
  }
  return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

/** Nombre de réclamations « En attente » (pastille du menu). */
export async function dokasavPendingClaims(db: any, codes: string[]): Promise<number> {
  if (!codes.length) return 0;
  let total = 0;
  for (let i = 0; i < codes.length; i += 300) {
    const { count, error } = await db.from("claims").select("id", { count: "exact", head: true })
      .in("customer_code", codes.slice(i, i + 300)).eq("status", "En attente");
    if (error) throw error;
    total += count ?? 0;
  }
  return total;
}

/** Change le statut d'une réclamation d'un client Dokasav (jamais celle d'un client STANDA). */
export async function setDokasavClaimStatus(db: any, input: {
  id: unknown; status: unknown; note: unknown; updatedAt: unknown; codes: Set<string>; by: string;
  audit: (action: string, details: string, ref: string, customer: string) => Promise<void>;
}): Promise<{ ok: true; claim: Row } | Fail> {
  const id = code(input.id);
  const status = code(input.status);
  if (!UUID.test(id)) return { ok: false, reason: "Réclamation invalide.", status: 400 };
  if (!STATUSES.includes(status)) return { ok: false, reason: "Statut invalide.", status: 400 };
  const { data: current, error } = await db.from("claims").select("id, customer_code, tracking_number").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!current || !input.codes.has(code(current.customer_code))) return { ok: false, reason: "Réclamation introuvable.", status: 404 };
  const update = await db.from("claims").update({
    status, staff_note: code(input.note).slice(0, 600), handled_by: input.by.slice(0, 120), handled_at: new Date().toISOString()
  }).eq("id", id).eq("updated_at", code(input.updatedAt)).select(COLUMNS).maybeSingle();
  if (update.error) {
    if (update.error.code === "23505") return { ok: false, reason: "Une autre réclamation est déjà ouverte pour ce colis.", status: 409 };
    throw update.error;
  }
  // Changée entre-temps (par STANDA ou un autre compte) : on n'écrase pas son message.
  if (!update.data) return { ok: false, reason: "Cette réclamation vient d’être modifiée par quelqu’un d’autre. Actualisez la liste.", status: 409 };
  await input.audit("Réclamation", `${current.tracking_number} → ${status}`, code(current.tracking_number), code(current.customer_code));
  return { ok: true, claim: update.data as Row };
}
