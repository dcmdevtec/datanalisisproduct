"use client"

import { useEffect, useRef, useState } from "react"
import { Database, Download, Loader2, CheckCircle2, AlertCircle } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  OUTCOME_FILTERS,
  buildWorkbook,
  exportFileName,
  type ExportQuestion,
  type ExportRow,
  type ExportSurvey,
} from "@/lib/survey-database-export"

// Descarga de la base de datos de una encuesta (opción "Base de datos" del
// menú de Acciones). Trae las respuestas por lotes para mostrar avance real
// y arma el Excel en el navegador (ver lib/survey-database-export.ts).

type Phase = "idle" | "working" | "done" | "error"

interface Props {
  survey: { id: string; title: string; code?: string | null } | null
  onOpenChange: (open: boolean) => void
}

export function SurveyDatabaseExportDialog({ survey, onOpenChange }: Props) {
  const [tipo, setTipo] = useState<string>("all")
  const [dateFrom, setDateFrom] = useState("")
  const [dateTo, setDateTo] = useState("")
  const [phase, setPhase] = useState<Phase>("idle")
  const [progress, setProgress] = useState(0)
  const [message, setMessage] = useState("")
  const cancelledRef = useRef(false)

  // Cada vez que se abre para otra encuesta, arranca limpio.
  useEffect(() => {
    if (!survey) return
    cancelledRef.current = false
    setTipo("all")
    setDateFrom("")
    setDateTo("")
    setPhase("idle")
    setProgress(0)
    setMessage("")
  }, [survey?.id])

  const close = (open: boolean) => {
    if (!open) cancelledRef.current = true
    onOpenChange(open)
  }

  const fail = (text: string) => {
    setPhase("error")
    setMessage(text)
  }

  const handleDownload = async () => {
    if (!survey) return
    if (dateFrom && dateTo && dateFrom > dateTo) {
      fail("La fecha 'Desde' no puede ser posterior a 'Hasta'.")
      return
    }
    cancelledRef.current = false
    setPhase("working")
    setProgress(3)
    setMessage("Buscando las respuestas que cumplen el filtro…")
    try {
      const qs = new URLSearchParams({ tipo })
      if (dateFrom) qs.set("dateFrom", dateFrom)
      if (dateTo) qs.set("dateTo", dateTo)
      const metaRes = await fetch(`/api/surveys/${survey.id}/database-export?${qs.toString()}`)
      const meta = await metaRes.json().catch(() => null)
      if (!metaRes.ok || !meta) return fail(meta?.error || "No se pudo preparar la base de datos.")
      if (cancelledRef.current) return

      const ids: string[] = meta.responseIds || []
      if (ids.length === 0) return fail("No hay respuestas con esos filtros.")

      const batchSize: number = meta.batchSize || 100
      const rows: ExportRow[] = []
      for (let i = 0; i < ids.length; i += batchSize) {
        if (cancelledRef.current) return
        setMessage(`Procesando respuestas ${Math.min(i + batchSize, ids.length)} de ${ids.length}…`)
        const res = await fetch(`/api/surveys/${survey.id}/database-export`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ responseIds: ids.slice(i, i + batchSize) }),
        })
        const body = await res.json().catch(() => null)
        if (!res.ok || !body) return fail(body?.error || "Se interrumpió la descarga. Intenta de nuevo.")
        rows.push(...(body.rows || []))
        setProgress(5 + Math.round((85 * Math.min(i + batchSize, ids.length)) / ids.length))
      }
      if (cancelledRef.current) return

      setProgress(93)
      setMessage("Armando el archivo de Excel…")
      const mod: any = await import("exceljs")
      const ExcelJS = mod.default ?? mod
      const exportSurvey: ExportSurvey = { id: meta.survey.id, title: meta.survey.title, code: meta.survey.code ?? null }
      const { workbook } = buildWorkbook(ExcelJS, exportSurvey, meta.questions as ExportQuestion[], rows)
      const buffer = await workbook.xlsx.writeBuffer()
      if (cancelledRef.current) return

      const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = exportFileName(exportSurvey, tipo, dateFrom || null, dateTo || null)
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)

      setProgress(100)
      setPhase("done")
      setMessage(`Listo: se descargaron ${rows.length} respuesta${rows.length === 1 ? "" : "s"}.`)
    } catch (err: any) {
      console.error("Error descargando la base de datos:", err)
      fail(err?.message ? `Error: ${err.message}` : "Error de conexión. Intenta de nuevo.")
    }
  }

  const working = phase === "working"

  return (
    <Dialog open={!!survey} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-5 w-5 text-[#18b0a4]" /> Base de datos
          </DialogTitle>
          <DialogDescription className="break-words">
            {survey?.title}
            {survey?.code ? ` (${survey.code})` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-2">
            <Label>Respuestas a descargar</Label>
            <RadioGroup value={tipo} onValueChange={setTipo} className="grid grid-cols-2 gap-2" disabled={working}>
              {OUTCOME_FILTERS.map((o) => (
                <Label
                  key={o.value}
                  htmlFor={`bd-tipo-${o.value}`}
                  className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm font-normal hover:bg-muted/50"
                >
                  <RadioGroupItem value={o.value} id={`bd-tipo-${o.value}`} />
                  {o.label}
                </Label>
              ))}
            </RadioGroup>
          </div>

          <div className="space-y-2">
            <Label>Fecha (opcional)</Label>
            <div className="grid grid-cols-2 gap-3">
              <div className="min-w-0 space-y-1">
                <span className="text-xs text-muted-foreground">Desde</span>
                <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} disabled={working} />
              </div>
              <div className="min-w-0 space-y-1">
                <span className="text-xs text-muted-foreground">Hasta</span>
                <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} disabled={working} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">Sin fechas se descargan todas. Las fechas son en hora de Colombia.</p>
          </div>

          {phase !== "idle" && (
            <div className="space-y-2">
              {(working || phase === "done") && <Progress value={progress} />}
              <p
                className={`flex items-center gap-2 text-sm ${
                  phase === "error" ? "text-destructive" : phase === "done" ? "text-emerald-700" : "text-muted-foreground"
                }`}
              >
                {working && <Loader2 className="h-4 w-4 animate-spin" />}
                {phase === "done" && <CheckCircle2 className="h-4 w-4" />}
                {phase === "error" && <AlertCircle className="h-4 w-4" />}
                {message}
              </p>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => close(false)}>
            {phase === "done" ? "Cerrar" : "Cancelar"}
          </Button>
          <Button onClick={handleDownload} disabled={working} className="gap-2">
            {working ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {working ? "Procesando…" : phase === "done" ? "Descargar de nuevo" : "Descargar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
