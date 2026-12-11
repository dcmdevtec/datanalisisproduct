import { NextRequest, NextResponse } from "next/server"
import { responseShortCode } from "@/lib/survey-database-export"
import { createServerSupabase, createAdminSupabase } from "@/lib/supabase-server"
import { requireRole } from "@/lib/api-auth"
import { resolveOutcome } from "@/lib/report-outcome"

// Detalle de una respuesta individual (pptx slide 22): preguntas + respuestas
// de esa encuesta en particular, más audio si existe (tabla media_files,
// type='audio', enlazado por answer_id). No requiere ningún cambio de schema:
// media_files ya existe en la base de datos actual.
function extractValue(val: any, questionType?: string): string {
  if (val === null || val === undefined) return ""
  if (typeof val === "string") return val
  if (typeof val === "number" || typeof val === "boolean") return String(val)
  if (Array.isArray(val)) return val.map(v => extractValue(v)).join(", ")
  if (typeof val === "object") {
    // Pregunta de ubicación GPS — mostrar solo los campos geográficos, no lat/lng crudos
    if (questionType === "location" || (val.lat !== undefined && val.lng !== undefined && (val.ciudad !== undefined || val.pais !== undefined))) {
      const parts = [val.ciudad, val.barrio, val.localidad, val.departamento, val.pais]
        .filter((s) => s && String(s).trim())
        .map((s) => String(s).trim())
      const coords = `(${Number(val.lat).toFixed(5)}, ${Number(val.lng).toFixed(5)})`
      return parts.length > 0 ? `${parts.join(", ")} ${coords}` : coords
    }
    if (val.value !== undefined) return extractValue(val.value)
    if (val.label !== undefined) return extractValue(val.label)
    if (val.text !== undefined) return extractValue(val.text)
    if (val.option !== undefined) return extractValue(val.option)
    const vals = Object.values(val).filter((v) => v !== null && v !== undefined && v !== "")
    if (vals.length > 0) return vals.map(v => extractValue(v)).join(", ")
    return ""
  }
  return String(val)
}

