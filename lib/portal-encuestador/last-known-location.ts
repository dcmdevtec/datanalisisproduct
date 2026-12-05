// Pedido 05/12/2026: toda encuesta — efectiva, descalificada, incidencia o
// abandonada — debe quedar con la ubicación de dónde se hizo, tenga o no la
// encuesta pregunta de Ubicación. El navegador la pide al momento, pero si
// el GPS no responde a tiempo o se niega el permiso, la respuesta llegaba
// sin ubicación. Respaldo en el servidor: la última posición que el
// seguimiento del encuestador guardó en surveyor_locations, si es reciente.
// Se marca con source: "seguimiento" para distinguirla de la tomada en el
// momento exacto.

const MAX_AGE_MINUTES = 30

export function isValidPoint(loc: any): boolean {
  const lat = Number(loc?.lat ?? loc?.latitude)
  const lng = Number(loc?.lng ?? loc?.longitude)
  return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)
}

export async function withSurveyorLocationFallback(
  admin: any,
  location: any,
  surveyorId: string | null | undefined
): Promise<any> {
  if (isValidPoint(location)) return location
  if (!surveyorId) return location || null
  try {
    const since = new Date(Date.now() - MAX_AGE_MINUTES * 60_000).toISOString()
    const { data } = await admin
      .from("surveyor_locations")
      .select("latitude, longitude, recorded_at")
      .eq("surveyor_id", surveyorId)
      .gte("recorded_at", since)
      .order("recorded_at", { ascending: false })
      .limit(1)
      .maybeSingle()
    if (data && isValidPoint(data)) {
      return { lat: Number(data.latitude), lng: Number(data.longitude), source: "seguimiento", recorded_at: data.recorded_at }
    }
  } catch (err) {
    console.error("No se pudo leer la última ubicación del encuestador:", err)
  }
  return location || null
}
