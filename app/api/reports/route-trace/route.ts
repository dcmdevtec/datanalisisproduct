import { NextRequest, NextResponse } from "next/server"
import { createAdminSupabase } from "@/lib/supabase-server"
import { requireRole } from "@/lib/api-auth"

// Ruta GPS aproximada de UN punto del mapa de Reportes (Geográfico): dado un
// encuestador y la ventana [started_at, completed_at] de esa respuesta,
// devuelve los pings de surveyor_locations en ese rango, ordenados por
// tiempo, para dibujar un polyline. No hay FK directa responses↔surveyor_
// locations (no existe response_id en esa tabla) — es una aproximación por
// surveyor_id + tiempo, tan precisa como la frecuencia con la que la APK
// reporta ubicación.
export async function GET(request: NextRequest) {
  // Ítem "revisar los accesos y permisos de cada rol" (13/10/2026): faltaba
  // "coordinator" — bloqueaba "Ver ruta" en el mapa Geográfico de Reportes
  // para ese rol, que ya tiene acceso al resto de esa pestaña.
  const auth = await requireRole(["admin", "supervisor", "coordinator"])
  if (!auth.ok) return auth.response

  const { searchParams } = new URL(request.url)
  const surveyorId = searchParams.get("surveyorId")
  const from = searchParams.get("from")
  const to = searchParams.get("to")

  if (!surveyorId || !from || !to) {
    return NextResponse.json({ error: "surveyorId, from y to son requeridos" }, { status: 400 })
  }

  const admin = createAdminSupabase()

  // Margen de 10 min a cada lado: la respuesta pudo terminar unos minutos
  // después del último ping reportado, o empezar antes del primero.
  const fromDate = new Date(new Date(from).getTime() - 10 * 60000)
  const toDate = new Date(new Date(to).getTime() + 10 * 60000)

  // Ítem 10/12/2026 ("veo dos recorridos, uno con flecha y otro no"): se
  // pedía .limit(500) en orden ascendente, así que con un encuestador que
  // trabajó varios días solo llegaban los primeros 500 pings (p. ej. la
  // mañana del primer día) y el resto del recorrido no se dibujaba. Ahora se
  // traen todos los pings de la ventana por páginas y, si son muchos, se
  // reducen de forma pareja (conservando el primero y el último) para que el
  // mapa siga liviano sin perder ningún tramo.
  const PAGE = 1000
  const MAX_ROWS = 20000
  const MAX_POINTS = 2000
  const rows: any[] = []
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
    const { data, error } = await admin
      .from("surveyor_locations")
      .select("latitude, longitude, recorded_at")
      .eq("surveyor_id", surveyorId)
      .gte("recorded_at", fromDate.toISOString())
      .lte("recorded_at", toDate.toISOString())
      .not("latitude", "is", null)
      .not("longitude", "is", null)
      .order("recorded_at", { ascending: true })
      .range(offset, offset + PAGE - 1)
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }

  let sampled = rows
  if (rows.length > MAX_POINTS) {
    const step = (rows.length - 1) / (MAX_POINTS - 1)
    sampled = Array.from({ length: MAX_POINTS }, (_, i) => rows[Math.round(i * step)])
  }

  const points = sampled.map((p: any) => ({
    lat: Number(p.latitude),
    lng: Number(p.longitude),
    recordedAt: p.recorded_at,
  }))

  return NextResponse.json({ points })
}
