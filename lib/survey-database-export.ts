// Base de datos de una encuesta en el formato de la plantilla del cliente
// (estilo SurveyMonkey, pedido 04/12/2026): dos filas de encabezado — fila 1
// el texto de la pregunta (solo en su primera columna), fila 2 el desglose —
// y una fila por encuestado.
//
//  - Opción única / desplegable: una columna "Response"; si la pregunta
//    admite "Otro", una segunda columna con el texto libre.
//  - Selección múltiple: una columna por opción (la celda lleva el texto de
//    la opción si se marcó) y "Other (please specify)" con el texto libre.
//  - Matriz: una columna por fila con la opción elegida.
//  - Contacto y ubicación: una columna por campo.
//
// Funciones puras (sin acceso a la base): las usa el navegador para armar el
// Excel y se pueden probar con datos reales.

export interface ExportQuestion {
  id: string
  type: string
  text: string | null
  options: any
  matrix_rows?: any
  matrix_cols?: any
  settings?: any
}

export interface ExportSurvey {
  id: string
  title: string
  code: string | null
}

export interface ExportRow {
  id: string
  startedAt: string | null
  endedAt: string | null
  outcome: string | null
  incidenceType: string | null
  surveyorName: string | null
  // ID corto numérico del encuestador (surveyors.short_id). null si no se
  // pudo resolver el encuestador o la base aún no tiene la columna.
  surveyorShortId?: number | null
  responseMode: string | null
  // Dónde se hizo la encuesta (responses.location), con ciudad/barrio
  // geocodificados cuando ya se pudieron resolver.
  location?: { lat: number; lng: number; ciudad?: string | null; barrio?: string | null } | null
  answers: Record<string, any>
}

// ID del encuestador a 2 dígitos mínimo: 1 → "01", 123 → "123".
export function formatSurveyorShortId(n: number | null | undefined): string | null {
  if (n === null || n === undefined || !Number.isFinite(n)) return null
  return String(n).padStart(2, "0")
}

// ID de la respuesta pedido 05/12/2026: ID encuestador + año + mes + día +
// hora (HHmmss) en hora de Colombia, ej. "0120261203224415" = encuestador
// 01, 03/12/2026 22:44:15. La hora es la de inicio (la misma de "Start
// Date"); si no hay inicio (incidencias) se usa la de cierre. Sin ID de
// encuestador devuelve null y el Excel deja el UUID de la respuesta.
export function responseShortCode(row: Pick<ExportRow, "startedAt" | "endedAt" | "surveyorShortId">): string | null {
  const prefix = formatSurveyorShortId(row.surveyorShortId)
  const wall = bogotaWallClock(row.startedAt ?? row.endedAt)
  if (!prefix || !wall) return null
  const p = (n: number) => String(n).padStart(2, "0")
  return (
    prefix +
    wall.getUTCFullYear() +
    p(wall.getUTCMonth() + 1) +
    p(wall.getUTCDate()) +
    p(wall.getUTCHours()) +
    p(wall.getUTCMinutes()) +
    p(wall.getUTCSeconds())
  )
}

// Códigos de todas las filas; si dos coinciden (mismo encuestador en el
// mismo segundo) la repetida lleva sufijo "-2", "-3"… para no duplicar.
export function respondentIds(rows: ExportRow[]): Map<string, string> {
  const out = new Map<string, string>()
  const seen = new Map<string, number>()
  for (const r of rows) {
    const code = responseShortCode(r)
    if (!code) {
      out.set(r.id, r.id)
      continue
    }
    const n = (seen.get(code) ?? 0) + 1
    seen.set(code, n)
    out.set(r.id, n === 1 ? code : `${code}-${n}`)
  }
  return out
}

export type CellValue = string | number | Date | null

export interface ExportColumn {
  header1: string
  header2: string
  width: number
  isDate?: boolean
  value: (row: ExportRow) => CellValue
}

export const OUTCOME_FILTERS = [
  { value: "all", label: "Todas" },
  { value: "efectiva", label: "Efectivas" },
  { value: "incidencia", label: "Incidencias" },
  { value: "abandonada", label: "Abandonadas" },
  { value: "descalificado", label: "Descalificadas" },
] as const

