import { NextRequest, NextResponse } from "next/server"
import { createAdminSupabase } from "@/lib/supabase-server"
import { resolveCurrentSurveyor } from "@/lib/portal-encuestador/auth"
import { withSurveyorLocationFallback } from "@/lib/portal-encuestador/last-known-location"

// Crea la fila en `responses` para los casos que NUNCA pasan por
// POST /api/responses (que requiere al menos una respuesta contestada):
// una incidencia (vivienda cerrada, rechazo, etc. — pptx slide 3) o un
// abandono a mitad de encuesta (pptx slide 4). En ambos casos no hay
// preguntas respondidas, solo se necesita dejar constancia del intento y
// devolver un response_id real para poder ligar el segmento de audio
// grabado (ver app/api/portal-encuestador/recordings/[id]/route.ts).
const VALID_OUTCOMES = ["incidencia", "abandonada"] as const

export async function POST(request: NextRequest) {
  try {
    const surveyor = await resolveCurrentSurveyor()
    if (!surveyor) {
      return NextResponse.json({ error: "No autorizado o encuestador no vinculado" }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const { assignmentId, outcome, incidenceType, location, answers } = body as {
      assignmentId?: string
      outcome?: string
      incidenceType?: string
      location?: any
      // Ítem 09/09/2026: "la encuesta abandonada debe conservar lo
      // alcanzado a responder, no aparecer vacía". [{question_id, value}] —
      // mismo formato que arma normalizeSurveyAnswers() (lib/survey-preview-data.ts)
      // a partir del borrador en localStorage justo antes de abandonar (ver
      // handleAbandon en app/portal-encuestador/encuesta/[surveyId]/page.tsx).
      // Solo aplica a "abandonada" — una incidencia se reporta ANTES de
      // empezar a responder, nunca hay nada que guardar ahí.
      answers?: { question_id: string; value: any }[]
    }

    if (!assignmentId) {
      return NextResponse.json({ error: "assignmentId es requerido" }, { status: 400 })
    }
    if (!outcome || !VALID_OUTCOMES.includes(outcome as any)) {
      return NextResponse.json({ error: "outcome debe ser 'incidencia' o 'abandonada'" }, { status: 400 })
    }
    if (outcome === "incidencia" && !incidenceType) {
      return NextResponse.json({ error: "incidenceType es requerido cuando outcome='incidencia'" }, { status: 400 })
    }

    const admin = createAdminSupabase() as any

    // Verifica que la encuesta pertenezca a este encuestador (misma zona/asignación).
    // Fuente: survey_surveyor_zones, no la tabla legacy `assignments` — ver
    // sql/2026_07_fix_assignment_source_table.sql. El assignmentId que llega
    // acá es survey_surveyor_zones.id (lo devuelve
    // GET /api/portal-encuestador/assignments/[surveyId]).
    const { data: assignment } = await admin
      .from("survey_surveyor_zones")
      .select("id, survey_id")
      .eq("id", assignmentId)
      .eq("surveyor_id", surveyor.surveyorId)
      .maybeSingle()

    if (!assignment) {
      return NextResponse.json({ error: "Asignación no encontrada" }, { status: 404 })
    }

    // Ítem "Prueba/Activa" (05/10/2026): ver mismo comentario en
    // app/api/responses/route.ts — ya no se borran las respuestas de
    // prueba, se marcan para poder filtrarlas en Reportes.
    const { data: surveyForMode } = await admin.from("surveys").select("status").eq("id", assignment.survey_id).maybeSingle()
    const responseMode = (surveyForMode as any)?.status === "draft" ? "prueba" : "activa"

    const insertPayload: any = {
      survey_id: assignment.survey_id,
      // Ítem 14/09/2026: "las abandonadas/incidencias no aparecen en
      // Rendimiento por Encuestador, solo las descalificadas" — acá se
      // guardaba `respondent_id: null` a propósito (no hay respondiente
      // encuestado en una incidencia/abandono), pero /api/reports lo usa
      // TAMBIÉN como respaldo para identificar al ENCUESTADOR cuando
      // assignment_id no resuelve (ver unresolvedAssignment() ahí — pasa,
      // por ejemplo, si la fila de survey_surveyor_zones fue reasignada a
      // otra zona/encuesta después de creado este registro, cambiando su
      // survey_id). Los envíos que SÍ pasan por /api/responses (efectiva/
      // descalificado) guardan `respondent_id = session.user.id` con ese
      // mismo fin — acá replicamos el mismo criterio con el id del
      // encuestador autenticado (surveyor.userId), no del encuestado.
      respondent_id: surveyor.userId,
      location: await withSurveyorLocationFallback(admin, location, surveyor.surveyorId),
      status: "completed",
      response_mode: responseMode,
      completed_at: new Date().toISOString(),
      assignment_id: assignment.id,
      outcome,
      ...(outcome === "incidencia" ? { incidence_type: incidenceType } : {}),
    }

    let { data: responseData, error } = await admin
      .from("responses")
      .insert(insertPayload)
      .select("id")
      .single()

    // Fallback: si response_mode todavía no existe en la BD (migración
    // db/migrations/2026-10-08_add_response_mode_tracking.sql pendiente de
    // correr), reintenta sin esa columna en vez de tumbar el registro del
    // abandono/incidencia — mismo criterio que ya usa app/api/responses/route.ts.
    if (error && /response_mode/i.test(error.message || "")) {
      delete insertPayload.response_mode
      ;({ data: responseData, error } = await admin.from("responses").insert(insertPayload).select("id").single())
    }

    if (error || !responseData) {
      console.error("Error creando respuesta de incidencia/abandono:", error)
      return NextResponse.json({ error: error?.message || "No se pudo registrar" }, { status: 500 })
    }

    // Ítem 09/09/2026: guardar lo alcanzado a responder antes de abandonar
    // — mismo criterio de validación que /api/responses (POST): solo se
    // insertan question_id que realmente pertenecen a ESTA encuesta, el
    // resto se descarta en silencio (defensivo, no bloquea el registro del
    // abandono si algo viene mal formado). Mejor esfuerzo: un error acá no
    // debe hacer fallar el abandono en sí — la encuesta ya quedó registrada
    // como abandonada, perder algunas respuestas sueltas es preferible a
    // que el encuestador quede atascado sin poder salir de la pantalla.
    if (Array.isArray(answers) && answers.length > 0) {
      const candidateIds = Array.from(
        new Set(answers.filter((a) => typeof a?.question_id === "string").map((a) => a.question_id))
      )
      const { data: existingQuestions } = await admin
        .from("questions")
        .select("id")
        .eq("survey_id", assignment.survey_id)
        .in("id", candidateIds)
      const existingIds = new Set(((existingQuestions as any[]) || []).map((q) => q.id))

      const answersToInsert = answers
        .filter((a) => typeof a?.question_id === "string" && existingIds.has(a.question_id))
        .map((a) => ({
          response_id: responseData.id,
          question_id: a.question_id,
          value: a.value === undefined ? null : (typeof a.value === "object" ? a.value : { value: a.value }),
        }))

      if (answersToInsert.length > 0) {
        const { error: answersError } = await admin.from("answers").insert(answersToInsert)
        if (answersError) {
          console.error("Error guardando respuestas parciales de abandono:", answersError)
        }
      }
    }

    return NextResponse.json({ success: true, response_id: responseData.id })
  } catch (error) {
    console.error("Error en portal-encuestador/responses/finish POST:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}
