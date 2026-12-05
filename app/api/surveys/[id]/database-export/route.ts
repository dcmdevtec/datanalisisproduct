import { NextRequest, NextResponse } from "next/server"
import { createAdminSupabase } from "@/lib/supabase-server"
import { requireRole } from "@/lib/api-auth"
import { resolveOutcome } from "@/lib/report-outcome"
import { bogotaDateParamToUTC } from "@/lib/bogota-time"
import { selectInChunks, IN_CHUNK_SIZE } from "@/lib/supabase-chunked"
import { reverseGeocodeBatch } from "@/lib/geocode"
import type { ExportQuestion, ExportRow } from "@/lib/survey-database-export"

// Base de datos de una encuesta (pedido 04/12/2026, opción "Base de datos"
// del menú de Acciones). Dos pasos para que el navegador muestre una barra
// de progreso real:
//   GET  ?tipo=&dateFrom=&dateTo=  → estructura de la encuesta y la lista de
//        respuestas que cumplen el filtro (solo ids, en orden).
//   POST { responseIds }           → las respuestas completas, por lotes de
//        hasta 100 (cada lote avanza la barra).
// El Excel se arma en el navegador con lib/survey-database-export.ts.
//
// Filtros con los mismos criterios que Reportes: tipo con resolveOutcome()
// y fechas por día de Bogotá sobre created_at. Un supervisor/coordinador
// solo descarga las respuestas de su equipo (mismo criterio que la
// exportación del proyecto: organigrama global, o la fila de asignación del
// proyecto que lo nombra).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OUTCOMES = new Set(["efectiva", "incidencia", "abandonada", "descalificado"])
const RESPONSE_COLUMNS =
  "id, survey_id, created_at, started_at, completed_at, status, outcome, incidence_type, assignment_id, respondent_id, metadata, response_mode, location"
const PAGE = 1000
const GEOCODE_NEW_LOOKUPS_PER_BATCH = 10

type Auth = { id: string; role: string }
type RouteContext = { params: Promise<{ id: string }> }

// Encuestador de cada respuesta: 1) asignación (survey_surveyor_zones);
// 2) metadata.surveyor_id (APK); 3) respondent_id contra surveyors.user_id o
// surveyors.id (incidencia/abandono guardan ahí al encuestador).
async function resolveSurveyors(admin: any, responses: any[]) {
  const { data: sszRows } = await selectInChunks(responses.map((r) => r.assignment_id), (chunk) =>
    admin.from("survey_surveyor_zones").select("id, surveyor_id, supervisor_id, coordinator_id").in("id", chunk)
  )
  const sszById = new Map<string, any>(sszRows.map((s: any) => [s.id, s]))
  const respondentIds = responses.map((r) => r.respondent_id)
  const { data: byUser } = await selectInChunks(respondentIds, (chunk) =>
    admin.from("surveyors").select("id, user_id").in("user_id", chunk)
  )
  const surveyorIdByUserId = new Map<string, string>(byUser.map((s: any) => [s.user_id, s.id]))

  const surveyorIdOf = (r: any): string | null =>
    (r.assignment_id && sszById.get(r.assignment_id)?.surveyor_id) ||
    r.metadata?.surveyor_id ||
    (r.respondent_id && (surveyorIdByUserId.get(r.respondent_id) || r.respondent_id)) ||
    null

  const candidateIds = responses.map(surveyorIdOf).filter(Boolean) as string[]
  // short_id llega con la migración 2026-12-05_add_surveyor_short_id.sql;
  // mientras no esté aplicada se lee sin ella y el Excel usa el UUID.
  let { data: surveyors, error } = await selectInChunks(candidateIds, (chunk) =>
    admin.from("surveyors").select("id, name, email, supervisor_id, short_id").in("id", chunk)
  )
  if (error) {
    ;({ data: surveyors } = await selectInChunks(candidateIds, (chunk) =>
      admin.from("surveyors").select("id, name, email, supervisor_id").in("id", chunk)
    ))
  }
  const surveyorById = new Map<string, any>(surveyors.map((s: any) => [s.id, s]))
  return { sszById, surveyorById, surveyorIdOf }
}