const OUTCOME_LABEL: Record<string, string> = {
  efectiva: "Efectiva",
  incidencia: "Incidencia",
  abandonada: "Abandonada",
  descalificado: "Descalificada",
}

const OTHER_HEADER = "Other (please specify)"
const OTHER_MARKER = "__other__"

const ENTITIES: Record<string, string> = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" }

export function plainText(html: string | null | undefined): string {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, " ")
    .trim()
}

function optionLabel(opt: any): string {
  if (opt == null) return ""
  if (typeof opt === "object") return String(opt.label ?? opt.text ?? opt.value ?? "")
  return String(opt)
}

const isOtherLabel = (label: string) => /^otr[oa]\b/i.test(label.trim())

// Opciones normales y la opción "Otro" (si existe). La opción "Otro" de una
// pregunta con texto libre no es una columna propia: es el espacio "Other
// (please specify)". Se reconoce por su valor interno __other__, o por su
// texto "Otro…" cuando la pregunta permite escribir (allowOther). Un "Otro"
// en una pregunta sin texto libre (p. ej. Género) es una opción normal.
function splitOptions(q: ExportQuestion): { labels: string[]; otherLabel: string | null } {
  const labels: string[] = []
  let otherLabel: string | null = null
  for (const opt of Array.isArray(q.options) ? q.options : []) {
    const label = optionLabel(opt)
    const isMarker = (opt && typeof opt === "object" && opt.value === OTHER_MARKER) || label === OTHER_MARKER
    if (isMarker || (q.settings?.allowOther === true && isOtherLabel(label))) {
      otherLabel = otherLabel ?? (label && label !== OTHER_MARKER ? label : null)
      continue
    }
    if (label) labels.push(label)
  }
  return { labels, otherLabel }
}

// Separa la selección del texto libre: el portal guarda {value} en opción
// única, una lista en selección múltiple, y {value, otherText} cuando se
// eligió una opción "Otro…" y se escribió texto (lib/survey-preview-data.ts).
function unwrap(raw: any): { main: any; otherText: string | null } {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "value" in raw) {
    return { main: raw.value, otherText: typeof raw.otherText === "string" && raw.otherText.trim() ? raw.otherText.trim() : null }
  }
  return { main: raw, otherText: null }
}

