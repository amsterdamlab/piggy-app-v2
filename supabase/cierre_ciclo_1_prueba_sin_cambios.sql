-- PASO 1: PRUEBA. Simula todos los cierres con datos reales y termina SIEMPRE en un error
-- intencional que cancela todo. No guarda cambios. El resultado sale en el mensaje del error.
BEGIN;

-- A. Fija el % base y el total a liquidar de cada piggy al completar su ciclo.
--    Cuenta los activos POR FECHA DE CIERRE (hora Colombia), no por el orden en que
--    la base de datos procesa las filas: los que cierran el mismo dia reciben el mismo %.
CREATE OR REPLACE FUNCTION public.trg_fn_lock_piggy_roi_on_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  v_cierre DATE;
  v_active_count INTEGER;
  v_base_roi NUMERIC;
BEGIN
  IF OLD.status = 'engorde' AND NEW.status IN ('completado', 'liquidado') THEN
    v_cierre := (COALESCE(NEW.end_date, NOW()) AT TIME ZONE 'America/Bogota')::date;

    -- Este piggy + los otros del usuario comprados antes de la hora de cierre que cierran ese dia o despues.
    SELECT 1 + COUNT(*) INTO v_active_count
    FROM public.piggies o
    WHERE o.user_id = NEW.user_id
      AND o.id <> NEW.id
      AND (o.status = 'engorde' OR o.end_date <= NOW())
      AND (o.end_date AT TIME ZONE 'America/Bogota')::date >= v_cierre
      AND COALESCE(o.purchase_date, o.created_at) < COALESCE(NEW.end_date, NOW());

    IF COALESCE(NEW.plan_version, 'v1_legacy') = 'v1_legacy' THEN
      v_base_roi := CASE WHEN v_active_count >= 3 THEN 0.10 WHEN v_active_count = 2 THEN 0.09 ELSE 0.08 END;
    ELSE
      v_base_roi := CASE WHEN v_active_count >= 3 THEN 0.14 WHEN v_active_count = 2 THEN 0.13 ELSE 0.12 END;
    END IF;

    NEW.locked_base_roi := COALESCE(NEW.locked_base_roi, v_base_roi);
    NEW.final_return_amount := COALESCE(
      NEW.final_return_amount,
      ROUND(COALESCE(NEW.investment_amount, 1000000) * (1.0 + NEW.locked_base_roi + COALESCE(NEW.extra_roi_bonus, 0)))
    );
  END IF;

  RETURN NEW;
END;
$function$;

-- B. Acredita en Saldo en Efectivo exactamente el total que fijo la funcion A.
--    Identifica el pago por el codigo de contrato, no solo por el nombre del piggy.
CREATE OR REPLACE FUNCTION public.auto_credit_completed_piggy()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  v_piggy_name TEXT;
  v_desc_anterior TEXT;
  v_desc TEXT;
BEGIN
  IF OLD.status = 'engorde' AND NEW.status = 'completado' THEN
    IF NEW.final_return_amount IS NULL THEN
      RAISE EXCEPTION 'Piggy % sin total a liquidar: no se acredita', NEW.id;
    END IF;

    v_piggy_name := COALESCE(NEW.name, 'Piggy #' || SUBSTRING(NEW.id::text, 1, 6));
    v_desc_anterior := 'Liquidación por ciclo completado: ' || v_piggy_name;
    v_desc := v_desc_anterior || ' (' || COALESCE(NULLIF(NEW.contract_code, ''), NEW.id::text) || ')';

    -- Evita pagar dos veces el mismo piggy (formato nuevo, o el anterior si es posterior a la compra).
    IF NOT EXISTS (
      SELECT 1 FROM public.wallet_transactions wt
      WHERE wt.user_id = NEW.user_id
        AND wt.type::text = 'credit'
        AND (wt.description = v_desc
             OR (wt.description = v_desc_anterior
                 AND wt.created_at >= COALESCE(NEW.purchase_date, NEW.created_at)))
    ) THEN
      PERFORM set_config('app.wallet_update_authorized', 'true', true);

      INSERT INTO public.wallet_transactions (user_id, amount, type, description, wallet_type)
      VALUES (NEW.user_id, NEW.final_return_amount, 'credit', v_desc, 'dinero');

      PERFORM set_config('app.wallet_update_authorized', '', true);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DO $prueba$
