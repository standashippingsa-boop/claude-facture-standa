/**
 * ANTI-DOUBLON DES PAIEMENTS — côté écran.
 *
 * Le serveur (lib/invoice-payment-server.ts) refuse un paiement identique
 * (même facture, même montant, même devise) enregistré il y a moins de
 * 30 minutes et répond `{ ok: false, duplicate: true, reason }`. Exemple :
 * l'argent a été saisi avec « Encaisser », puis on le retape dans la fenêtre
 * de remise qui sort le ticket. L'écran affiche alors l'avertissement ; si le
 * client a VRAIMENT payé deux fois, le caissier confirme et la requête repart
 * avec `allow_duplicate: true`. Sinon rien n'est enregistré.
 */

export const DUPLICATE_CANCELLED_REASON = "Paiement non enregistré : il était déjà encaissé.";
/** Remise annulée : ni paiement, ni remise (les colis restent au comptoir, pas de ticket). */
export const DUPLICATE_CANCELLED_REMISE = "Rien n'a été enregistré : ni paiement, ni remise. Les colis sont encore au comptoir. Mettez le montant reçu à 0 (il est déjà encaissé), puis confirmez la remise pour sortir le ticket.";

export function confirmDuplicatePayment(reason: string) {
  if (typeof window === "undefined") return false;
  return window.confirm(`⚠️ ${reason}\n\nLe client a-t-il VRAIMENT payé une deuxième fois ?\n\nOK = enregistrer quand même\nAnnuler = ne rien enregistrer (recommandé)`);
}

type Json = Record<string, any>;

/**
 * Envoie une requête de paiement ; si le serveur signale un doublon, demande
 * confirmation puis renvoie une seule fois avec `allow_duplicate: true`.
 * `send(allowDuplicate)` doit faire le fetch avec ce drapeau dans le corps.
 */
export async function sendWithDuplicateGuard(send: (allowDuplicate: boolean) => Promise<Response>, unreadable: string, cancelled = DUPLICATE_CANCELLED_REASON): Promise<{ response: Response; result: Json }> {
  const read = async (response: Response): Promise<Json> => response.json().catch(() => ({ ok: false, reason: unreadable }));
  let response = await send(false);
  let result = await read(response);
  if (!result.ok && result.duplicate === true) {
    if (!confirmDuplicatePayment(String(result.reason ?? ""))) return { response, result: { ok: false, reason: cancelled } };
    response = await send(true);
    result = await read(response);
  }
  return { response, result };
}
