import { NextResponse } from "next/server"
import { createServerSupabase, createAdminSupabase } from "@/lib/supabase-server"

// GET /api/portal-encuestador/session-check
//
// Ítem 10/12/2026 ("cuando un usuario está online y quiero cerrarle la
// sesión, no funciona"): el cierre remoto (POST /api/surveyors/[id]/force-logout)
// solo marca surveyors.force_logout_requested_at y el portal web lo leía
// únicamente en el ping de ubicación, que solo corre con el turno activo —
// fuera del turno (o en otra pantalla) nunca se enteraba. El portal ahora
// consulta este endpoint cada 30 s en cualquier pantalla y con o sin turno.
//
// Si hay un pedido pendiente lo "consume" (lo limpia y deja last_logout_at)
// y responde forceLogout=true para que el portal cierre la sesión. Un pedido
// anterior al último inicio de sesión del usuario se descarta sin cerrar
// nada: era para una sesión que ya terminó (si no, el encuestador quedaría
// expulsado apenas vuelva a entrar). Mismo criterio que la función
// consume_force_logout() que usa el APK (db/migrations/2026-12-10_force_logout_consume.sql).
export async function GET() {
  const supabase = await createServerSupabase()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ forceLogout: false, authenticated: false }, { status: 401 })

  const admin = createAdminSupabase() as any
  const { data: rows } = await admin
    .from("surveyors")
    .select("id, force_logout_requested_at")
    .or(`user_id.eq.${user.id},id.eq.${user.id}`)
    .not("force_logout_requested_at", "is", null)
  const pending = ((rows as any[]) || [])[0]
  if (!pending) return NextResponse.json({ forceLogout: false })

  const requestedAt = new Date(pending.force_logout_requested_at).getTime()
  const lastSignIn = user.last_sign_in_at ? new Date(user.last_sign_in_at).getTime() : 0
  const applies = requestedAt >= lastSignIn

  const update: Record<string, any> = { force_logout_requested_at: null }
  if (applies) update.last_logout_at = new Date().toISOString()
  await admin.from("surveyors").update(update).eq("id", pending.id)

  return NextResponse.json({ forceLogout: applies })
}