// Filtro de equipo: null = sin restricción (admin).
async function teamFilter(admin: any, auth: Auth, responses: any[]) {
  if (auth.role !== "supervisor" && auth.role !== "coordinator") return null
  let supervisorIds: string[] = []
  if (auth.role === "supervisor") {
    supervisorIds = [auth.id]
  } else {
    const { data } = await admin.from("users").select("id").eq("role", "supervisor").eq("coordinator_id", auth.id)
    supervisorIds = ((data as any[]) || []).map((u) => u.id)
  }
  const { data: team } = await selectInChunks(supervisorIds, (chunk) =>
    admin.from("surveyors").select("id").in("supervisor_id", chunk)
  )
  const teamIds = new Set(team.map((s: any) => s.id))
  const { sszById, surveyorIdOf } = await resolveSurveyors(admin, responses)
  return (r: any) => {
    const ssz = r.assignment_id ? sszById.get(r.assignment_id) : null
    if (ssz && (ssz.supervisor_id === auth.id || ssz.coordinator_id === auth.id)) return true
    const sid = surveyorIdOf(r)
    return !!sid && teamIds.has(sid)
  }
}

async function loadSurvey(admin: any, surveyId: string) {
  const { data } = await admin.from("surveys").select("id, title, code").eq("id", surveyId).maybeSingle()
  return data as { id: string; title: string; code: string | null } | null
}

