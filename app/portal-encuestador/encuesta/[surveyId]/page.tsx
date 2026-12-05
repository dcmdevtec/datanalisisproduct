"use client"

import { useEffect, useState, useCallback, useRef } from "react"
import { useParams, useRouter } from "next/navigation"
import dynamic from "next/dynamic"
import { useAuth } from "@/components/auth-provider"
import supabase from "@/lib/supabase/client"
import { useRecordingContext } from "@/lib/portal-encuestador/recording-context"
import { IncidenceScreen } from "@/components/portal-encuestador/incidence-screen"
import { AbandonSurveyButton } from "@/components/portal-encuestador/abandon-survey-button"
import { IosLockWarning } from "@/components/portal-encuestador/ios-lock-warning"
import { useToast } from "@/components/ui/use-toast"
import { loadSurveyIntoPreviewStorage, normalizeSurveyAnswers } from "@/lib/survey-preview-data"
import { Loader2 } from "lucide-react"

// Renderer real de encuestas — se carga dinámico (sin SSR) igual que en
// /encuesta/[id] y /preview/survey, ya que depende de APIs de navegador
// (localStorage, MediaRecorder indirectamente vía el portal, etc).
const SurveyPreviewPage = dynamic(() => import("@/app/preview/survey/page"), { ssr: false })

// Ítem 09/09/2026: "el mapa muestra principalmente efectivas y
// descalificadas — debe incluir también incidencias y abandonadas". Causa
// raíz: al abandonar o reportar una incidencia, este componente NUNCA
// mandaba `location` en el body de /api/portal-encuestador/responses/finish
// (a diferencia de una encuesta completada, donde app/preview/survey/page.tsx
// sí captura la ubicación al enviar) — esas respuestas quedaban SIEMPRE sin
// coordenadas, y el mapa (que filtra por `r.location` existente, ver
// app/api/reports/route.ts) nunca podía mostrarlas sin importar el filtro de
// tipo elegido. Mejor esfuerzo: no bloquea el abandono/incidencia si el
// permiso de ubicación fue denegado o no hay señal a tiempo (mismo patrón
// que preview/survey/page.tsx).
function getBestEffortLocation(): Promise<{ lat: number; lng: number } | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      resolve(null)
      return
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 }
    )
  })
}

type Stage = "loading" | "incidence" | "survey" | "denied" | "not-found"

interface AssignmentInfo {
  assignmentId: string
  surveyId: string
  title: string
  description: string | null
  zoneName: string
  // Pedido 2026-07-29: toggles reales de la encuesta (antes decorativos,
  // ver app/api/portal-encuestador/assignments/[id]/route.ts) — controlan
  // si esta encuesta puntual graba audio y reporta ubicación mientras se
  // está respondiendo. Fuera de una encuesta (dashboard, entre asignaciones)
  // ambos siguen activos siempre, sin importar esta configuración.
  allowAudio: boolean
  collectLocation: boolean
}

