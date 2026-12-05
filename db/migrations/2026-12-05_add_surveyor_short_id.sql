-- Pedido 05/12/2026: ID corto numérico por encuestador para armar el ID de
-- cada encuesta en la "Base de datos" exportada en vez del UUID:
--   ID encuestador (2 dígitos) + año + mes + día + hora (HHmmss, Colombia)
--   ej. 0120261203224415 = encuestador 01, 03/12/2026 22:44:15
--
-- Reglas (todas en la base de datos, se cumplen venga de donde venga el
-- insert: panel, API, APK):
--   - Todo encuestador nuevo recibe el siguiente número automáticamente.
--   - Los existentes se numeran por fecha de creación (el más antiguo = 1).
--   - Es único y no se puede cambiar una vez asignado: si cambiara, los IDs
--     de encuestas ya exportadas dejarían de coincidir.
--
-- Se corre una sola vez en el editor SQL de Supabase. Es idempotente:
-- correrla de nuevo no renumera a nadie.

BEGIN;

-- 1) Secuencia y columna.
CREATE SEQUENCE IF NOT EXISTS public.surveyor_short_id_seq AS integer START 1;
ALTER TABLE public.surveyors ADD COLUMN IF NOT EXISTS short_id integer;

-- 2) Numerar a los existentes que aún no tienen número, por antigüedad,
--    a continuación del mayor número ya asignado.
WITH base AS (
  SELECT COALESCE(MAX(short_id), 0) AS start FROM public.surveyors
), pending AS (
  SELECT s.id, (SELECT start FROM base) + ROW_NUMBER() OVER (ORDER BY s.created_at, s.id) AS n
  FROM public.surveyors s
  WHERE s.short_id IS NULL
)
UPDATE public.surveyors s
SET short_id = pending.n
FROM pending
WHERE s.id = pending.id;

-- 3) La secuencia sigue después del mayor número asignado.
SELECT setval(
  'public.surveyor_short_id_seq',
  GREATEST((SELECT COALESCE(MAX(short_id), 0) FROM public.surveyors), 1),
  (SELECT COUNT(*) > 0 FROM public.surveyors WHERE short_id IS NOT NULL)
);

-- 4) Único y obligatorio.
CREATE UNIQUE INDEX IF NOT EXISTS surveyors_short_id_unique_idx ON public.surveyors (short_id);
ALTER TABLE public.surveyors ALTER COLUMN short_id SET NOT NULL;
ALTER SEQUENCE public.surveyor_short_id_seq OWNED BY public.surveyors.short_id;

-- 5) El número lo pone siempre este trigger (no un DEFAULT, para no gastar
--    dos números por insert): un insert que mande short_id explícito usa la
--    secuencia igual (evita choques), y un update nunca lo cambia.
CREATE OR REPLACE FUNCTION public.surveyor_short_id_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.short_id := nextval('public.surveyor_short_id_seq');
  ELSIF NEW.short_id IS DISTINCT FROM OLD.short_id THEN
    NEW.short_id := OLD.short_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_surveyor_short_id_guard ON public.surveyors;
CREATE TRIGGER trg_surveyor_short_id_guard
  BEFORE INSERT OR UPDATE ON public.surveyors
  FOR EACH ROW
  EXECUTE FUNCTION public.surveyor_short_id_guard();

COMMIT;

-- Que la API (PostgREST) vea la columna nueva de inmediato.
NOTIFY pgrst, 'reload schema';

-- Verificación: debe listar a todos los encuestadores con su número.
-- SELECT short_id, name, created_at FROM public.surveyors ORDER BY short_id;
