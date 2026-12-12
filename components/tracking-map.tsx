"use client"

import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { MapContainer, TileLayer, Marker, Popup, Polygon, Polyline, useMap } from "react-leaflet"
import L from "leaflet"
import "leaflet/dist/leaflet.css"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { MapPin, Battery, BatteryLow, BatteryCharging, Clock, Phone, Mail, Maximize2, Minimize2 } from "lucide-react"

// Tipos
interface SurveyorLocation {
  id: string
  name: string
  email: string
  phone_number: string
  status: "active" | "inactive" | "offline"
  today_total_registros?: number
  today_efectivas?: number
  today_first_response_at?: string | null
  today_last_response_at?: string | null
  current_location: {
    latitude: number
    longitude: number
    accuracy: number | null
    battery_level: number | null
    is_charging: boolean
    is_in_zone: boolean
    // Tiene zona asignada (survey_surveyor_zones): solo así puede estar "fuera".
    has_zone_assignment?: boolean
    zone: { id: string; name: string } | null
    active_survey: { id: string; title: string } | null
    recorded_at: string
    minutes_ago: number
  } | null
}

interface Zone {
  id: string
  name: string
  geometry: any
  status: string
  zone_color: string
}

interface TrackingMapProps {
  surveyors: SurveyorLocation[]
  zones: Zone[]
  centerOnZone?: string
  selectedSurveyorId?: string | null
  onSurveyorSelect?: (id: string | null) => void
}

// Fix para los iconos de Leaflet en Next.js
const createIcon = (color: string = "blue", isSelected: boolean = false) => {
  const colors: Record<string, string> = {
    green: "#22c55e",
    yellow: "#eab308",
    red: "#ef4444",
    gray: "#6b7280",
    blue: "#3b82f6",
  }

  const iconColor = colors[color] || colors.blue
  const scale = isSelected ? 1.5 : 1
  const size = 24
  const finalSize = size * scale

  return L.divIcon({
    className: "custom-marker",
    html: `
      <div style="
        transform: scale(${scale});
        transition: transform 0.2s ease-in-out;
      ">
        <div style="
          background-color: ${iconColor};
          width: ${size}px;
          height: ${size}px;
          border-radius: 50%;
          border: 2px solid white;
          box-shadow: 0 2px 5px rgba(0,0,0,0.4);
          display: flex;
          align-items: center;
          justify-content: center;
        ">
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
        </div>
      </div>
    `,
    iconSize: [finalSize, finalSize],
    iconAnchor: [finalSize / 2, finalSize / 2],
    popupAnchor: [0, -finalSize / 2],
  })
}

// Componente para centrar el mapa en una zona específica
// 12/12/2026: al cargar o al cambiar los filtros, el mapa se encuadra en los
// encuestadores visibles (antes quedaba fijo en Barranquilla y filtrar a un
// encuestador de otra ciudad no lo mostraba). Solo cuando cambia el
// conjunto de encuestadores, no en cada auto-actualización de posiciones.
function FitToSurveyors({ surveyors, disabled }: { surveyors: SurveyorLocation[]; disabled: boolean }) {
  const map = useMap()
  const key = surveyors.map((s) => s.id).sort().join(",")
  useEffect(() => {
    if (disabled) return
    const pts = surveyors
      .filter((s) => s.current_location)
      .map((s) => [s.current_location!.latitude, s.current_location!.longitude] as [number, number])
    if (pts.length === 0) return
    try {
      if (pts.length === 1) map.setView(pts[0], 15)
      else map.fitBounds(pts, { padding: [40, 40], maxZoom: 15 })
    } catch { }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, disabled, map])
  return null
}

function MapController({ centerOnZone, zones }: { centerOnZone?: string; zones: Zone[] }) {
  const map = useMap()

  useEffect(() => {
    if (centerOnZone && centerOnZone !== "all") {
      const zone = zones.find((z) => z.id === centerOnZone)
      if (zone?.geometry) {
        try {
          const coords = zone.geometry.coordinates[0]
          if (coords && coords.length > 0) {
            // Calcular centro del polígono
            let sumLat = 0
            let sumLng = 0
            coords.forEach((coord: number[]) => {
              sumLng += coord[0]
              sumLat += coord[1]
            })
            const centerLat = sumLat / coords.length
            const centerLng = sumLng / coords.length
            map.flyTo([centerLat, centerLng], 14)
          }
        } catch (e) {
          console.error("Error centering map on zone:", e)
        }
      }
    }
  }, [centerOnZone, zones, map])

  return null
}