// Ruta autenticada de toma de encuesta para el portal de encuestador. NO usa
// el enlace público /encuesta/[id] (anónimo, sin zona, sin incidencia, sin
// abandonar) — envuelve el mismo motor de encuestas con: verificación de que
// la encuesta pertenece al encuestador logueado, la pantalla de incidencia
// previa (pptx slide 3), el botón abandonar (pptx slide 4), y el wiring de
// los segmentos de grabación por encuesta (ver FASE2_PENDIENTE.md).
export default function PortalEncuestadorSurveyPage() {
  const { surveyId } = useParams<{ surveyId: string }>()
  const router = useRouter()
  const { user, loading: authLoading } = useAuth()
  const { toast } = useToast()
  const recording = useRecordingContext()

  const [stage, setStage] = useState<Stage>("loading")
  const [assignment, setAssignment] = useState<AssignmentInfo | null>(null)
  const [startingSurvey, setStartingSurvey] = useState(false)
  // Bug reportado 2026-07-29 ("al finalizar la encuesta no se está limpiando
  // el botón de abandonar"): handleSubmitted espera 1.5s antes de navegar de
  // vuelta al dashboard (para que se alcance a ver la pantalla de "enviada"
  // del motor de encuestas) — durante esa ventana `stage` seguía siendo
  // "survey" y el botón "Abandonar encuesta" quedaba visible y clickeable
  // sobre una encuesta que ya se envió. Este flag lo oculta de inmediato,
  // sin esperar a la navegación.
  const [justSubmitted, setJustSubmitted] = useState(false)
  // Aviso de iPhone: se cierra una vez por intento (no reaparece al pasar de
  // la pantalla de incidencia a la encuesta).
  const [iosWarningDismissed, setIosWarningDismissed] = useState(false)
  const verifiedRef = useRef(false)

  // Verifica rol + que la encuesta esté realmente asignada a este encuestador.
  // OJO: recording.status DELIBERADAMENTE no está en las dependencias. Si lo
  // estuviera, cada vez que handleStartSurvey/endSurveySegment cambian el
  // status ("recording-shift" <-> "recording-survey") este efecto se
  // repetiría completo y pisaría stage con "incidence" otra vez, devolviendo
  // al encuestador a la pantalla de incidencia justo después de haber
  // arrancado la encuesta. Solo nos interesa el status en el momento en que
  // se entra a la página (gate inicial), no como trigger de re-verificación.
  useEffect(() => {
    if (verifiedRef.current) return
    if (authLoading) return
    if (!user) { router.push("/login"); return }
    verifiedRef.current = true
    let cancelled = false
    ;(async () => {
      const { data } = await supabase.from("users").select("role").eq("id", user.id).single()
      if (cancelled) return
      if ((data as any)?.role !== "surveyor") { router.push("/dashboard"); return }

      // La grabación del turno debe estar activa (se arranca desde el
      // dashboard, apenas se da el consentimiento). Si alguien llega acá
      // directo por URL sin haber pasado por ahí, lo mandamos al dashboard.
      if (recording.status !== "recording-shift" && recording.status !== "recording-survey") {
        router.push("/portal-encuestador")
        return
      }

      try {
        const res = await fetch(`/api/portal-encuestador/assignments/${surveyId}`)
        if (!res.ok) { if (!cancelled) setStage("not-found"); return }
        const json = await res.json()
        if (cancelled) return
        setAssignment(json)
        setStage("incidence")
        // Corta el audio de fondo acá: lo grabado desde este momento es el
        // "antes" de este intento (ver beginAttempt en use-shift-recording.ts).
        recording.beginAttempt()
      } catch {
        if (!cancelled) setStage("not-found")
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, authLoading, surveyId])

  // "Inicia encuesta": arranca el segmento de grabación dedicado y muestra el renderer.
  //
  // CORRECCIÓN CRÍTICA: SurveyPreviewPage (el motor de encuestas compartido)
  // NUNCA hace fetch por su cuenta — en su montaje SIEMPRE lee
  // localStorage.getItem("surveyPreviewData") y, si no encuentra nada, hace
  // router.push("/") de inmediato. La única razón por la que el link
  // público /encuesta/[id] funciona es que esa página puebla ese localStorage
  // ANTES de montar el motor (ver lib/survey-preview-data.ts). Antes de este
  // fix, esta página montaba el motor directo, sin ese paso — por eso al
  // pulsar "Inicia encuesta" el encuestador terminaba expulsado a la página
  // principal en vez de ver la encuesta.
  const handleStartSurvey = useCallback(async () => {
    if (startingSurvey) return
    setStartingSurvey(true)
    const result = await loadSurveyIntoPreviewStorage(surveyId)
    setStartingSurvey(false)
    if (!result.ok) {
      toast({
        title: "No se pudo abrir la encuesta",
        description: result.message || "Intenta de nuevo.",
        variant: "destructive",
      })
      return
    }
    recording.startSurveySegment(undefined, assignment?.allowAudio !== false)
    // Pedido 05/12/2026: el seguimiento GPS nunca se pausa durante una
    // encuesta (antes "Recolectar ubicación" apagado lo pausaba): siempre
    // hay que saber dónde se hizo y alimenta el respaldo de ubicación de la
    // respuesta (lib/portal-encuestador/last-known-location.ts).
    recording.setLocationEnabled(true)
    setStage("survey")
  }, [recording, surveyId, startingSurvey, toast, assignment])

  // Motivo de incidencia seleccionado: registra la respuesta (outcome='incidencia'),
  // corta el audio en este punto y lo liga a esa respuesta, y vuelve al
  // dashboard. Antes no se tocaba la grabación: el audio seguía corriendo en
  // el mismo segmento de fondo y se mezclaba con la siguiente incidencia
  // (ítem 26/11/2026). El corte va DESPUÉS de crear la respuesta para que el
  // segmento nuevo empiece a una hora posterior a ella.
  const handleReportIncidence = useCallback(async (reason: string) => {
    if (!assignment) return
    try {
      const location = await getBestEffortLocation()
      const res = await fetch("/api/portal-encuestador/responses/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignmentId: assignment.assignmentId, outcome: "incidencia", incidenceType: reason, location }),
      })
      if (!res.ok) throw new Error("No se pudo registrar la incidencia")
      const json = await res.json().catch(() => ({}))
      // Sin await: el corte y la subida del audio siguen en segundo plano
      // (el motor vive en el layout y su cola garantiza que termine antes de
      // que arranque el siguiente intento) — el encuestador no espera.
      recording.markIncidence(json?.response_id)
      toast({ title: "Incidencia registrada", description: reason })
      router.push("/portal-encuestador")
    } catch (err) {
      console.error(err)
      toast({ title: "Error", description: "No se pudo registrar la incidencia", variant: "destructive" })
    }
  }, [assignment, recording, router, toast])

  // Bug reportado 08/09/2026: "cuando entro a realizar otra encuesta me salen
  // las opciones seleccionadas que fueron abandonadas". Causa raíz: el motor
  // de encuestas (SurveyPreviewPage) guarda el borrador de respuestas en
  // curso en localStorage bajo `surveyPreviewAnswers_${surveyId}` (ver
  // clearStoredPreviewAnswers en app/preview/survey/page.tsx) y solo lo borra
  // cuando la encuesta se ENVÍA — nunca cuando se abandona. Al abandonar y
  // volver a entrar a la MISMA encuesta (mismo surveyId, misma clave), el
  // motor la encuentra en localStorage y la precarga como si fuera un
  // borrador propio a retomar. Se borra acá, en el momento del abandono, para
  // que la siguiente vez arranque en blanco. inferredSurveyId dentro del
  // motor se calcula del segmento de la URL después de "encuesta" — para esta
  // ruta (/portal-encuestador/encuesta/[surveyId]) es este mismo `surveyId`.
  const clearAbandonedDraft = useCallback(() => {
    try {
      localStorage.removeItem(`surveyPreviewAnswers_${surveyId}`)
    } catch {
      // best-effort — no bloquea el flujo de abandono si localStorage falla
    }
  }, [surveyId])

  // Botón "Abandonar encuesta": cierra el segmento de audio de la encuesta
  // (ligándolo al response_id de abandono), registra outcome='abandonada' y
  // vuelve al dashboard, retomando la grabación de fondo del turno.
  const handleAbandon = useCallback(async () => {
    if (!assignment) return
    try {
      const location = await getBestEffortLocation()
      // Ítem 09/09/2026: "la encuesta abandonada debe conservar lo
      // alcanzado a responder, no aparecer vacía" — se lee el borrador que
      // el motor de encuestas ya venía guardando en vivo en localStorage
      // (surveyPreviewAnswers_${surveyId}, ver clearAbandonedDraft arriba)
      // y se normaliza al mismo formato que usa el envío final.
      let answers: { question_id: string; value: any }[] = []
      try {
        const draft = localStorage.getItem(`surveyPreviewAnswers_${surveyId}`)
        if (draft) answers = normalizeSurveyAnswers(JSON.parse(draft))
      } catch {
        // best-effort — un borrador ilegible no debe bloquear el abandono
      }
      const res = await fetch("/api/portal-encuestador/responses/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignmentId: assignment.assignmentId, outcome: "abandonada", location, answers }),
      })
      const json = await res.json().catch(() => ({}))
      await recording.endSurveySegment(json?.response_id)
      recording.setLocationEnabled(true) // se sale de la encuesta — retoma el tracking de fondo aunque esta encuesta lo tuviera desactivado
      clearAbandonedDraft()
      toast({ title: "Encuesta abandonada", description: "Se registró el abandono." })
      router.push("/portal-encuestador")
    } catch (err) {
      console.error(err)
      await recording.endSurveySegment()
      recording.setLocationEnabled(true)
      clearAbandonedDraft()
      router.push("/portal-encuestador")
    }
  }, [assignment, recording, router, toast, clearAbandonedDraft])

  // Al enviar la encuesta completa (outcome='efectiva', ya seteado por
  // defecto en /api/responses): cierra el segmento de audio ligándolo al
  // response_id real y vuelve al dashboard tras un momento.
  const handleSubmitted = useCallback((responseId: string) => {
    recording.endSurveySegment(responseId)
    recording.setLocationEnabled(true) // se sale de la encuesta — retoma el tracking de fondo aunque esta encuesta lo tuviera desactivado
    setJustSubmitted(true)
    setTimeout(() => router.push("/portal-encuestador"), 1500)
  }, [recording, router])

  if (stage === "loading" || authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-muted/30">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    )
  }

  if (stage === "not-found") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-muted/30 p-4">
        <div className="text-center">
          <p className="font-medium">Esta encuesta no está disponible para ti.</p>
          <p className="text-sm text-muted-foreground mt-1">Puede que ya no esté asignada a tu zona.</p>
        </div>
      </div>
    )
  }

  if (stage === "incidence" && assignment) {
    return (
      <>
        {!iosWarningDismissed && <IosLockWarning onDismiss={() => setIosWarningDismissed(true)} className="pt-4" />}
        <IncidenceScreen
          surveyTitle={assignment.title}
          zoneName={assignment.zoneName}
          onStartSurvey={handleStartSurvey}
          onReportIncidence={handleReportIncidence}
          startingSurvey={startingSurvey}
        />
      </>
    )
  }

  if (stage === "survey" && assignment) {
    return (
      <>
        {/* pt-16: queda debajo del botón fijo "Abandonar encuesta" (arriba a la derecha). */}
        {!iosWarningDismissed && !justSubmitted && <IosLockWarning onDismiss={() => setIosWarningDismissed(true)} className="pt-16" />}
        <SurveyPreviewPage assignmentId={assignment.assignmentId} onSubmitted={handleSubmitted} />
        {!justSubmitted && <AbandonSurveyButton onAbandon={handleAbandon} />}
      </>
    )
  }

  return null
}
