-- ==============================================================================
-- PIGGY APP — Bloqueo de Correos Desechables + Limpieza de Cuentas @euploading.com
-- Ejecutar en el SQL Editor de Supabase
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Tabla de dominios de correo bloqueados (administrable sin redeploy)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.blocked_email_domains (
  domain TEXT PRIMARY KEY,
  reason TEXT DEFAULT 'Dominio de correo temporal o desechable',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.blocked_email_domains ENABLE ROW LEVEL SECURITY;

-- Semilla inicial de dominios temporales conocidos
INSERT INTO public.blocked_email_domains (domain, reason) VALUES
  ('euploading.com', 'Dominio temporal detectado en registros automatizados'),
  ('mailinator.com', 'Correo temporal'),
  ('mailinator.net', 'Correo temporal'),
  ('mailinator.org', 'Correo temporal'),
  ('yopmail.com', 'Correo temporal'),
  ('yopmail.fr', 'Correo temporal'),
  ('yopmail.net', 'Correo temporal'),
  ('tempmail.com', 'Correo temporal'),
  ('temp-mail.org', 'Correo temporal'),
  ('temp-mail.io', 'Correo temporal'),
  ('tmpmail.org', 'Correo temporal'),
  ('tmpmail.net', 'Correo temporal'),
  ('tempmailo.com', 'Correo temporal'),
  ('mail-temp.com', 'Correo temporal'),
  ('guerrillamail.com', 'Correo temporal'),
  ('guerrillamail.net', 'Correo temporal'),
  ('guerrillamail.org', 'Correo temporal'),
  ('guerrillamailblock.com', 'Correo temporal'),
  ('sharklasers.com', 'Correo temporal'),
  ('grr.la', 'Correo temporal'),
  ('10minutemail.com', 'Correo temporal'),
  ('10minutemail.net', 'Correo temporal'),
  ('throwawaymail.com', 'Correo temporal'),
  ('getnada.com', 'Correo temporal'),
  ('nada.email', 'Correo temporal'),
  ('trashmail.com', 'Correo temporal'),
  ('trashmail.net', 'Correo temporal'),
  ('trash-mail.com', 'Correo temporal'),
  ('dispostable.com', 'Correo temporal'),
  ('fakeinbox.com', 'Correo temporal'),
  ('maildrop.cc', 'Correo temporal'),
  ('mohmal.com', 'Correo temporal'),
  ('emailondeck.com', 'Correo temporal'),
  ('mintemail.com', 'Correo temporal'),
  ('burnermail.io', 'Correo temporal'),
  ('mailnesia.com', 'Correo temporal'),
  ('mytemp.email', 'Correo temporal'),
  ('tempr.email', 'Correo temporal'),
  ('discard.email', 'Correo temporal'),
  ('spamgourmet.com', 'Correo temporal'),
  ('inboxbear.com', 'Correo temporal'),
  ('jetable.org', 'Correo temporal'),
  ('tempinbox.com', 'Correo temporal'),
  ('mailcatch.com', 'Correo temporal'),
  ('spam4.me', 'Correo temporal'),
  ('harakirimail.com', 'Correo temporal'),
  ('incognitomail.org', 'Correo temporal'),
  ('crazymailing.com', 'Correo temporal'),
  ('dropmail.me', 'Correo temporal'),
  ('linshi-email.com', 'Correo temporal'),
  ('mailnull.com', 'Correo temporal'),
  ('sneakemail.com', 'Correo temporal'),
  ('spambox.us', 'Correo temporal'),
  ('tempail.com', 'Correo temporal'),
  ('wegwerfmail.de', 'Correo temporal')
ON CONFLICT (domain) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 2. Trigger en auth.users para bloquear registros con dominios desechables
--    (protege incluso contra llamadas directas a la API de Supabase Auth)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_disposable_email_signup()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT;
  v_domain TEXT;
BEGIN
  v_email := LOWER(TRIM(COALESCE(NEW.email, '')));
  IF v_email = '' OR POSITION('@' IN v_email) = 0 THEN
    RETURN NEW;
  END IF;

  v_domain := SPLIT_PART(v_email, '@', 2);

  IF EXISTS (
    SELECT 1
    FROM public.blocked_email_domains b
    WHERE v_domain = LOWER(b.domain)
       OR v_domain LIKE ('%.' || LOWER(b.domain))
  ) THEN
    RAISE EXCEPTION 'disposable_email_domain: No se permiten correos temporales o desechables (%).', v_domain
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_disposable_email_signup ON auth.users;
CREATE TRIGGER trg_prevent_disposable_email_signup
  BEFORE INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_disposable_email_signup();

-- ------------------------------------------------------------------------------
-- 3. Eliminación limpia y segura de las 2 cuentas @euploading.com
--    - rickytomlin1240@euploading.com (1556edb6-58f8-4124-9da2-8d1d246f3568)
--    - davidloiselle8096@euploading.com (43913e27-dcc4-4384-9143-381e59d544c8)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_target_ids UUID[];
  v_has_immutability_trigger BOOLEAN;
BEGIN
  SELECT ARRAY_AGG(id) INTO v_target_ids
  FROM (
    SELECT id FROM auth.users WHERE LOWER(email) LIKE '%@euploading.com'
    UNION
    SELECT id FROM public.profiles WHERE LOWER(email) LIKE '%@euploading.com'
  ) AS targets;

  IF v_target_ids IS NULL OR ARRAY_LENGTH(v_target_ids, 1) IS NULL THEN
    RAISE NOTICE 'No se encontraron cuentas con dominio @euploading.com.';
    RETURN;
  END IF;

  -- Autorizar cambios contables en sesión
  PERFORM set_config('app.wallet_update_authorized', 'true', true);

  -- Si existe el trigger de inmutabilidad en wallet_transactions, deshabilitarlo temporalmente
  SELECT EXISTS (
    SELECT 1
    FROM pg_trigger
    WHERE tgrelid = 'public.wallet_transactions'::regclass
      AND tgname = 'trg_prevent_transaction_modification'
  ) INTO v_has_immutability_trigger;

  IF v_has_immutability_trigger THEN
    ALTER TABLE public.wallet_transactions DISABLE TRIGGER trg_prevent_transaction_modification;
  END IF;

  DELETE FROM public.wallet_transactions WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.wallet_requests WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.piggies WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.missions WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.user_marketing_bonuses WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.user_flash_missions WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.cycle_completion_missions WHERE user_id = ANY(v_target_ids);
  DELETE FROM public.referrals WHERE referrer_id = ANY(v_target_ids) OR referred_id = ANY(v_target_ids);
  UPDATE public.profiles SET referred_by = NULL WHERE referred_by = ANY(v_target_ids);
  DELETE FROM public.profiles WHERE id = ANY(v_target_ids);
  DELETE FROM auth.users WHERE id = ANY(v_target_ids);

  IF v_has_immutability_trigger THEN
    ALTER TABLE public.wallet_transactions ENABLE TRIGGER trg_prevent_transaction_modification;
  END IF;

  PERFORM set_config('app.wallet_update_authorized', '', true);
  RAISE NOTICE 'Eliminadas % cuentas @euploading.com de forma limpia.', ARRAY_LENGTH(v_target_ids, 1);
END $$;

-- ------------------------------------------------------------------------------
-- 4. Verificación final
-- ------------------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM auth.users WHERE LOWER(email) LIKE '%@euploading.com') AS auth_users_restantes,
  (SELECT COUNT(*) FROM public.profiles WHERE LOWER(email) LIKE '%@euploading.com') AS profiles_restantes,
  (SELECT COUNT(*) FROM public.blocked_email_domains) AS dominios_bloqueados_activos;