// Helper para formatear tiempo
const formatMinutesAgo = (minutes: number | null): string => {
  if (minutes === null || minutes < 0) {
    return "nunca"
  }
  if (minutes < 1) {
    return "hace menos de un minuto"
  }
  const roundedMinutes = Math.round(minutes)
  if (roundedMinutes < 60) {
    return `hace ${roundedMinutes} ${roundedMinutes === 1 ? "minuto" : "minutos"}`
  }
  const hours = Math.floor(roundedMinutes / 60)
  if (hours < 24) {
    return `hace ${hours} ${hours === 1 ? "hora" : "horas"}`
  }
  const days = Math.floor(hours / 24)
  return `hace ${days} ${days === 1 ? "día" : "días"}`
}

// Leaflet no detecta que el contenedor cambió de tamaño al entrar/salir de
// pantalla completa (mismo problema que components/reports-geo-map.tsx) —
// hay que forzar el recálculo manualmente.
function InvalidateSizeOnFullscreenChange({ isFullscreen }: { isFullscreen: boolean }) {
  const map = useMap()
  useEffect(() => {
    const t = setTimeout(() => {
      try { map.invalidateSize() } catch { }
    }, 50)
    return () => clearTimeout(t)
  }, [isFullscreen, map])
  return null
}

// Componente para centrar el mapa en el encuestador seleccionado
function SelectedSurveyorController({ surveyor }: { surveyor: SurveyorLocation | null }) {
  const map = useMap()

  useEffect(() => {
    if (surveyor?.current_location) {
      const { latitude, longitude } = surveyor.current_location
      map.flyTo([latitude, longitude], 16)
    }
  }, [surveyor, map])

  return null
}

// Componente para convertir GeoJSON a coordenadas de Leaflet
function GeoJSONPolygon({ geometry, color = "#3388ff", name }: { geometry: any; color?: string; name?: string }) {
  if (!geometry || !geometry.coordinates || !Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) {
    return null
  }

  try {
    // Para Polygon, las coordenadas son [lng, lat] en GeoJSON
    // Leaflet espera [lat, lng]
    const firstRing = geometry.coordinates[0]
    if (!Array.isArray(firstRing) || firstRing.length === 0) {
      return null
    }
    
    const coordinates = firstRing
      .filter((coord: number[]) => Array.isArray(coord) && coord.length >= 2)
      .map((coord: number[]) => [coord[1], coord[0]])

    if (coordinates.length === 0) {
      return null
    }

    return (
      <Polygon
        positions={coordinates as any}
        pathOptions={{
          color: color,
          fillColor: color,
          fillOpacity: 0.2,
          weight: 2,
        }}
      >
        {name && (
          <Popup>
            <div className="font-medium">{name}</div>
          </Popup>
        )}
      </Polygon>
    )
  } catch (e) {
    console.error("Error rendering polygon:", e)
    return null
  }
}

// Dibuja el recorrido del DÍA SELECCIONADO del encuestador (reunión
// 2026-08-27: "¿Qué ruta hizo el encuestador? ¿Cómo podemos verla?"; acta
// 07/09/2026, #42: "poder ver el recorrido de un día anterior"). El backend
// (/api/tracking/history) ya aceptaba `date` desde que se construyó — solo
// faltaba que esta pantalla lo expusiera; antes SIEMPRE mostraba hoy. Se
// re-consulta cada vez que cambia el encuestador O la fecha seleccionada; se
// limpia el trazo al deseleccionar.
function SurveyorRouteTrail({ surveyorId, date }: { surveyorId: string | null; date: string }) {
  const [segments, setSegments] = useState<[number, number][][]>([])

  useEffect(() => {
    if (!surveyorId) {
      setSegments([])
      return
    }
    let cancelled = false
    fetch(`/api/tracking/history?surveyor_id=${surveyorId}&date=${date}`)
      .then((r) => r.json())
      .then((json) => {
        if (cancelled) return
        setSegments(cleanTrail(json.points || []))
      })
      .catch(() => { if (!cancelled) setSegments([]) })
    return () => { cancelled = true }
  }, [surveyorId, date])

  return (
    <>
      {segments.filter((seg) => seg.length >= 2).map((seg, i) => (
        <Polyline
          key={i}
          positions={seg}
          pathOptions={{ color: "#3b82f6", weight: 3, opacity: 0.7, dashArray: "6 6" }}
        />
      ))}
    </>
  )
}

