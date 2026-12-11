-- Pedido 10/12/2026: "cuando un usuario está online y quiero cerrarle la
-- sesión de la aplicación, no funciona". El botón de cierre remoto deja
-- surveyors.force_logout_requested_at, pero el APK nunca lo leía (solo el
-- portal web, y únicamente con el turno activo). Esta función le da al APK
-- (y a cualquier cliente con sesión) una forma segura de revisar y aplicar
-- el pedido sin permisos de escritura sobre la tabla surveyors:
--
--   select public.consume_force_logout();   -- o supabase.rpc('consume_force_logout')
--
-- Devuelve true si hay que cerrar la sesión AHORA. En ese caso limpia el
-- pedido y deja surveyors.last_logout_at. Un pedido anterior al último
-- inicio de sesión del usuario se descarta (devuelve false): era para una
-- sesión que ya terminó, y sin esto el encuestador quedaría expulsado
-- apenas vuelva a entrar.
--
-- Se corre una sola vez en el SQL Editor de Supabase. Es idempotente.

CREATE OR REPLACE FUNCTION public.consume_force_logout()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  sid uuid;
  requested timestamptz;
  signed_in timestamptz;
BEGIN
  IF uid IS NULL THEN
    RETURN false;
  END IF;

  SELECT s.id, s.force_logout_requested_at
    INTO sid, requested
  FROM public.surveyors s
  WHERE (s.user_id = uid OR s.id = uid)
    AND s.force_logout_requested_at IS NOT NULL
  ORDER BY (s.user_id = uid) DESC
  LIMIT 1
  FOR UPDATE;

  IF sid IS NULL THEN
    RETURN false;
  END IF;

  SELECT u.last_sign_in_at INTO signed_in FROM auth.users u WHERE u.id = uid;

  IF signed_in IS NOT NULL AND requested < signed_in THEN
    UPDATE public.surveyors SET force_logout_requested_at = NULL WHERE id = sid;
    RETURN false;
  END IF;

  UPDATE public.surveyors
     SET force_logout_requested_at = NULL,
         last_logout_at = now()
   WHERE id = sid;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_force_logout() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_force_logout() TO authenticated;

NOTIFY pgrst, 'reload schema';