const toText = (v: any): string => {
  if (v == null) return ""
  if (Array.isArray(v)) return v.map(toText).filter(Boolean).join("; ")
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

// Convierte un instante UTC en un Date cuyos campos UTC son la hora de
// Bogotá: Excel no maneja zonas horarias y debe mostrar la hora local.
function bogotaWallClock(iso: string | null): Date | null {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (isNaN(t)) return null
  return new Date(t - 5 * 3600 * 1000)
}

function isDisplayOnly(q: ExportQuestion): boolean {
  return q.type === "video" || q.settings?.displayOnly === true
}

function singleChoiceColumns(q: ExportQuestion, rows: ExportRow[], header1: string): ExportColumn[] {
  const { labels, otherLabel } = splitOptions(q)
  const labelSet = new Set(labels)
  const parse = (row: ExportRow) => {
    const { main, otherText } = unwrap(row.answers[q.id])
    const text = toText(main)
    if (!text) return { response: "", other: otherText ?? "" }
    // Texto que no es ninguna opción = lo que se escribió en "Otro" (o la
    // propia opción "Otro" elegida sin escribir nada).
    if (text === OTHER_MARKER) return { response: "", other: otherLabel ?? "Otro" }
    if (labels.length > 0 && !labelSet.has(text)) return { response: "", other: text }
    return { response: text, other: otherText ?? "" }
  }
  const hasOther = q.settings?.allowOther === true || otherLabel !== null || rows.some((r) => parse(r).other !== "")
  const cols: ExportColumn[] = [{ header1, header2: "Response", width: 24, value: (r) => parse(r).response || null }]
  if (hasOther) {
    cols.push({ header1: "", header2: q.settings?.otherText || otherLabel || OTHER_HEADER, width: 22, value: (r) => parse(r).other || null })
  }
  return cols
}

function checkboxColumns(q: ExportQuestion, rows: ExportRow[], header1: string): ExportColumn[] {
  const { labels, otherLabel } = splitOptions(q)
  const labelSet = new Set(labels)
  const parse = (row: ExportRow) => {
    const { main, otherText } = unwrap(row.answers[q.id])
    const list = (Array.isArray(main) ? main : main == null || main === "" ? [] : [main]).map(toText).filter(Boolean)
    const selected = new Set(list.filter((v) => labelSet.has(v)))
    // Lo que no es una opción normal es el "Otro": el texto escrito, o la
    // etiqueta de la opción "Otro" si se marcó sin escribir.
    const others = list
      .filter((v) => !labelSet.has(v))
      .map((v) => (v === OTHER_MARKER ? otherLabel ?? "Otro" : v))
    if (otherText) others.push(otherText)
    return { selected, other: [...new Set(others)].join("; ") }
  }
  const cols: ExportColumn[] = labels.map((label, i) => ({
    header1: i === 0 ? header1 : "",
    header2: label,
    width: 20,
    value: (r: ExportRow) => (parse(r).selected.has(label) ? label : null),
  }))
  const hasOther = q.settings?.allowOther === true || rows.some((r) => parse(r).other !== "")
  if (hasOther || cols.length === 0) {
    cols.push({ header1: cols.length === 0 ? header1 : "", header2: OTHER_HEADER, width: 22, value: (r) => parse(r).other || null })
  }
  return cols
}

function matrixColumns(q: ExportQuestion, rows: ExportRow[], header1: string): ExportColumn[] {
  const declared = (Array.isArray(q.matrix_rows) && q.matrix_rows.length ? q.matrix_rows : q.settings?.matrixRows) || []
  const matrixRows: string[] = declared.map(optionLabel).filter(Boolean)
  // Filas respondidas que no están en la definición actual (encuesta editada
  // después de recoger datos): se agregan al final para no perder respuestas.
  for (const r of rows) {
    const v = r.answers[q.id]
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const k of Object.keys(v)) if (!matrixRows.includes(k) && k !== "other") matrixRows.push(k)
    }
  }
  if (matrixRows.length === 0) return [{ header1, header2: "Response", width: 24, value: (r) => toText(r.answers[q.id]) || null }]
  return matrixRows.map((rowLabel, i) => ({
    header1: i === 0 ? header1 : "",
    header2: rowLabel,
    width: 18,
    value: (r: ExportRow) => {
      const v = r.answers[q.id]
      return v && typeof v === "object" && !Array.isArray(v) ? toText(v[rowLabel]) || null : null
    },
  }))
}

// Campos de "Información de contacto" en el orden por defecto del editor.
// Cada campo se activa/desactiva en la pregunta (settings.include*, por
// defecto activo, igual que en components/contact-info-question.tsx) y el
// editor permite reordenarlos (settings.contactFieldOrder). El Excel solo
// lleva los campos que la encuesta pide, en ese orden (pedido 05/12/2026:
// "no es correcto tener campos que no están solicitando"). Si un campo
// desactivado igual trae datos (se desactivó después), se conserva.
const CONTACT_FIELD_GROUPS: Record<string, { flag: string; fields: { key: string; label: string }[] }> = {
  firstName: { flag: "includeFirstName", fields: [{ key: "firstName", label: "Nombre" }] },
  lastName: { flag: "includeLastName", fields: [{ key: "lastName", label: "Apellido" }] },
  phone: { flag: "includePhone", fields: [{ key: "phone", label: "Celular" }] },
  email: { flag: "includeEmail", fields: [{ key: "email", label: "Correo" }] },
  company: { flag: "includeCompany", fields: [{ key: "company", label: "Empresa" }] },
  address: { flag: "includeAddress", fields: [{ key: "address", label: "Dirección" }] },
  document: {
    flag: "includeDocument",
    fields: [
      { key: "documentType", label: "Tipo de documento" },
      { key: "documentNumber", label: "Número de documento" },
    ],
  },
}
const DEFAULT_CONTACT_ORDER = ["firstName", "lastName", "phone", "email", "company", "address", "document"]