// 12/12/2026 ("la ubicación del encuestador no está funcionando bien"): en
// los datos reales ~30 % de los pings llegan duplicados (mismo instante),
// algunos con precisión baja (>100 m, posición por red celular) y otros con
// saltos imposibles (cientos de metros en segundos), que dibujaban picos en
// el recorrido. Se limpian antes de dibujar y el trazo se parte cuando pasan
// más de 30 min sin pings (otro turno o sin señal), en vez de unir con una
// recta dos puntos lejanos.
function cleanTrail(points: { latitude: number; longitude: number; accuracy: number | null; recorded_at: string }[]): [number, number][][] {
  const MAX_ACCURACY_M = 100
  const MAX_SPEED_MS = 42 // ~150 km/h
  const GAP_MS = 30 * 60 * 1000
  const meters = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) => {
    const R = 6371000, toRad = (x: number) => (x * Math.PI) / 180
    const dLat = toRad(b.latitude - a.latitude), dLng = toRad(b.longitude - a.longitude)
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2
    return 2 * R * Math.asin(Math.sqrt(h))
  }
  const segments: [number, number][][] = []
  let prev: { latitude: number; longitude: number; t: number } | null = null
  for (const p of points) {
    if (p.latitude == null || p.longitude == null) continue
    if (p.accuracy != null && p.accuracy > MAX_ACCURACY_M) continue
    const t = new Date(p.recorded_at).getTime()
    if (prev) {
      const dt = (t - prev.t) / 1000
      const d = meters(prev, p)
      if (dt < 2 && d < 5) continue // duplicado
      if (dt > 0 && dt * 1000 <= GAP_MS && d / dt > MAX_SPEED_MS) continue // salto imposible
      if (dt * 1000 > GAP_MS) segments.push([])
    }
    if (segments.length === 0) segments.push([])
    segments[segments.length - 1].push([p.latitude, p.longitude])
    prev = { latitude: p.latitude, longitude: p.longitude, t }
  }
  return segments
}

