import { NextRequest, NextResponse } from "next/server"
import { responseShortCode } from "@/lib/survey-database-export"
import { createServerSupabase, createAdminSupabase } from "@/lib/supabase-server"
import { requireRole } from "@/lib/api-auth"
import { resolveOutcome } from "@/lib/report-outcome"
import { bogotaDateParamToUTC } from "@/lib/bogota-time"
import { selectInChunks, IN_CHUNK_SIZE } from "@/lib/supabase-chunked"
import { reverseGeocodeBatch } from "@/lib/geocode"

// Lista paginada de respuestas individuales (pptx slide 22: "Respuestas Individuales").
// Reutiliza exactamente los mismos filtros globales del módulo de Reportes
// (empresa/proyecto/encuesta/encuestador/tipo/rango de fechas) para que la
// pestaña quede consistente con el resto de pestañas.
// SEGURIDAD (auditoría 2026-07-29): verificaba sesión pero no rol —
// exponía nombre/documento/respuestas individuales de respondentes a
// cualquier usuario autenticado, incl. encuestadores.
type SurveyorInfo = { name: string | null; email: string | null; shortId?: number | null }

export async function GET(request: NextRequest) {
  try {
    // SEGURIDAD (ítem "Asignación de personal", acta 05/10/2026): faltaba
    // "coordinator" en los roles permitidos (un coordinador no podía ni
    // entrar a esta pestaña) y, más importante, no había NINGÚN scoping por
    // equipo — un supervisor autenticado veía nombre/documento/ubicación de
    // TODAS las respuestas individuales del sistema, no solo las de su
    // equipo (mismo hueco que ya se cerró en /api/reports, ver comentario
    // de "isSelfScoped" ahí).
    const auth = await requireRole(["admin", "supervisor", "coordinator"])
    if (!auth.ok) return auth.response

    const { searchParams } = new URL(request.url)
    const companyFilter = searchParams.get("company") || "all"
    const projectFilter = searchParams.get("project") || "all"
    const surveyFilter = searchParams.get("survey") || "all"
    const surveyorFilter = searchParams.get("surveyor") || "all"
    const tipoFilter = searchParams.get("tipo") || "all"
    const responseModeFilter = searchParams.get("responseMode") || "all" // all | prueba | activa
    const dateFromParam = searchParams.get("dateFrom")
    const dateToParam = searchParams.get("dateTo")
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1)
    const pageSize = Math.min(100, Math.max(1, parseInt(searchParams.get("pageSize") || "25", 10) || 25))

    const admin = createAdminSupabase()

    // Día de Bogotá, no de UTC — ver bogotaDateParamToUTC.
    const dateFrom: Date | null = bogotaDateParamToUTC(dateFromParam, "start")
    const dateTo: Date | null = bogotaDateParamToUTC(dateToParam, "end")

    const { data: allProjects } = await admin.from("projects").select("id, company_id")
    const { data: allSurveys } = await admin.from("surveys").select("id, project_id")

    let filteredSurveyIds: string[] | null = null
    if (surveyFilter !== "all") {
      filteredSurveyIds = [surveyFilter]
    } else if (projectFilter !== "all") {
      filteredSurveyIds = (allSurveys || []).filter((s: any) => s.project_id === projectFilter).map((s: any) => s.id)
    } else if (companyFilter !== "all") {
      const companyProjectIds = (allProjects || []).filter((p: any) => p.company_id === companyFilter).map((p: any) => p.id)
      filteredSurveyIds = (allSurveys || []).filter((s: any) => companyProjectIds.includes(s.project_id)).map((s: any) => s.id)
    }
    if (filteredSurveyIds !== null && filteredSurveyIds.length === 0) {
      return NextResponse.json({ items: [], total: 0, page, pageSize })
    }

    // CORRECCIÓN (2026-08-12): el filtro por encuestador consultaba la tabla
    // `assignments` que nunca se llena en producción (ver comentario en
    // app/api/portal-encuestador/assignments/[id]/route.ts). El portal guarda
    // responses.assignment_id = survey_surveyor_zones.id. Se corrige el filtro
    // para buscar en survey_surveyor_zones primero y en assignments como fallback.
    let filteredAssignmentIds: string[] | null = null
    // Ítem 20/10/2026 ("falta aún en Respuestas Individuales"): mismo bug ya
    // corregido en /api/reports (ver ese comentario largo) — si la fila de
    // survey_surveyor_zones de este encuestador fue reasignada DESPUÉS de
    // creada la respuesta, filteredAssignmentIds puede salir vacío (o
    // incompleto) aunque existan respuestas reales de él. Se agrega el
    // mismo respaldo (respondent_id/metadata.surveyor_id), pero acá hay que
    // cuidar algo que /api/reports no tiene en este mismo punto: el scoping
    // de equipo de abajo ("ÚNICAMENTE de mi equipo de trabajo") funciona
    // intersectando filteredAssignmentIds con el equipo real del
    // supervisor/coordinador — mi respaldo matchea por fuera de
    // filteredAssignmentIds, así que si no lo cuido, un supervisor/
    // coordinador podría ver datos de un encuestador AJENO a su equipo
    // mandando ?surveyor=<otro> a mano. surveyorFallbackAllowed se calcula
    // DESPUÉS de verificar que ese encuestador puntual sí es de su equipo
    // (si el viewer es supervisor/coordinador) — para admin siempre aplica.
    const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
    let surveyorFallbackUserId: string | null = null
    let surveyorFallbackAllowed = false
    if (surveyorFilter !== "all") {
      // 1️⃣ survey_surveyor_zones (flujo real del portal encuestador)
      let sszQuery = (admin as any)
        .from("survey_surveyor_zones")
        .select("id")
        .eq("surveyor_id", surveyorFilter)
      if (filteredSurveyIds !== null) sszQuery = sszQuery.in("survey_id", filteredSurveyIds)
      const { data: sszMatching } = await sszQuery
      filteredAssignmentIds = ((sszMatching as any[]) || []).map((a) => a.id)

      // 2️⃣ Fallback: assignments legacy
      let aq = admin.from("assignments").select("id").eq("surveyor_id", surveyorFilter)
      if (filteredSurveyIds !== null) aq = aq.in("survey_id", filteredSurveyIds)
      const { data: matching } = await aq
      const legacyIds = ((matching as any[]) || []).map((a: any) => a.id)
      for (const id of legacyIds) {
        if (!filteredAssignmentIds.includes(id)) filteredAssignmentIds.push(id)
      }

      if (isUuid(surveyorFilter)) {
        surveyorFallbackAllowed = true
        if (auth.user.role === "supervisor" || auth.user.role === "coordinator") {
          let teamCheck: any = admin.from("survey_surveyor_zones").select("id").eq("surveyor_id", surveyorFilter).limit(1)
          teamCheck = auth.user.role === "supervisor"
            ? teamCheck.eq("supervisor_id", auth.user.id)
            : teamCheck.eq("coordinator_id", auth.user.id)
          const { data: teamRow } = await teamCheck.maybeSingle()
          surveyorFallbackAllowed = !!teamRow
        }
        if (surveyorFallbackAllowed) {
          const { data: targetSurveyor } = await admin.from("surveyors").select("user_id").eq("id", surveyorFilter).maybeSingle()
          surveyorFallbackUserId = (targetSurveyor as any)?.user_id ?? null
        }
      }

      if (filteredAssignmentIds.length === 0 && !surveyorFallbackAllowed) {
        return NextResponse.json({ items: [], total: 0, page, pageSize })
      }
    }

    // Ítem "Asignación de personal" (acta 05/10/2026): "ÚNICAMENTE de mi
    // equipo de trabajo. No debo ver mas nada" — mismo criterio de
    // seguridad que /api/reports (su propio id GANA sobre cualquier filtro
    // que venga en la URL, nunca al revés). El equipo real es el de
    // survey_surveyor_zones (por proyecto), no el organigrama global fijo
    // de public.users/surveyors.
    if (auth.user.role === "supervisor" || auth.user.role === "coordinator") {
      let ownQuery: any = admin.from("survey_surveyor_zones").select("id")
      ownQuery = auth.user.role === "supervisor"
        ? ownQuery.eq("supervisor_id", auth.user.id)
        : ownQuery.eq("coordinator_id", auth.user.id)
      if (filteredSurveyIds !== null) ownQuery = ownQuery.in("survey_id", filteredSurveyIds)
      const { data: ownRows } = await ownQuery
      const ownAssignmentIds = new Set(((ownRows as any[]) || []).map((r) => r.id))
      filteredAssignmentIds = filteredAssignmentIds === null
        ? [...ownAssignmentIds]
        : filteredAssignmentIds.filter((id) => ownAssignmentIds.has(id))
      // surveyorFallbackAllowed ya verificó (arriba) que, si hay un
      // surveyorFilter puntual, de verdad es de este equipo — no hace
      // falta repetir ese chequeo acá, solo no cortar en seco si el
      // respaldo todavía puede encontrar algo.
      if (filteredAssignmentIds.length === 0 && !surveyorFallbackAllowed) {
        return NextResponse.json({ items: [], total: 0, page, pageSize })
      }
    }

    // CORRECCIÓN: el nested join assignments(surveyor_id, surveyors(name)) con
    // count:"exact" puede fallar silenciosamente en Supabase/PostgREST cuando
    // hay respuestas con assignment_id=null (enviadas desde APK sin asignación),
    // retornando 0 resultados aunque existan registros. Se separa el lookup de
    // nombres de encuestadores en un paso post-proceso para evitar ese problema.
    // metadata incluye surveyor_id (APK) y respondent_name (APK) — ambos
    // se usan en mapListItem cuando assignment_id es null (respuestas APK).
    const LIST_COLUMNS =
      "id, survey_id, assignment_id, created_at, completed_at, started_at, status, outcome, incidence_type, respondent_name, respondent_document_type, respondent_id, location, metadata, response_mode, surveys(title)"
    // Arma la consulta con todos los filtros; assignmentIds es la lista (o
    // un lote de ella) para el filtro por asignación.
    const buildListQuery = (assignmentIds: string[] | null, withCount: boolean) => {
      let q: any = admin.from("responses").select(LIST_COLUMNS, withCount ? { count: "exact" } : undefined)
      if (filteredSurveyIds !== null) q = q.in("survey_id", filteredSurveyIds)
      if (surveyorFallbackAllowed) {
        // OR en vez de AND: cuenta si assignment_id resuelve a este
        // encuestador (caso normal) O si no resuelve pero se identifica por
        // el respaldo (caso reasignación) — ver comentario largo arriba.
        const orParts: string[] = []
        if (assignmentIds && assignmentIds.length > 0) orParts.push(`assignment_id.in.(${assignmentIds.join(",")})`)
        if (surveyorFallbackUserId) orParts.push(`respondent_id.eq.${surveyorFallbackUserId}`)
        orParts.push(`metadata->>surveyor_id.eq.${surveyorFilter}`)
        q = q.or(orParts.join(","))
      } else if (assignmentIds !== null) {
        q = q.in("assignment_id", assignmentIds)
      }
      if (dateFrom) q = q.gte("created_at", dateFrom.toISOString())
      if (dateTo) q = q.lte("created_at", dateTo.toISOString())
      // "response_mode" es una columna nueva (ver
      // db/migrations/2026-10-08_add_response_mode_tracking.sql).
      if (responseModeFilter !== "all") q = q.eq("response_mode", responseModeFilter)
      return q.order("created_at", { ascending: false })
    }
    const query = buildListQuery(filteredAssignmentIds, true)

    // Cuando hay filtro de tipo, no podemos paginar en SQL puro porque el outcome
    // puede depender del fallback (status). Traemos una ventana generosa, filtramos
    // en memoria y recortamos a la página pedida.
    let rawData: any[]
    let totalCount: number

    if (filteredAssignmentIds !== null && filteredAssignmentIds.length > IN_CHUNK_SIZE) {
      // Ítem 24/11/2026: el equipo de un supervisor/coordinador puede tener
      // cientos de asignaciones; en un solo .in() la URL superaba el límite
      // del servidor (414) y la lista salía vacía. Se consulta por lotes, se
      // une sin repetidos (con el OR del respaldo una respuesta puede venir
      // en más de un lote), se ordena y se pagina en memoria — igual que ya
      // se hacía con el filtro de tipo.
      const { data: chunked, error: listErr } = await selectInChunks(filteredAssignmentIds, (chunk) => buildListQuery(chunk, false))
      if (listErr) {
        console.error("Error en reports/individual list (por lotes):", listErr)
        return NextResponse.json({ items: [], total: 0, page, pageSize })
      }
      const byId = new Map<string, any>()
      for (const r of chunked) byId.set(r.id, r)
      const all = [...byId.values()]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .filter((r: any) => tipoFilter === "all" || resolveOutcome(r) === tipoFilter)
      totalCount = all.length
      const start = (page - 1) * pageSize
      rawData = all.slice(start, start + pageSize)
    } else if (tipoFilter !== "all") {
      const { data: allMatching, error: listErr } = await (query as any).limit(5000)
      if (listErr) {
        console.error("Error en reports/individual list (tipo filter):", listErr)
        return NextResponse.json({ items: [], total: 0, page, pageSize })
      }
      const filtered = ((allMatching as any[]) || []).filter((r: any) => resolveOutcome(r) === tipoFilter)
      totalCount = filtered.length
      const start = (page - 1) * pageSize
      rawData = filtered.slice(start, start + pageSize)
    } else {
      const from = (page - 1) * pageSize
      const to = from + pageSize - 1
      const { data, count, error: listErr } = await (query as any).range(from, to)
      if (listErr) {
        console.error("Error en reports/individual list:", listErr)
        return NextResponse.json({ items: [], total: 0, page, pageSize })
      }
      rawData = (data as any[]) || []
      totalCount = count ?? 0
    }

    // Lookup de nombres de encuestadores en batch (evita N+1 y el nested join problemático).
    // CORRECCIÓN (2026-08-12): el portal encuestador guarda en responses.assignment_id el id
    // de survey_surveyor_zones, NO de la tabla legacy `assignments` (que nunca se llena —
    // ver sql/2026_07_fix_assignment_source_table.sql y el comentario en
    // app/api/portal-encuestador/assignments/[id]/route.ts). El lookup anterior contra
    // `assignments` siempre retornaba vacío, causando que todos los encuestadores del portal
    // aparecieran como "Sin asignar" en Reportes.
    // ── Lookup 1: encuestadores por assignment_id (portal web, SSZ) ────────────
    const assignmentIds = [...new Set(rawData.map((r: any) => r.assignment_id).filter(Boolean))]
    const surveyorInfoByAssignmentId: Record<string, SurveyorInfo> = {}
    if (assignmentIds.length > 0) {
      // survey_surveyor_zones (flujo real del portal encuestador)
      const { data: sszRows } = await (admin as any)
        .from("survey_surveyor_zones")
        .select("id, surveyor_id, surveyors(id, name, email, short_id)")
        .in("id", assignmentIds)
      for (const a of (sszRows as any[]) || []) {
        surveyorInfoByAssignmentId[a.id] = {
          name: a.surveyors?.name ?? null,
          email: a.surveyors?.email ?? null,
          shortId: a.surveyors?.short_id ?? null,
        }
      }
      // Fallback: assignments legacy
      const missing = assignmentIds.filter((id) => !surveyorInfoByAssignmentId[id])
      if (missing.length > 0) {
        const { data: assignmentRows } = await (admin as any)
          .from("assignments")
          .select("id, surveyors(name, email)")
          .in("id", missing)
        for (const a of (assignmentRows as any[]) || []) {
          surveyorInfoByAssignmentId[a.id] = {
            name: a.surveyors?.name ?? null,
            email: a.surveyors?.email ?? null,
          }
        }
      }
    }

    // ── Lookup 2: encuestadores por metadata.surveyor_id (APK, sin assignment) ─
    // La APK guarda el auth user id en responses.metadata->>'surveyor_id'.
    // Cuando assignment_id es null Y metadata tiene surveyor_id, lo usamos para
    // resolver el nombre del encuestador directo de la tabla surveyors.
    const surveyorInfoBySurveyorId: Record<string, SurveyorInfo> = {}
    const metaSurveyorIds = [
      ...new Set(
        rawData
          .filter((r: any) => !r.assignment_id && r.metadata?.surveyor_id)
          .map((r: any) => r.metadata.surveyor_id as string)
      )
    ]
    if (metaSurveyorIds.length > 0) {
      const { data: surveyorRows } = await (admin as any)
        .from("surveyors")
        .select("id, name, email, short_id")
        .in("id", metaSurveyorIds)
      for (const s of (surveyorRows as any[]) || []) {
        surveyorInfoBySurveyorId[s.id] = { name: s.name ?? null, email: s.email ?? null, shortId: s.short_id ?? null }
      }
    }

    // ── Lookup 3: encuestadores por respondent_id (web autenticada sin
    // assignment ni metadata.surveyor_id — ej. app/surveys/[id]/collect). Se
    // resuelve igual que resolveCurrentSurveyor(): 1) surveyors.user_id =
    // respondent_id, 2) fallback surveyors.id = respondent_id.
    const surveyorInfoByRespondentId: Record<string, SurveyorInfo> = {}
    const respondentIdsNeedingSurveyor = [
      ...new Set(
        rawData
          .filter((r: any) => !r.assignment_id && !r.metadata?.surveyor_id && r.respondent_id)
          .map((r: any) => r.respondent_id as string)
      )
    ]
    if (respondentIdsNeedingSurveyor.length > 0) {
      const { data: byUserId } = await (admin as any)
        .from("surveyors")
        .select("id, user_id, name, email, short_id")
        .in("user_id", respondentIdsNeedingSurveyor)
      const resolvedIds = new Set<string>()
      for (const s of (byUserId as any[]) || []) {
        surveyorInfoByRespondentId[s.user_id] = { name: s.name ?? null, email: s.email ?? null, shortId: s.short_id ?? null }
        resolvedIds.add(s.user_id)
      }
      const remaining = respondentIdsNeedingSurveyor.filter((id) => !resolvedIds.has(id))
      if (remaining.length > 0) {
        const { data: byLegacyId } = await (admin as any)
          .from("surveyors")
          .select("id, name, email, short_id")
          .in("id", remaining)
        for (const s of (byLegacyId as any[]) || []) {
          surveyorInfoByRespondentId[s.id] = { name: s.name ?? null, email: s.email ?? null, shortId: s.short_id ?? null }
        }
      }
    }

    // Barrio / Ciudad-Municipio (reunión 2026-08-27): se sacan de la respuesta
    // a una pregunta tipo "location" (mismo shape que usa el detalle en
    // app/api/reports/individual/[id]/route.ts — {ciudad, barrio, lat, lng}),
    // no de responses.location (que solo trae lat/lng crudos del GPS del
    // dispositivo, sin geocodificar).
    const responseIds = rawData.map((r: any) => r.id)
    const locationByResponseId: Record<string, { ciudad: string | null; barrio: string | null }> = {}
    if (responseIds.length > 0) {
      const { data: locationAnswers } = await (admin as any)
        .from("answers")
        .select("response_id, value, questions!inner(type)")
        .in("response_id", responseIds)
        .eq("questions.type", "location")
        .limit(2000)
      for (const a of (locationAnswers as any[]) || []) {
        if (locationByResponseId[a.response_id]) continue // ya resuelto (primera pregunta location gana)
        const val = a.value
        if (!val || typeof val !== "object") continue
        locationByResponseId[a.response_id] = {
          ciudad: val.ciudad || null,
          barrio: val.barrio || null,
        }
      }
    }

    // Fallback (reporte 2026-08-31): "ya tenemos la ubicación donde se hace
    // la encuesta [el GPS del mapa], ¿por qué no aparece el barrio/ciudad?"
    // — porque hasta ahora esas dos columnas dependían por completo de que
    // la encuesta tuviera una pregunta tipo "Ubicación" (la inmensa mayoría
    // no la tiene). Para las respuestas que quedaron sin resolver arriba
    // pero sí tienen GPS crudo (responses.location, lo mismo que alimenta el
    // mapa), se reverse-geocodifica ese punto como respaldo — con caché y un
    // tope por página (ver lib/geocode.ts) para no violar el límite de uso
    // de Nominatim. Lo que no alcance a resolverse en esta pasada sigue
    // mostrando "—", y normalmente ya cae en caché la próxima vez.
    const geocodeFallbackPoints = rawData
      .filter((r: any) => !locationByResponseId[r.id] && r.location && typeof r.location === "object" &&
        typeof (r.location.lat ?? r.location.latitude) === "number" &&
        typeof (r.location.lng ?? r.location.longitude) === "number")
      .map((r: any) => ({ id: r.id, lat: r.location.lat ?? r.location.latitude, lng: r.location.lng ?? r.location.longitude }))
    if (geocodeFallbackPoints.length > 0) {
      const geocoded = await reverseGeocodeBatch(admin, geocodeFallbackPoints)
      for (const [id, info] of Object.entries(geocoded)) {
        locationByResponseId[id] = info
      }
    }

    // Nombre del encuestado desde pregunta contact_info (mismo fallback que ya
    // tenía el detalle en app/api/reports/individual/[id]/route.ts — al
    // faltar acá, la lista mostraba "Sin asignar" para encuestados cuyo
    // nombre solo se guardó como respuesta a esa pregunta, sin documento
    // (respondent_name en responses solo se llena cuando hay docType+docNum),
    // mientras el detalle de esa misma respuesta sí lo mostraba (acta
    // 07/09/2026, seguimiento del ítem #22: "no toma el nombre del
    // encuestado" — pasaba solo para este subconjunto de respuestas).
    const respondentNameByResponseId: Record<string, string> = {}
    if (responseIds.length > 0) {
      const { data: contactAnswers } = await (admin as any)
        .from("answers")
        .select("response_id, value, questions!inner(type)")
        .in("response_id", responseIds)
        .eq("questions.type", "contact_info")
        .limit(2000)
      for (const a of (contactAnswers as any[]) || []) {
        if (respondentNameByResponseId[a.response_id]) continue // primera pregunta contact_info gana
        const val = a.value
        if (!val || typeof val !== "object") continue
        const fullName = val.fullName || [val.firstName, val.lastName].filter(Boolean).join(" ").trim() || null
        if (fullName) respondentNameByResponseId[a.response_id] = fullName
      }
    }

    return NextResponse.json({
      items: rawData.map((r: any) => mapListItem(r, surveyorInfoByAssignmentId, surveyorInfoBySurveyorId, surveyorInfoByRespondentId, locationByResponseId[r.id], respondentNameByResponseId[r.id])),
      total: totalCount,
      page,
      pageSize,
    })
  } catch (error) {
    console.error("Error en reports/individual API:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}

function mapListItem(
  r: any,
  surveyorInfoByAssignmentId: Record<string, SurveyorInfo> = {},
  surveyorInfoBySurveyorId:  Record<string, SurveyorInfo> = {},
  surveyorInfoByRespondentId: Record<string, SurveyorInfo> = {},
  locationInfo?: { ciudad: string | null; barrio: string | null },
  respondentNameFromContactInfo?: string
) {
  // started_at = inicio real de la respuesta. created_at/completed_at se
  // setean casi al mismo tiempo (al enviar), por eso no sirven para medir
  // duración — ver misma corrección en app/api/reports/route.ts.
  const durationSecs = (r.completed_at && r.started_at)
    ? Math.max(0, Math.round((new Date(r.completed_at).getTime() - new Date(r.started_at).getTime()) / 1000))
    : null

  // Encuestador: 1) asignación de zona (portal web), 2) metadata.surveyor_id
  // (APK), 3) respondent_id (web autenticada sin asignación, ej. .../collect)
  let surveyorInfo: SurveyorInfo | null = null
  if (r.assignment_id) {
    surveyorInfo = surveyorInfoByAssignmentId[r.assignment_id] ?? null
  }
  if (!surveyorInfo?.name && r.metadata?.surveyor_id) {
    surveyorInfo = surveyorInfoBySurveyorId[r.metadata.surveyor_id] ?? null
  }
  if (!surveyorInfo?.name && r.respondent_id) {
    surveyorInfo = surveyorInfoByRespondentId[r.respondent_id] ?? null
  }

  // Nombre del encuestado: 1) columna respondent_name (portal web),
  // 2) metadata.respondent_name (APK — la APK lo guarda ahí porque la columna
  //    responses.respondent_name no siempre se llena desde el dispositivo),
  // 3) respuesta a una pregunta contact_info (mismo fallback que el detalle).
  const respondentName: string | null =
    r.respondent_name
    ?? (typeof r.metadata?.respondent_name === "string" ? r.metadata.respondent_name : null)
    ?? respondentNameFromContactInfo
    ?? null

  return {
    id: r.id,
    // ID de la encuesta definido el 05/12/2026 (encuestador + fecha/hora
    // de Colombia, ej. 0120261203224415) — el mismo del Excel "Base de datos".
    code: responseShortCode({
      surveyorShortId: surveyorInfo?.shortId ?? null,
      startedAt: r.started_at ?? null,
      endedAt: r.completed_at || r.created_at || null,
    }),
    surveyId: r.survey_id,
    surveyTitle: r.surveys?.title ?? "Sin título",
    surveyorName:  surveyorInfo?.name  ?? null,
    surveyorEmail: surveyorInfo?.email ?? null,
    respondentName,
    createdAt: r.created_at,
    startedAt: r.started_at ?? null,
    completedAt: r.completed_at,
    durationSecs,
    status: r.status,
    outcome: resolveOutcome(r),
    incidenceType: r.incidence_type ?? null,
    hasLocation: !!(r.location && typeof r.location === "object"),
    ciudad: locationInfo?.ciudad ?? null,
    barrio: locationInfo?.barrio ?? null,
  }
}