function contactFields(q: ExportQuestion, rows: ExportRow[]) {
  const settings = q.settings || {}
  const configured: string[] = Array.isArray(settings.contactFieldOrder) ? settings.contactFieldOrder : []
  const order = [...configured.filter((k) => CONTACT_FIELD_GROUPS[k]), ...DEFAULT_CONTACT_ORDER.filter((k) => !configured.includes(k))]
  const hasData = (key: string) =>
    rows.some((r) => {
      const v = r.answers[q.id]
      return v && typeof v === "object" && v[key] != null && v[key] !== ""
    })
  const out: { key: string; label: string; always: boolean }[] = []
  for (const groupKey of order) {
    const group = CONTACT_FIELD_GROUPS[groupKey]
    const requested = settings[group.flag] !== false
    if (requested || group.fields.some((f) => hasData(f.key))) {
      out.push(...group.fields.map((f) => ({ ...f, always: true })))
    }
  }
  return out
}

const LOCATION_FIELDS: { key: string; label: string; alt?: string }[] = [
  { key: "lat", label: "Latitud", alt: "latitude" },
  { key: "lng", label: "Longitud", alt: "longitude" },
  { key: "departamento", label: "Departamento" },
  { key: "ciudad", label: "Ciudad" },
  { key: "localidad", label: "Localidad" },
  { key: "barrio", label: "Barrio" },
]

function objectFieldColumns(
  q: ExportQuestion,
  rows: ExportRow[],
  header1: string,
  fields: { key: string; label: string; alt?: string; flag?: string; always?: boolean }[]
): ExportColumn[] {
  const get = (row: ExportRow, f: { key: string; alt?: string }) => {
    const v = row.answers[q.id]
    if (!v || typeof v !== "object") return null
    const x = v[f.key] ?? (f.alt ? v[f.alt] : undefined)
    return x == null || x === "" ? null : typeof x === "number" ? x : toText(x)
  }
  const used = fields.filter((f) => f.always || (f.flag && q.settings?.[f.flag] === true) || rows.some((r) => get(r, f) != null))
  return used.map((f, i) => ({
    header1: i === 0 ? header1 : "",
    header2: f.label,
    width: f.key === "address" ? 28 : 16,
    value: (r: ExportRow) => get(r, f),
  }))
}

