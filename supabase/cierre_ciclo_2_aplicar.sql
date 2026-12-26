-- PASO 2: APLICAR. Ejecutar solo si el paso 1 dio los valores esperados.
-- Reemplaza dos funciones. No modifica piggies, saldos ni transacciones existentes.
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

COMMIT;

SELECT 'Cierre de ciclo corregido' AS resultado;
