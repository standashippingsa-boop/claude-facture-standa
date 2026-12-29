"use client";
/*
 * Standa Commercial — Koneksyon PÈSONÈL (Admin ak Employé)
 * ════════════════════════════════════════════════════════
 * Chak pòt antre mande yon wòl presi. Nou ka re-itilize fòm lan, men yon
 * administratè pa ka pase pa pòt anplwaye a, ni yon ajan retrè pa ka pase
 * pa pòt administrasyon an.
 */
import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { User } from "@/components/icons";
import { isSupabaseConfigured, setAuthRealm, supabase } from "@/lib/supabase";
import { getMyStaff, staffEmail } from "@/lib/authx";
import type { StaffRole } from "@/lib/types";
import PasswordInput from "@/components/PasswordInput";
import { BusyButton } from "@/components/Loader";

import { useNoticeToast } from "@/lib/notify";
export default function StaffLogin({
  title,
  subtitle,
  destination = "/dashboard",
  requiredRole,
  backgroundImage,
  logo
}: {
  title: string;
  subtitle: string;
  /** Espas travay ki dwe louvri apre koneksyon (ajan remiz -> /espace-remise). */
  destination?: string;
  /** Wòl ki gen dwa sèvi ak pòt antre sa a. */
  requiredRole: StaffRole;
  /** Ilistrasyon opsyonèl an background (ex: /parcel-boxes-background.png). */
  backgroundImage?: string;
  /** Logo à la place de celui de STANDA (ex. partenaire Dokasav), posé sur le fond foncé. */
  logo?: { src: string; alt: string };
}) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  useNoticeToast(err, setErr, { tone: "error", title: "Connexion impossible" });
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setErr(null);
    const u = username.trim();
    // Ne jamais modifier le mot de passe : des espaces peuvent faire partie d'un mot de passe valide.
    const p = password;
    if (!u || !p) { setErr("Encodez votre nom d’utilisateur et votre mot de passe."); return; }
    if (!isSupabaseConfigured) {
      setErr("Le service de connexion n'est pas configuré sur cet ordinateur. Ajoutez les clés publiques Supabase dans le fichier .env.local, puis redémarrez l'application.");
      return;
    }
    // Chwazi espas sa a anvan Supabase ekri sesyon an. Sa pèmèt chak pòt
    // (admin, employé, point de retrait) kenbe pwòp sesyon pa li.
    setAuthRealm(requiredRole);
    setBusy(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email: staffEmail(u), password: p });
      if (error || !data.session) {
        const message = String(error?.message ?? "").toLowerCase();
        if (message.includes("fetch") || message.includes("network") || message.includes("timeout")) {
          setErr("Impossible de joindre le service de connexion. Vérifiez votre connexion internet puis réessayez.");
        } else {
          setErr("Nom d'utilisateur ou mot de passe incorrect. Vérifiez votre encodage, puis réessayez.");
        }
        return;
      }
      const staff = await getMyStaff();
      if (!staff || staff.role !== requiredRole) {
        // Pa kenbe sesyon yon moun ki eseye antre nan move pòt la. Sa evite
        // yon administratè/anplwaye/ajan kontinye sou yon espas ki pa pou li.
        await supabase.auth.signOut({ scope: "local" });
        const roleName = requiredRole === "admin"
          ? "administration"
          : requiredRole === "employe"
            ? "employés"
            : requiredRole === "agent_reception"
              ? "réception"
              : requiredRole === "comptable"
                ? "comptabilité"
                : requiredRole === "dokasav"
                  ? "Dokasav"
                  : "point de retrait";
        setErr(`Ce lien est réservé à l’espace ${roleName}. Utilisez le lien correspondant à votre fonction.`);
        return;
      }
      router.replace(destination);
    } catch {
      setErr("Impossible de joindre le service de connexion. Vérifiez votre connexion internet puis réessayez.");
    } finally { setBusy(false); }
  };

  return (
    <div className="login-compact relative min-h-screen flex items-center justify-center overflow-hidden bg-[#081226] p-5">
      {backgroundImage && (
        <>
          <Image src={backgroundImage} alt="" fill priority sizes="100vw" unoptimized
            className="object-cover object-center opacity-40" />
          <div className="absolute inset-0" style={{ background: "linear-gradient(180deg, rgba(8,18,38,.55) 0%, rgba(8,18,38,.85) 60%, #081226 100%)" }} />
        </>
      )}
      {!backgroundImage && (
        <div className="absolute inset-0" style={{ background: "radial-gradient(ellipse at top, #0E2145 0%, #081226 55%, #060D1C 100%)" }} />
      )}
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}
        className="relative z-10 w-full max-w-md rounded-3xl bg-[#0D1F3F]/90 border border-white/10 shadow-2xl p-6 sm:p-8 space-y-5 backdrop-blur-sm">
        {/* Logo posé directement sur le fond (fichiers à fond transparent), sans pastille blanche. */}
        {logo ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logo.src} alt={logo.alt} className="mx-auto block h-14 w-auto max-w-full object-contain sm:h-16" />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img src="/logo-trans.png" alt="Standa Commercial" className="mx-auto block h-28 w-28 object-contain" />
        )}
        <div className="text-center">
          <h1 className="text-xl font-extrabold text-white">{title}</h1>
          <p className="text-xs text-slate-400 mt-1">{subtitle}</p>
        </div>

        <label className="block">
          <span className="text-xs font-semibold text-slate-300">Nom d&apos;utilisateur</span>
          <div className="mt-1 flex items-center gap-2 rounded-xl bg-[#122A52] border border-white/10 px-3 focus-within:border-blue-400">
            <User size={16} className="text-[#9DB4DC] shrink-0" />
            <input name="username" autoComplete="username" autoCapitalize="none"
              className="w-full bg-transparent py-3 text-sm text-white placeholder:text-slate-500 focus:outline-none"
              value={username} onChange={(e) => setUsername(e.target.value)} />
          </div>
        </label>

        <PasswordInput dark value={password} onChange={setPassword} onEnter={submit} />


        <BusyButton type="submit" busy={busy}
          className="w-full rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold py-3.5 text-sm disabled:opacity-50"
          busyLabel="Connexion en cours…">
          Se connecter
        </BusyButton>

        <p className="text-center text-[11px] text-slate-500">
          <Link href="/confidentialite" className="hover:underline">Politique de confidentialité</Link>
        </p>
      </form>
    </div>
  );
}