export function buildColumns(survey: ExportSurvey, questions: ExportQuestion[], rows: ExportRow[]): ExportColumn[] {
  const ids = respondentIds(rows)
  const cols: ExportColumn[] = [
    { header1: "Respondent ID", header2: "", width: 20, value: (r) => ids.get(r.id) ?? r.id },
    { header1: "Collector ID", header2: "", width: 18, value: () => survey.code || survey.id },
    { header1: "Start Date", header2: "", width: 20, isDate: true, value: (r) => bogotaWallClock(r.startedAt ?? r.endedAt) },
    { header1: "End Date", header2: "", width: 20, isDate: true, value: (r) => bogotaWallClock(r.endedAt) },
    // Ubicación GPS de la respuesta (APK y web, todo resultado). Nombres con
    // "GPS" para no confundirlas con las columnas de una pregunta de
    // Ubicación (Latitud, Longitud, Ciudad, Barrio), que siguen aparte.
    { header1: "Ubicación de la encuesta (GPS)", header2: "Latitud GPS", width: 13, value: (r) => r.location?.lat ?? null },
    { header1: "", header2: "Longitud GPS", width: 13, value: (r) => r.location?.lng ?? null },
    { header1: "", header2: "Ciudad GPS", width: 16, value: (r) => r.location?.ciudad || null },
    { header1: "", header2: "Barrio GPS", width: 22, value: (r) => r.location?.barrio || null },
    // Pedido 05/12/2026: solo campos con datos de la base o que la encuesta
    // pide. Fuera "IP Address" y "Custom Data 1" (siempre vacíos) y "Email
    // Address", "First Name", "Last Name" (repetían el bloque "Información
    // de contacto", que ya los trae cuando la encuesta los pide).
    // La incidencia se registra en la pantalla de inicio del portal, no como
    // pregunta: se reproduce aquí como la primera pregunta de la plantilla.
    {
      header1: "Registre INCIDENCIA",
      header2: "Response",
      width: 28,
      value: (r) => (r.outcome === "incidencia" ? r.incidenceType || "Incidencia" : "INICIA ENCUESTA"),
    },
  ]

  for (const q of questions) {
    if (isDisplayOnly(q)) continue
    const header1 = plainText(q.text) || "Pregunta sin texto"
    switch (q.type) {
      case "multiple_choice":
      case "dropdown":
      case "radio":
      case "select":
        cols.push(...singleChoiceColumns(q, rows, header1))
        break
      case "checkbox":
        cols.push(...checkboxColumns(q, rows, header1))
        break
      case "matrix":
        cols.push(...matrixColumns(q, rows, header1))
        break
      case "contact_info":
        cols.push(...objectFieldColumns(q, rows, header1, contactFields(q, rows)))
        break
      case "location":
        cols.push(...objectFieldColumns(q, rows, header1, LOCATION_FIELDS))
        break
      default:
        cols.push({ header1, header2: "Response", width: 24, value: (r) => toText(unwrap(r.answers[q.id]).main) || null })
    }
  }

  cols.push(
    { header1: "Encuestadora", header2: "Response", width: 22, value: (r) => r.surveyorName || null },
    { header1: "Estado de la encuesta", header2: "Response", width: 16, value: (r) => (r.outcome ? OUTCOME_LABEL[r.outcome] || r.outcome : null) },
    { header1: "Modo", header2: "Response", width: 10, value: (r) => (r.responseMode === "prueba" ? "Prueba" : "Activa") }
  )
  return cols
}

// Arma el libro de Excel. Recibe ExcelJS ya cargado (en el navegador se
// importa dinámicamente para no pesar en la carga de la página).
export function buildWorkbook(ExcelJS: any, survey: ExportSurvey, questions: ExportQuestion[], rows: ExportRow[]) {
  const columns = buildColumns(survey, questions, rows)
  const wb = new ExcelJS.Workbook()
  wb.creator = "Datanálisis"
  const ws = wb.addWorksheet("Sheet", { views: [{ state: "frozen", xSplit: 1, ySplit: 2 }] })
  const headerStyle = {
    font: { name: "Arial", size: 11, color: { argb: "FF333333" } },
    fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAEAE8" } },
    alignment: { vertical: "top", wrapText: false },
  }
  ws.addRow(columns.map((c) => c.header1))
  ws.addRow(columns.map((c) => c.header2))
  for (const r of [1, 2]) {
    ws.getRow(r).eachCell({ includeEmpty: true }, (cell: any) => Object.assign(cell, headerStyle))
  }
  for (const row of rows) {
    ws.addRow(columns.map((c) => c.value(row)))
  }
  columns.forEach((c, i) => {
    const col = ws.getColumn(i + 1)
    col.width = c.width
    if (c.isDate) col.numFmt = "yyyy-mm-dd hh:mm:ss"
  })
  for (let r = 3; r <= ws.rowCount; r++) ws.getRow(r).font = { name: "Arial", size: 11 }
  return { workbook: wb, columnCount: columns.length }
}

export function exportFileName(survey: ExportSurvey, outcome: string, dateFrom?: string | null, dateTo?: string | null): string {
  const base = (survey.code || survey.title || "encuesta").replace(/[\\/:*?"<>|]+/g, "_").trim()
  const tipo = OUTCOME_FILTERS.find((o) => o.value === outcome)?.label ?? "Todas"
  const rango = dateFrom || dateTo ? `_${dateFrom || "inicio"}_a_${dateTo || "hoy"}` : ""
  return `BD_${base}_${tipo}${rango}.xlsx`
}