export default function TrackingMap({
  surveyors,
  zones,
  centerOnZone,
  selectedSurveyorId,
  onSurveyorSelect,
}: TrackingMapProps) {
  // Coordenadas por defecto (Barranquilla, Colombia)
  const defaultCenter: [number, number] = [10.9639, -74.7964]
  const defaultZoom = 13

  const [isFullscreen, setIsFullscreen] = useState(false)
  // Día del recorrido mostrado (ítem #42, acta 07/09/2026) — YYYY-MM-DD, hoy por defecto.
  // 12/12/2026: "hoy" en hora de Colombia — antes era el día UTC, así que
  // desde las 7 p. m. el recorrido pedía el día siguiente y salía vacío.
  const bogotaDay = (d: Date | string) => new Date(new Date(d).getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10)
  const [routeDate, setRouteDate] = useState<string>(() => bogotaDay(new Date()))
  const todayStr = bogotaDay(new Date())

  // Permite cerrar pantalla completa con la tecla Escape (mismo criterio que
  // components/reports-geo-map.tsx).
  useEffect(() => {
    if (!isFullscreen) return
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") setIsFullscreen(false) }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isFullscreen])

  // Obtener color según estado
  const getMarkerColor = (surveyor: SurveyorLocation) => {
    if (surveyor.status === "offline") return "gray"
    if (surveyor.status === "inactive") return "yellow"
    // 12/12/2026: "fuera de zona" solo si tiene una zona asignada; antes
    // todo encuestador sin zona salía en rojo como si estuviera fuera.
    if (surveyor.current_location?.has_zone_assignment && !surveyor.current_location?.is_in_zone) return "red"
    return "green"
  }

  // Filtrar encuestadores con ubicación
  const surveyorsWithLocation = surveyors.filter((s) => s.current_location)
  const selectedSurveyor = surveyorsWithLocation.find((s) => s.id === selectedSurveyorId)

  // Al elegir un encuestador, el recorrido arranca en el día de su última
  // ubicación (si no reporta hoy, "hoy" salía vacío y parecía un error).
  useEffect(() => {
    const last = selectedSurveyor?.current_location?.recorded_at
    if (last) setRouteDate(bogotaDay(last))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSurveyorId])

  const mapContent = (
    <div
      className={
        isFullscreen
          ? "fixed inset-0 z-[2000] rounded-none overflow-hidden bg-white"
          : "relative h-full w-full rounded-lg overflow-hidden z-0"
      }
    >
      <MapContainer
        center={defaultCenter}
        zoom={defaultZoom}
        style={{ height: "100%", width: "100%" }}
        scrollWheelZoom={true}
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        {/* Controladores del mapa */}
        <MapController centerOnZone={centerOnZone} zones={zones} />
        <FitToSurveyors surveyors={surveyorsWithLocation} disabled={!!selectedSurveyor || (!!centerOnZone && centerOnZone !== "all")} />
        <SelectedSurveyorController surveyor={selectedSurveyor || null} />
        <InvalidateSizeOnFullscreenChange isFullscreen={isFullscreen} />
        <SurveyorRouteTrail surveyorId={selectedSurveyorId ?? null} date={routeDate} />

        {/* Renderizar zonas */}
        {zones.map((zone) => (
          <GeoJSONPolygon
            key={zone.id}
            geometry={zone.geometry}
            color={zone.zone_color || "#3388ff"}
            name={zone.name}
          />
        ))}

        {/* Renderizar marcadores de encuestadores */}
        {surveyorsWithLocation.map((surveyor) => {
          if (!surveyor.current_location) return null

          const { latitude, longitude } = surveyor.current_location
          const markerColor = getMarkerColor(surveyor)
          const isSelected = surveyor.id === selectedSurveyorId

          return (
            <Marker
              key={surveyor.id}
              position={[latitude, longitude]}
              icon={createIcon(markerColor, isSelected)}
              eventHandlers={{
                click: () => {
                  if (onSurveyorSelect) {
                    onSurveyorSelect(isSelected ? null : surveyor.id)
                  }
                },
              }}
              zIndexOffset={isSelected ? 1000 : 0}
            >
              <Popup>
                <div className="min-w-[200px] p-1">
                  <div className="font-semibold text-lg mb-2">{surveyor.name}</div>
                  <div className="space-y-1 text-sm">
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <Mail className="h-3 w-3" />
                      <span className="truncate">{surveyor.email}</span>
                    </div>
                    {surveyor.phone_number && (
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <Phone className="h-3 w-3" />
                        <span>{surveyor.phone_number}</span>
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <MapPin className="h-3 w-3" />
                      <span>
                        {surveyor.current_location.zone?.name || "Sin zona"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Clock className="h-3 w-3" />
                      <span>
                        {formatMinutesAgo(surveyor.current_location.minutes_ago)}
                      </span>
                    </div>
                    {/* Reunión 2026-08-27: total de registros y efectivas del
                        día + hora de inicio de la primera encuesta */}
                    <div className="flex items-center gap-2 pt-1 mt-1 border-t">
                      <span className="text-muted-foreground">Hoy:</span>
                      <span className="font-medium">{surveyor.today_total_registros ?? 0} registros</span>
                      <span className="text-green-600 font-medium">· {surveyor.today_efectivas ?? 0} efectivas</span>
                    </div>
                    {surveyor.today_first_response_at && (
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <span>Inicio 1ra encuesta: {new Date(surveyor.today_first_response_at).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" })}</span>
                      </div>
                    )}
                    {/* Ítem 09/09/2026: "inicio de la primera encuesta y fin de la
                        última deben corresponder al día seleccionado" */}
                    {surveyor.today_last_response_at && (
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <span>Última encuesta: {new Date(surveyor.today_last_response_at).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" })}</span>
                      </div>
                    )}
                    {surveyor.current_location.battery_level !== null && (
                      <div className="flex items-center gap-2">
                        {surveyor.current_location.is_charging ? (
                          <BatteryCharging className="h-3 w-3 text-green-500" />
                        ) : surveyor.current_location.battery_level < 20 ? (
                          <BatteryLow className="h-3 w-3 text-red-500" />
                        ) : (
                          <Battery className="h-3 w-3" />
                        )}
                        <span>{surveyor.current_location.battery_level}%</span>
                      </div>
                    )}
                  </div>
                  <div className="mt-2 flex gap-1">
                    {surveyor.status === "active" ? (
                      <Badge className="bg-green-500 text-xs">Activo</Badge>
                    ) : surveyor.status === "inactive" ? (
                      <Badge className="bg-yellow-500 text-xs">Inactivo</Badge>
                    ) : (
                      <Badge variant="secondary" className="text-xs">Offline</Badge>
                    )}
                    {surveyor.current_location.is_in_zone ? (
                      <Badge className="bg-green-600 text-xs">En zona</Badge>
                    ) : surveyor.current_location.has_zone_assignment ? (
                      <Badge variant="destructive" className="text-xs">Fuera de su zona</Badge>
                    ) : (
                      <Badge variant="outline" className="text-xs">Sin zona asignada</Badge>
                    )}
                  </div>
                </div>
              </Popup>
            </Marker>
          )
        })}
      </MapContainer>

      {/* Leyenda */}
      <div className="absolute bottom-4 left-4 bg-white/95 backdrop-blur-sm rounded-lg shadow-lg p-3 z-[1000]">
        <div className="text-xs font-semibold mb-2">Leyenda</div>
        <div className="space-y-1 text-xs">
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-green-500" />
            <span>Activo</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-yellow-500" />
            <span>Inactivo</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-red-500" />
            <span>Fuera de su zona</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-gray-400" />
            <span>Offline</span>
          </div>
          {selectedSurveyorId && (
            <div className="pt-1 mt-1 border-t space-y-1">
              <div className="flex items-center gap-2">
                <div className="w-4 h-0.5 border-t-2 border-dashed" style={{ borderColor: "#3b82f6" }} />
                <span>{routeDate === todayStr ? "Recorrido de hoy" : `Recorrido del ${routeDate}`}</span>
              </div>
              {/* Ítem #42 (acta 07/09/2026): "poder ver el recorrido de un día
                  anterior" — antes esta pantalla solo pedía el día de hoy al
                  backend (que ya soportaba `date` desde 2026-08-27). */}
              <input
                type="date"
                value={routeDate}
                max={todayStr}
                onChange={(e) => setRouteDate(e.target.value || todayStr)}
                className="w-full text-[11px] border rounded px-1.5 py-0.5"
                aria-label="Fecha del recorrido"
              />
            </div>
          )}
        </div>
      </div>

      {/* Pantalla completa */}
      <button
        onClick={() => setIsFullscreen((v) => !v)}
        className="absolute top-4 right-4 z-[1000] flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium shadow-lg border bg-white/95 backdrop-blur-sm border-gray-200 text-gray-700 hover:bg-white transition-all"
      >
        {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
        {isFullscreen ? "Salir de pantalla completa" : "Pantalla completa"}
      </button>

      {/* Contador */}
      <div className="absolute top-16 right-4 bg-white/95 backdrop-blur-sm rounded-lg shadow-lg p-3 z-[1000]">
        <div className="text-xs text-muted-foreground">Encuestadores visibles</div>
        <div className="text-2xl font-bold">{surveyorsWithLocation.length}</div>
      </div>
    </div>
  )

  // Ítem 09/09/2026: "en pantalla completa muestra unos filtros encima" — el
  // wrapper "fixed inset-0" quedaba anidado dentro del layout de la página
  // (Card/Tabs/etc.), así que otros elementos del propio layout (filtros,
  // headers) terminaban pintándose por encima según el orden/contexto de
  // apilamiento local. Sacarlo por portal directo a document.body garantiza
  // que en pantalla completa el mapa quede realmente por encima de TODO el
  // resto de la página, sin depender de la jerarquía donde esté montado.
  if (isFullscreen && typeof document !== "undefined") {
    return createPortal(mapContent, document.body)
  }

  return mapContent
}