DECLARE
  v_ids TEXT[] := ARRAY['ALE898','AND917','DIA401','EDU569','ELB911','FER675','GIL597','JAV372','JEI461','JES769','JUA571','KMI587','LUI959','MIG679','MIL678','NAT190','NAT290','NIC975','OSC696','PAO428','ROS269','SEB512','SIL428','SOF186','VIC999','YEI351'];
  v_users UUID[];
  v_fecha DATE; v_shift INTEGER; v_acum INTEGER := 0;
  v_hoy DATE := (NOW() AT TIME ZONE 'America/Bogota')::date;
  v_antes NUMERIC; v_despues NUMERIC; v_total NUMERIC; v_n INTEGER; v_mezcla INTEGER; v_pre INTEGER;
  v_vueltas INTEGER := 0;
  v_piggies UUID[]; u UUID; v_out TEXT := E'\n';
BEGIN
  SELECT array_agg(id) INTO v_users FROM public.profiles WHERE referral_code = ANY(v_ids);
  SELECT COUNT(*) INTO v_pre FROM public.piggies
   WHERE user_id = ANY(v_users) AND status = 'engorde' AND (locked_base_roi IS NOT NULL OR final_return_amount IS NOT NULL);
  v_out := v_out || 'Clientes encontrados: ' || COALESCE(array_length(v_users, 1), 0) || ' de 26 | piggies en engorde con % ya fijado: ' || v_pre || E'\n';

  LOOP
    SELECT MIN((end_date AT TIME ZONE 'America/Bogota')::date) INTO v_fecha
    FROM public.piggies WHERE user_id = ANY(v_users) AND status = 'engorde';
    EXIT WHEN v_fecha IS NULL;
    v_vueltas := v_vueltas + 1;
    IF v_vueltas > 40 THEN RAISE EXCEPTION 'PRUEBA DETENIDA, NO SE GUARDO NADA: %', v_out; END IF;

    -- Corre el calendario de estos clientes para que la fecha caiga ayer (solo dentro de la prueba).
    v_shift := v_fecha - (v_hoy - 1);
    UPDATE public.piggies
       SET end_date = end_date - make_interval(days => v_shift),
           purchase_date = purchase_date - make_interval(days => v_shift)
     WHERE user_id = ANY(v_users);
    v_acum := v_acum + v_shift;

    SELECT array_agg(id) INTO v_piggies FROM public.piggies
     WHERE user_id = ANY(v_users) AND status = 'engorde' AND end_date <= NOW()
       AND (end_date AT TIME ZONE 'America/Bogota')::date = v_hoy - 1;
    SELECT SUM(wallet_balance) INTO v_antes FROM public.profiles WHERE id = ANY(v_users);
    FOREACH u IN ARRAY v_users LOOP PERFORM public.mark_expired_piggies(u); END LOOP;
    SELECT SUM(wallet_balance) INTO v_despues FROM public.profiles WHERE id = ANY(v_users);

    SELECT COUNT(*), SUM(final_return_amount) INTO v_n, v_total FROM public.piggies WHERE id = ANY(v_piggies);
    SELECT COUNT(*) INTO v_mezcla FROM (
      SELECT user_id FROM public.piggies WHERE id = ANY(v_piggies)
      GROUP BY user_id, COALESCE(plan_version, 'v1_legacy') HAVING COUNT(DISTINCT locked_base_roi) > 1) m;
    v_out := v_out || to_char(v_hoy - 1 + v_acum, 'DD/MM/YYYY') || ' | piggies ' || v_n
      || ' | total a liquidar ' || v_total || ' | acreditado ' || (v_despues - v_antes)
      || ' | clientes con % mezclado ' || v_mezcla || E'\n';
  END LOOP;

  -- El error es intencional: cancela TODO lo anterior y muestra el resultado.
  RAISE EXCEPTION 'PRUEBA TERMINADA, NO SE GUARDO NADA: %', v_out;
END;
$prueba$;

ROLLBACK;