// SEGURIDAD (auditoría 2026-07-29): verificaba sesión pero no rol.
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    // Ítem "revisar los accesos y permisos de cada rol" (13/10/2026): el
    // list (app/api/reports/individual/route.ts) ya permite "coordinator"
    // — sin este fix, el coordinador veía la lista de Respuestas
    // Individuales pero no podía abrir el detalle de ninguna (bloqueado
    // acá con 403/401 implícito).
    const auth = await requireRole(["admin", "supervisor", "coordinator"])
    if (!auth.ok) return auth.response

    const { id: responseId } = await params
    const admin = createAdminSupabase()

    // CORRECCIÓN: mismo bug que el list — el nested join
    // assignments(surveyor_id, surveyors(name)) falla con .single() cuando
    // la respuesta no tiene assignment_id (enviada desde APK sin asignación),
    // retornando error y por lo tanto 404. Se separa el nombre del encuestador.
    const { data: response, error: responseError } = await admin
      .from("responses")
      .select(
        "id, survey_id, assignment_id, created_at, completed_at, started_at, status, outcome, incidence_type, respondent_name, respondent_document_type, respondent_id, metadata, location, surveys(title, description)"
      )
      .eq("id", responseId)
      .single()

    if (responseError || !response) {
      console.error("Error fetching response detail:", responseError)
      return NextResponse.json({ error: "Respuesta no encontrada" }, { status: 404 })
    }
    const r: any = response

    // Lookup del encuestador — mismo fix que el list API (2026-08-12):
    // responses.assignment_id apunta a survey_surveyor_zones.id, no a assignments.id.
    let surveyorId: string | null = null
    let surveyorName: string | null = null
    let surveyorEmail: string | null = null
    if (r.assignment_id) {
      // 1️⃣ survey_surveyor_zones (flujo real del portal encuestador)
      const { data: sszRow } = await (admin as any)
        .from("survey_surveyor_zones")
        .select("id, surveyors(id, name, email)")
        .eq("id", r.assignment_id)
        .maybeSingle()
      if (sszRow?.surveyors) {
        surveyorId = (sszRow as any).surveyors?.id ?? null
        surveyorName = (sszRow as any).surveyors?.name ?? null
        surveyorEmail = (sszRow as any).surveyors?.email ?? null
      } else {
        // 2️⃣ Fallback: assignments legacy
        const { data: assignment } = await (admin as any)
          .from("assignments")
          .select("surveyors(id, name, email)")
          .eq("id", r.assignment_id)
          .maybeSingle()
        surveyorId = (assignment as any)?.surveyors?.id ?? null
        surveyorName = (assignment as any)?.surveyors?.name ?? null
        surveyorEmail = (assignment as any)?.surveyors?.email ?? null
      }
    }

    // Ítem 26/10/2026 ("las incidencias siguen sin aparecer en el
    // detalle"): si la fila de survey_surveyor_zones de esta respuesta fue
    // reasignada DESPUÉS de creada (mismo caso que ya se documentó y
    // corrigió en app/api/reports/route.ts para el filtro de Encuestador),
    // sszRow/assignment salían null y surveyorId se quedaba null — lo que
    // además de perder el nombre del encuestador en esta pantalla,
    // bloqueaba por completo el respaldo de audio de abajo (exige
    // surveyorId no-nulo para buscar su turno activo). Mismo respaldo ya
    // usado en otros endpoints: metadata.surveyor_id (lo manda la APK
    // directo) o respondent_id (que para incidencia/abandono guarda el id
    // del ENCUESTADOR, no del encuestado — ver comentario en
    // app/api/portal-encuestador/responses/finish/route.ts).
    if (!surveyorId) {
      const metaSurveyorId = (r.metadata as any)?.surveyor_id as string | undefined
      if (metaSurveyorId) {
        const { data: metaSurveyor } = await admin.from("surveyors").select("id, name, email").eq("id", metaSurveyorId).maybeSingle()
        if (metaSurveyor) {
          surveyorId = (metaSurveyor as any).id
          surveyorName = (metaSurveyor as any).name ?? null
          surveyorEmail = (metaSurveyor as any).email ?? null
        }
      }
    }
    if (!surveyorId && r.respondent_id) {
      const { data: byUserId } = await admin.from("surveyors").select("id, name, email").eq("user_id", r.respondent_id).maybeSingle()
      const resolved = byUserId ?? (await admin.from("surveyors").select("id, name, email").eq("id", r.respondent_id).maybeSingle()).data
      if (resolved) {
        surveyorId = (resolved as any).id
        surveyorName = (resolved as any).name ?? null
        surveyorEmail = (resolved as any).email ?? null
      }
    }

    // ID de la encuesta (pedido 10/12/2026): el mismo del Excel "Base de
    // datos" — ID corto del encuestador + fecha/hora de Colombia.
    let surveyorShortId: number | null = null
    if (surveyorId) {
      const { data: sv } = await (admin as any).from("surveyors").select("short_id").eq("id", surveyorId).maybeSingle()
      surveyorShortId = typeof sv?.short_id === "number" ? sv.short_id : null
    }
    const code = responseShortCode({
      surveyorShortId,
      startedAt: r.started_at ?? null,
      endedAt: r.completed_at || r.created_at || null,
    })

    const { data: answers } = await admin
      .from("answers")
      .select("id, question_id, value, questions(id, text, type, options, order_num, section_id, matrix_rows, matrix_cols, settings)")
      .eq("response_id", responseId)

    const answerList = (answers as any[]) || []
    const answerIds = answerList.map((a: any) => a.id)

    // Audio (y cualquier otro media) ligado a las respuestas de esta encuesta.
    let mediaByAnswerId: Record<string, { type: string; remoteUrl: string | null; localPath: string | null }[]> = {}
    if (answerIds.length > 0) {
      const { data: media } = await admin
        .from("media_files")
        .select("answer_id, type, remote_url, local_path")
        .in("answer_id", answerIds)
      for (const m of (media as any[]) || []) {
        if (!mediaByAnswerId[m.answer_id]) mediaByAnswerId[m.answer_id] = []
        mediaByAnswerId[m.answer_id].push({ type: m.type, remoteUrl: m.remote_url, localPath: m.local_path })
      }
    }

    const questions = (await Promise.all(
      answerList
        .filter((a: any) => a.questions !== null)
        .map(async (a: any) => {
          const q = a.questions
          const media = mediaByAnswerId[a.id] || []
          const audio = media.find((m) => m.type === "audio" && m.remoteUrl) || null

          // Preguntas tipo archivo/foto (auditoría 2026-07-29): el valor
          // real ahora es un arreglo de descriptores {status:'uploaded',
          // path, name, type} (ver app/api/response-files/upload/route.ts
          // y app/preview/survey/page.tsx). Se generan URLs firmadas de
          // corta duración (1h) para poder verlas/descargarlas desde el
          // panel — el bucket 'response-media' es privado, igual que las
          // grabaciones de audio (mismo patrón que
          // app/api/surveys/[id]/recordings/route.ts).
          let fileUrls: { name: string; url: string | null; type: string; path?: string }[] = []
          if (q.type === "file" || q.type === "image_upload") {
            // Normaliza el valor al formato [{path, name, type}]. Soporta 3 formatos:
            // 1. JSON array de objetos: [{status:'uploaded', path, name, type}] — formato web actual
            // 2. String CSV del APK: "nombre.jpg, survey-responses/..., size, image/jpeg, uploaded"
            // 3. String CSV sin path (APK local antes de subir): "file:///..., nombre.jpg, size, type"
            const normalizeToFileList = (val: any): { path: string; name: string; type: string }[] => {
              if (Array.isArray(val)) {
                return val
                  .filter((f: any) => f && typeof f === "object" && typeof f.path === "string" && f.path.startsWith("survey-responses/"))
                  .map((f: any) => ({ path: f.path, name: f.name || f.path.split("/").pop() || "", type: f.type || "image/jpeg" }))
              }
              if (typeof val === "string" && val.trim()) {
                // APK format: "filename, survey-responses/..., size, mimetype, status"
                const parts = val.split(",").map((s) => s.trim())
                const pathPart = parts.find((p) => p.startsWith("survey-responses/"))
                if (pathPart) {
                  const name = parts[0] || pathPart.split("/").pop() || ""
                  const type = parts.find((p) => p.startsWith("image/") || p === "application/pdf") || "image/jpeg"
                  return [{ path: pathPart, name, type }]
                }
                // Local APK path (file:///...) — no se puede resolver, skip
              }
              return []
            }

            const fileList = normalizeToFileList(a.value)
            fileUrls = await Promise.all(
              fileList.map(async (f) => {
                const { data: signed } = await admin.storage.from("response-media").createSignedUrl(f.path, 3600)
                return { name: f.name, url: signed?.signedUrl ?? null, type: f.type, path: f.path }
              })
            )
          }

          return {
            questionId: q.id,
            answerId: a.id,
            text: q.text || "Sin texto",
            type: q.type,
            orderNum: q.order_num ?? 0,
            sectionId: q.section_id ?? null,
            answer: extractValue(a.value, q.type),
            rawAnswer: a.value,
            // Ítem #26 (acta 07/09/2026): opciones válidas de la pregunta,
            // para que el frontend restrinja la edición a un selector en vez
            // de texto libre (ver individual-responses-tab.tsx).
            options: q.options || null,
            matrixRows: q.matrix_rows || q.settings?.matrixRows || null,
            matrixCols: q.matrix_cols || q.settings?.matrixCols || null,
            // Ítem #25 (acta 07/09/2026, ampliado 09/09/2026): tipo de celda
            // de la matriz. Ahora TODOS los tipos tienen editor en el
            // frontend (antes solo radio/checkbox) — select necesita las
            // opciones por columna, rating necesita la escala.
            matrixCellType: q.settings?.matrixCellType || "radio",
            matrixColOptions: q.settings?.matrixColOptions || null,
            matrixRatingScale: q.settings?.matrixRatingScale || 5,
            audioUrl: audio?.remoteUrl ?? null,
            fileUrls,
          }
        })
    )).sort((a, b) => a.orderNum - b.orderNum) // se re-ordena abajo con el criterio correcto (sección → orden)

    // Bug reportado 09/09/2026: "el orden de las preguntas están saliendo
    // desordenadas... en detalle de la encuesta individual". Causa raíz:
    // order_num de `questions` es correlativo DENTRO de cada sección (0,1,2...
    // se repite en cada sección, ver create-survey/page.tsx), no global. El
    // sort de arriba solo comparaba orderNum entre preguntas de TODAS las
    // secciones — con encuestas de más de una sección, preguntas con el mismo
    // orderNum (ej. la primera de la sección 1 y la primera de la sección 2)
    // quedaban en el orden en que Supabase las devolvió, no en el orden real
    // del builder. Mismo fix que ya tiene app/api/reports/route.ts
    // (questionBreakdowns): ordenar primero por order_num de la SECCIÓN y
    // luego por order_num de la pregunta dentro de ella.
    let sectionOrderById: Record<string, number> = {}
    if (r.survey_id) {
      const { data: sectionsForOrder } = await admin
        .from("survey_sections")
        .select("id, order_num")
        .eq("survey_id", r.survey_id)
      for (const s of (sectionsForOrder as any[]) || []) sectionOrderById[s.id] = s.order_num ?? 0
    }
    questions.sort((a, b) => {
      const sa = a.sectionId ? (sectionOrderById[a.sectionId] ?? 0) : 0
      const sb = b.sectionId ? (sectionOrderById[b.sectionId] ?? 0) : 0
      if (sa !== sb) return sa - sb
      return a.orderNum - b.orderNum
    })

    const durationSecs = (r.completed_at && r.started_at)
      ? Math.max(0, Math.round((new Date(r.completed_at).getTime() - new Date(r.started_at).getTime()) / 1000))
      : null

    // Extraer nombre del encuestado desde pregunta contact_info si respondent_name es null.
    // El APK solo popula respondent_name cuando hay docType + docNum (ver /api/responses/route.ts).
    // Si solo hay nombre sin documento, lo rescatamos aquí directamente de la respuesta.
    let respondentName: string | null = r.respondent_name ?? null
    let respondentContact: { email?: string; phone?: string; documentType?: string; documentNumber?: string } | null = null
    if (!respondentName) {
      const contactAnswer = questions.find((q) => q.type === "contact_info")
      if (contactAnswer?.rawAnswer && typeof contactAnswer.rawAnswer === "object") {
        const val = contactAnswer.rawAnswer as any
        const fullName = val.fullName || [val.firstName, val.lastName].filter(Boolean).join(" ").trim() || null
        if (fullName) respondentName = fullName
        respondentContact = {
          email: val.email || undefined,
          phone: val.phone || undefined,
          documentType: val.documentType || undefined,
          documentNumber: val.documentNumber || undefined,
        }
      }
    }

    // Grabación del portal encuestador para esta respuesta específica.
    // surveyor_recordings.response_id es el vínculo. Puede no existir si:
    // (a) la encuesta fue tomada desde la vista previa web (no el portal),
    // (b) la tabla surveyor_recordings no existe todavía en la DB,
    // (c) allowAudio=false, o (d) el upload falló.
    let surveyorRecording: { audioUrl: string | null; durationSecs: number | null; startedAt: string | null } | null = null
    // Reunión 2026-08-27 ("no está tomando el audio desde la incidencia") +
    // aclaración 2026-08-31: el motor de grabación del portal (ver
    // lib/portal-encuestador/use-shift-recording.ts) YA graba de fondo sin
    // parar desde que arranca el turno (scope='shift') — el audio de "antes
    // de iniciar la encuesta" (consultar si hay incidencia, negociar con el
    // encuestado) nunca se pierde, se sube igual que cualquier otro
    // segmento. El problema real era que este endpoint solo traía el
    // segmento scope='survey' (desde que se toca "Iniciar Encuesta"): el
    // audio de fondo quedaba huérfano, subido pero invisible para quien
    // revisa la encuesta acá. Se agregan los segmentos scope='shift' del
    // mismo turno que terminan justo antes de que arrancara este, con un
    // límite de 30 min hacia atrás (suficiente para cualquier consulta de
    // incidencia real, evita traer audio de mucho antes en el turno).
    let preSurveyRecordings: { audioUrl: string; durationSecs: number | null; startedAt: string | null }[] = []
    try {
      const { data: recRow } = await (admin as any)
        .from("surveyor_recordings")
        .select("id, shift_id, storage_path, duration_secs, started_at, upload_status")
        .eq("response_id", responseId)
        .eq("scope", "survey")
        .eq("upload_status", "uploaded")
        .limit(1)
        .maybeSingle() as { data: { id: string; shift_id: string | null; storage_path: string; duration_secs: number | null; started_at: string | null } | null }

      if (recRow?.storage_path) {
        const { data: signed } = await admin.storage
          .from("response-media")
          .createSignedUrl(recRow.storage_path, 3600)
        surveyorRecording = {
          audioUrl: signed?.signedUrl ?? null,
          durationSecs: recRow.duration_secs ?? null,
          startedAt: recRow.started_at ?? null,
        }
      }

      // Ítem 26/11/2026: audios "antes" ligados directamente a esta
      // respuesta por el portal (ver POST /api/portal-encuestador/recordings/link).
      // Si existen, son exactamente los de este intento y se salta la
      // ventana por hora de abajo, que queda solo para audios viejos.
      type PreRow = { shift_id: string | null; storage_path: string | null; duration_secs: number | null; started_at: string | null }
      const { data: linkedPreRows } = await (admin as any)
        .from("surveyor_recordings")
        .select("shift_id, storage_path, duration_secs, started_at")
        .eq("response_id", responseId)
        .eq("scope", "shift")
        .eq("upload_status", "uploaded")
        .order("started_at", { ascending: true }) as { data: PreRow[] | null }
      const hasLinkedPre = (linkedPreRows || []).length > 0
      const preRowsToShow: PreRow[] = [...(linkedPreRows || [])]
      // Lo que pasó ANTES de abrir la encuesta en el celular: el segmento
      // inmediatamente anterior al primer clip ligado, si no pertenece a otra
      // respuesta — mismo criterio que lib/audio-attribution.ts (repositorio
      // y ZIP), para que las tres vistas muestren lo mismo.
      const firstLinked = preRowsToShow[0]
      if (firstLinked?.shift_id && firstLinked.started_at) {
        const { data: prevClip } = await (admin as any)
          .from("surveyor_recordings")
          .select("shift_id, response_id, storage_path, duration_secs, started_at, upload_status")
          .eq("shift_id", firstLinked.shift_id)
          .eq("scope", "shift")
          .lt("started_at", firstLinked.started_at)
          .order("started_at", { ascending: false })
          .limit(1)
          .maybeSingle()
        if (prevClip && !prevClip.response_id && prevClip.upload_status === "uploaded" && prevClip.storage_path) {
          preRowsToShow.unshift(prevClip)
        }
      }
      for (const row of preRowsToShow) {
        if (!row.storage_path) continue
        const { data: signed } = await admin.storage
          .from("response-media")
          .createSignedUrl(row.storage_path, 3600)
        if (signed?.signedUrl) {
          preSurveyRecordings.push({
            audioUrl: signed.signedUrl,
            durationSecs: row.duration_secs ?? null,
            startedAt: row.started_at ?? null,
          })
        }
      }

      if (!hasLinkedPre && recRow?.shift_id && recRow.started_at) {
        // Ítem 09/09/2026: "debe quedar claro a qué encuesta o intento
        // pertenece cada audio — esto puede pasar porque el encuestador
        // entra, sale o abandona varias veces". Causa raíz: el límite de
        // abajo (30 min hacia atrás) es una ventana FIJA, sin importar si
        // en esos 30 min hubo un intento ANTERIOR de este mismo turno (una
        // encuesta abandonada, por ejemplo) — sus segmentos scope='shift'
        // quedaban mezclados como si fueran "antes de iniciar ESTA
        // encuesta", cuando en realidad pertenecían al intento previo. Se
        // acota el límite inferior al final del segmento scope='survey'
        // anterior más reciente de este mismo turno (si existe uno) —
        // así cada clip "antes de iniciar" solo puede pertenecer a UN
        // intento. Si no hay un intento previo cerca, se conserva la
        // ventana fija de 30 min como estaba.
        let lowerBound = new Date(new Date(recRow.started_at).getTime() - 30 * 60 * 1000).toISOString()
        const { data: prevAttempt } = await (admin as any)
          .from("surveyor_recordings")
          .select("ended_at")
          .eq("shift_id", recRow.shift_id)
          .eq("scope", "survey")
          .not("id", "eq", recRow.id)
          .lt("started_at", recRow.started_at)
          .gte("started_at", lowerBound)
          .order("started_at", { ascending: false })
          .limit(1)
          .maybeSingle() as { data: { ended_at: string | null } | null }
        if (prevAttempt?.ended_at && prevAttempt.ended_at > lowerBound) {
          lowerBound = prevAttempt.ended_at
        }
        const { data: preRows } = await (admin as any)
          .from("surveyor_recordings")
          .select("storage_path, duration_secs, started_at")
          .eq("shift_id", recRow.shift_id)
          .eq("scope", "shift")
          .eq("upload_status", "uploaded")
          .is("response_id", null)
          .gte("started_at", lowerBound)
          .lt("started_at", recRow.started_at)
          .order("started_at", { ascending: true })
          .limit(10) as { data: { storage_path: string; duration_secs: number | null; started_at: string | null }[] | null }

        for (const row of preRows || []) {
          if (!row.storage_path) continue
          const { data: signed } = await admin.storage
            .from("response-media")
            .createSignedUrl(row.storage_path, 3600)
          if (signed?.signedUrl) {
            preSurveyRecordings.push({
              audioUrl: signed.signedUrl,
              durationSecs: row.duration_secs ?? null,
              startedAt: row.started_at ?? null,
            })
          }
        }
      }

      // Ítem 19/10/2026 ("las incidencias no se están grabando los audios,
      // esto no se está mostrando"): una incidencia se reporta ANTES de
      // tocar "Iniciar Encuesta" (ver handleReportIncidence en
      // app/portal-encuestador/encuesta/[surveyId]/page.tsx) — nunca se
      // llama a recording.startSurveySegment() para ese intento, así que
      // NUNCA existe una fila scope='survey' con este response_id (recRow
      // arriba siempre sale null) y todo el bloque de arriba se salta
      // entero. El audio de la conversación SÍ se grabó igual — queda en
      // el segmento de turno (scope='shift') de fondo, que nunca se
      // paraba — pero no había ningún camino en este endpoint para
      // encontrarlo sin esa fila ancla. Se busca directamente el turno que
      // estaba activo del encuestador al momento de esta respuesta
      // (surveyor_shifts) y sus segmentos scope='shift' en los 30 min
      // previos — misma ventana que ya se usaba arriba para "antes de
      // iniciar la encuesta", solo que sin requerir el ancla scope='survey'.
      if (!hasLinkedPre && !recRow && surveyorId && r.created_at) {
        const { data: activeShift } = await (admin as any)
          .from("surveyor_shifts")
          .select("id")
          .eq("surveyor_id", surveyorId)
          .lte("started_at", r.created_at)
          .or(`ended_at.is.null,ended_at.gte.${r.created_at}`)
          .order("started_at", { ascending: false })
          .limit(1)
          .maybeSingle() as { data: { id: string } | null }

        if (activeShift?.id) {
          const lowerBound = new Date(new Date(r.created_at).getTime() - 30 * 60 * 1000).toISOString()
          const { data: incidenceRows } = await (admin as any)
            .from("surveyor_recordings")
            .select("storage_path, duration_secs, started_at")
            .eq("shift_id", activeShift.id)
            .eq("scope", "shift")
            .eq("upload_status", "uploaded")
            .is("response_id", null)
            .gte("started_at", lowerBound)
            .lte("started_at", r.created_at)
            .order("started_at", { ascending: true })
            .limit(10) as { data: { storage_path: string; duration_secs: number | null; started_at: string | null }[] | null }

          for (const row of incidenceRows || []) {
            if (!row.storage_path) continue
            const { data: signed } = await admin.storage
              .from("response-media")
              .createSignedUrl(row.storage_path, 3600)
            if (signed?.signedUrl) {
              preSurveyRecordings.push({
                audioUrl: signed.signedUrl,
                durationSecs: row.duration_secs ?? null,
                startedAt: row.started_at ?? null,
              })
            }
          }
        }
      }
    } catch {
      // Silencioso: surveyor_recordings podría no existir todavía
    }

    return NextResponse.json({
      id: r.id,
      code,
      surveyId: r.survey_id,
      surveyTitle: r.surveys?.title ?? "Sin título",
      surveyDescription: r.surveys?.description ?? null,
      surveyorName,
      surveyorEmail,
      respondentName,
      respondentContact,
      respondentDocumentType: r.respondent_document_type ?? null,
      createdAt: r.created_at,
      completedAt: r.completed_at,
      durationSecs,
      status: r.status,
      outcome: resolveOutcome(r),
      incidenceType: r.incidence_type ?? null,
      location: r.location ?? null,
      surveyorRecording,
      preSurveyRecordings,
      questions,
    })
  } catch (error) {
    console.error("Error en reports/individual/[id] API:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}

// PATCH /api/reports/individual/[id] — edita el valor de UNA respuesta a una
// pregunta puntual de esta encuesta (reunión 2026-08-27: "Tener la opción de
// editar las respuestas por pregunta de una encuesta"). Body:
// { answerId: string, value: any }. Mismo rol que el GET (admin/supervisor):
// corregir un dato mal digitado en campo es trabajo de supervisión, no algo
// tan destructivo como borrar la encuesta completa (eso sí queda solo para
// admin, ver DELETE más abajo).
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    // Mismo criterio que el GET de arriba: coordinador ya ve y gestiona
    // este módulo igual que supervisor, no tiene sentido que pueda ver el
    // detalle pero no corregir un dato mal digitado.
    const auth = await requireRole(["admin", "supervisor", "coordinator"])
    if (!auth.ok) return auth.response

    const { id: responseId } = await params
    const body = await request.json().catch(() => null)
    const answerId = body?.answerId
    if (!answerId || typeof answerId !== "string") {
      return NextResponse.json({ error: "answerId es requerido" }, { status: 400 })
    }
    if (!("value" in (body ?? {}))) {
      return NextResponse.json({ error: "value es requerido" }, { status: 400 })
    }

    const admin = createAdminSupabase()

    // Confirmar que la respuesta (answer) realmente pertenece a esta
    // encuesta individual — sin esto, cualquier answerId válido de CUALQUIER
    // otra respuesta se podría sobreescribir desde este endpoint.
    const { data: answerRow, error: fetchError } = await admin
      .from("answers")
      .select("id, response_id, question_id, questions(type, options, matrix_rows, matrix_cols, settings)")
      .eq("id", answerId)
      .maybeSingle()

    if (fetchError || !answerRow || (answerRow as any).response_id !== responseId) {
      return NextResponse.json({ error: "La respuesta no pertenece a esta encuesta" }, { status: 404 })
    }

    // Acta 07/09/2026, ítem #26: "cada pregunta se podría modificar,
    // únicamente con las opciones de respuestas creadas para esa pregunta" —
    // antes se podía guardar cualquier texto libre para CUALQUIER tipo de
    // pregunta. Para las de opción fija (multiple_choice/dropdown de una sola
    // respuesta, checkbox de varias), se valida server-side que lo enviado
    // sea (o esté compuesto únicamente por) opciones reales de esa pregunta —
    // el frontend ya restringe la UI a un selector/checklist (ver
    // components/reports/individual-responses-tab.tsx), esto es la
    // salvaguarda por si alguien pega el request a mano.
    const question = (answerRow as any).questions as {
      type: string; options: any[] | null
      matrix_rows: string[] | null; matrix_cols: string[] | null; settings: any
    } | null
    if (question && ["multiple_choice", "dropdown", "checkbox"].includes(question.type)) {
      const validLabels = new Set(
        (question.options || []).map((opt: any) => String(opt && typeof opt === "object" ? (opt.label ?? opt.value ?? "") : opt ?? ""))
      )
      const submitted: string[] = Array.isArray(body.value) ? body.value.map((v: any) => String(v)) : [String(body.value)]
      const invalid = submitted.filter((v) => !validLabels.has(v))
      if (invalid.length > 0) {
        return NextResponse.json(
          { error: `Valor no válido para esta pregunta: ${invalid.join(", ")}. Debe ser una de las opciones configuradas.` },
          { status: 400 }
        )
      }
    }

    // Ítem #25 (acta 07/09/2026): editor de tablas matriz — value acá es el
    // objeto COMPLETO de la matriz (una fila de `answers` cubre todas las
    // filas/columnas), keyed por índice de fila. Se valida que cada celda
    // seleccionada corresponda a una columna real de la matriz — incluso
    // aunque el frontend ya restrinja la UI a filas/columnas configuradas.
    if (question?.type === "matrix") {
      const matrixCols: string[] = question.matrix_cols || question.settings?.matrixCols || []
      const cellType = question.settings?.matrixCellType || "radio"
      if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
        return NextResponse.json({ error: "El valor de una matriz debe ser un objeto {fila: columna(s)}" }, { status: 400 })
      }
      if ((cellType === "radio" || cellType === "checkbox") && matrixCols.length > 0) {
        for (const cellValue of Object.values(body.value as Record<string, any>)) {
          const values = Array.isArray(cellValue) ? cellValue : [cellValue]
          for (const v of values) {
            // radio guarda el TEXTO de columna; checkbox guarda el ÍNDICE
            // (ver mismo formato leído en components/reports/individual-responses-tab.tsx)
            const label = typeof v === "number" ? matrixCols[v] : v
            if (label !== undefined && label !== null && label !== "" && !matrixCols.includes(String(label))) {
              return NextResponse.json(
                { error: `Columna no válida en la matriz: ${label}` },
                { status: 400 }
              )
            }
          }
        }
      }
      // Ítem 09/09/2026: celda tipo "select" (lista desplegable) — cada
      // celda guarda el texto elegido de matrixColOptions[colIdx], keyed por
      // "rowIdx_colIdx" (mismo formato que arma app/preview/survey/page.tsx
      // al consolidar answers[`${questionId}_${row}_${col}`] al enviar).
      const matrixColOptions: string[][] | null = question.settings?.matrixColOptions || null
      if (cellType === "select" && matrixColOptions) {
        for (const [cellKey, cellValue] of Object.entries(body.value as Record<string, any>)) {
          if (cellValue === undefined || cellValue === null || cellValue === "") continue
          const colIdx = Number(String(cellKey).split("_")[1])
          const validOptions = matrixColOptions[colIdx]
          if (Number.isFinite(colIdx) && Array.isArray(validOptions) && !validOptions.map(String).includes(String(cellValue))) {
            return NextResponse.json(
              { error: `Opción no válida en la matriz: ${cellValue}` },
              { status: 400 }
            )
          }
        }
      }
    }

    const { error: updateError } = await admin
      .from("answers")
      .update({ value: body.value })
      .eq("id", answerId)

    if (updateError) {
      console.error("Error actualizando answer:", updateError)
      return NextResponse.json({ error: "No se pudo guardar el cambio" }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Error en PATCH reports/individual/[id]:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}

// DELETE /api/reports/individual/[id] — elimina una respuesta individual
// completa (reunión 2026-08-27: "Tener la opción de Eliminar la encuesta
// individual"). Solo admin — un supervisor no debería poder borrar datos de
// campo, solo verlos. Borra en cascada: media_files ligados a las answers
// de esta respuesta, luego las answers, y por último la respuesta. No se
// borran los archivos del storage (fuera de alcance; quedan huérfanos, igual
// que ya pasa con handleDeleteFile en la UI de individual-responses-tab).
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireRole(["admin"])
    if (!auth.ok) return auth.response

    const { id: responseId } = await params
    const admin = createAdminSupabase()

    const { data: answerRows } = await admin.from("answers").select("id").eq("response_id", responseId)
    const answerIds = ((answerRows as any[]) || []).map((a) => a.id)

    if (answerIds.length > 0) {
      await admin.from("media_files").delete().in("answer_id", answerIds)
      await admin.from("answers").delete().in("id", answerIds)
    }

    const { error: deleteError } = await admin.from("responses").delete().eq("id", responseId)
    if (deleteError) {
      console.error("Error eliminando respuesta:", deleteError)
      return NextResponse.json({ error: "No se pudo eliminar la respuesta" }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Error en DELETE reports/individual/[id]:", error)
    return NextResponse.json({ error: "Error interno del servidor" }, { status: 500 })
  }
}