export async function GET(request: NextRequest, { params }: RouteContext) {
  const auth = await requireRole(["admin", "supervisor", "coordinator"])
  if (!auth.ok) return auth.response
  try {
    const { id: surveyId } = await params
    const { searchParams } = new URL(request.url)
    const tipo = searchParams.get("tipo") || "all"
    if (tipo !== "all" && !OUTCOMES.has(tipo)) {
      return NextResponse.json({ error: "Tipo de encuesta no válido" }, { status: 400 })
    }
    const dateFrom = bogotaDateParamToUTC(searchParams.get("dateFrom"), "start")
    const dateTo = bogotaDateParamToUTC(searchParams.get("dateTo"), "end")
    const admin = createAdminSupabase() as any

    const survey = await loadSurvey(admin, surveyId)
    if (!survey) return NextResponse.json({ error: "Encuesta no encontrada" }, { status: 404 })

    // Preguntas en el orden en que se ven: sección y luego pregunta.
    const [{ data: sections }, { data: questions }] = await Promise.all([
      admin.from("survey_sections").select("id, order_num").eq("survey_id", surveyId),
      admin
        .from("questions")
        .select("id, type, text, options, matrix_rows, matrix_cols, settings, order_num, section_id")
        .eq("survey_id", surveyId),
    ])
    const sectionOrder = new Map<string, number>(((sections as any[]) || []).map((s) => [s.id, s.order_num ?? 0]))
    const orderedQuestions: ExportQuestion[] = ((questions as any[]) || [])
      .sort(
        (a, b) =>
          (sectionOrder.get(a.section_id) ?? Number.MAX_SAFE_INTEGER) - (sectionOrder.get(b.section_id) ?? Number.MAX_SAFE_INTEGER) ||
          (a.order_num ?? 0) - (b.order_num ?? 0)
      )
      .map(({ id, type, text, options, matrix_rows, matrix_cols, settings }) => ({ id, type, text, options, matrix_rows, matrix_cols, settings }))

    // Respuestas de la encuesta, por páginas (una encuesta grande puede
    // tener miles).
    const responses: any[] = []
    for (let from = 0; ; from += PAGE) {
      let q = admin.from("responses").select(RESPONSE_COLUMNS).eq("survey_id", surveyId)
      if (dateFrom) q = q.gte("created_at", dateFrom.toISOString())
      if (dateTo) q = q.lte("created_at", dateTo.toISOString())
      const { data, error } = await q.order("created_at", { ascending: false }).range(from, from + PAGE - 1)
      if (error) {
        console.error("Error leyendo respuestas para la base de datos:", error)
        return NextResponse.json({ error: "No se pudieron leer las respuestas" }, { status: 500 })
      }
      responses.push(...((data as any[]) || []))
      if (!data || data.length < PAGE) break
    }

    let filtered = tipo === "all" ? responses : responses.filter((r) => resolveOutcome(r) === tipo)
    const allowed = await teamFilter(admin, auth.user, filtered)
    if (allowed) filtered = filtered.filter(allowed)
    const endOf = (r: any) => r.completed_at || r.created_at || ""
    filtered.sort((a, b) => String(endOf(b)).localeCompare(String(endOf(a))))

    return NextResponse.json({
      survey,
      questions: orderedQuestions,
      responseIds: filtered.map((r) => r.id),
      batchSize: IN_CHUNK_SIZE,
    })
  } catch (error: any) {
    console.error("Error en GET /api/surveys/[id]/database-export:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: RouteContext) {
  const auth = await requireRole(["admin", "supervisor", "coordinator"])
  if (!auth.ok) return auth.response
  try {
    const { id: surveyId } = await params
    const body = await request.json().catch(() => null)
    const ids: string[] = Array.isArray(body?.responseIds)
      ? body.responseIds.filter((x: unknown): x is string => typeof x === "string" && UUID_RE.test(x))
      : []
    if (ids.length === 0 || ids.length > IN_CHUNK_SIZE) {
      return NextResponse.json({ error: `Envía entre 1 y ${IN_CHUNK_SIZE} respuestas por lote` }, { status: 400 })
    }
    const admin = createAdminSupabase() as any

    // Solo respuestas de ESTA encuesta, y del equipo si aplica.
    const { data: rawResponses } = await admin.from("responses").select(RESPONSE_COLUMNS).in("id", ids).eq("survey_id", surveyId)
    let responses: any[] = (rawResponses as any[]) || []
    const allowed = await teamFilter(admin, auth.user, responses)
    if (allowed) responses = responses.filter(allowed)
    if (responses.length === 0) return NextResponse.json({ rows: [] })

    const { data: answers } = await admin
      .from("answers")
      .select("response_id, question_id, value")
      .in("response_id", responses.map((r) => r.id))
    const answersByResponse = new Map<string, Record<string, any>>()
    for (const a of (answers as any[]) || []) {
      if (!answersByResponse.has(a.response_id)) answersByResponse.set(a.response_id, {})
      answersByResponse.get(a.response_id)![a.question_id] = a.value
    }

    // Ubicación de la encuesta (pedido 05/12/2026): responses.location
    // {lat, lng}, la guardan la APK (1.1.13+) y el portal web en todo
    // resultado, haya o no pregunta de Ubicación. Ciudad/Barrio con el mismo
    // reverse-geocoding cacheado de Respuestas individuales; las coordenadas
    // que aún no estén en caché se resuelven con un tope por lote (política
    // de uso de Nominatim) y las demás quedan para la siguiente descarga.
    const pointOf = (r: any) => {
      const lat = Number(r.location?.lat ?? r.location?.latitude)
      const lng = Number(r.location?.lng ?? r.location?.longitude)
      return r.location && Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0) ? { lat, lng } : null
    }
    const points = responses.map((r) => ({ id: r.id as string, p: pointOf(r) })).filter((x) => x.p)
    const geocoded = await reverseGeocodeBatch(
      admin,
      points.map((x) => ({ id: x.id, lat: x.p!.lat, lng: x.p!.lng })),
      GEOCODE_NEW_LOOKUPS_PER_BATCH
    ).catch(() => ({} as Record<string, { ciudad: string | null; barrio: string | null }>))

    const { surveyorById, surveyorIdOf } = await resolveSurveyors(admin, responses)
    const rowById = new Map<string, ExportRow>()
    for (const r of responses) {
      const surveyor = surveyorById.get(surveyorIdOf(r) ?? "")
      rowById.set(r.id, {
        id: r.id,
        startedAt: r.started_at,
        endedAt: r.completed_at || r.created_at,
        outcome: resolveOutcome(r),
        incidenceType: r.incidence_type ?? null,
        surveyorName: surveyor?.name || surveyor?.email || null,
        surveyorShortId: typeof surveyor?.short_id === "number" ? surveyor.short_id : null,
        responseMode: r.response_mode ?? null,
        location: pointOf(r) ? { ...pointOf(r)!, ciudad: geocoded[r.id]?.ciudad ?? null, barrio: geocoded[r.id]?.barrio ?? null } : null,
        answers: answersByResponse.get(r.id) ?? {},
      })
    }
    // Mismo orden en que se pidieron.
    return NextResponse.json({ rows: ids.map((id) => rowById.get(id)).filter(Boolean) })
  } catch (error: any) {
    console.error("Error en POST /api/surveys/[id]/database-export:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}
