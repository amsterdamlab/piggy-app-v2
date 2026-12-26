/* ==========================================================================
   PIGGY APP — Vercel Serverless Endpoint: /api/wompi-webhook
   Recibe eventos de Wompi, valida firma criptografica en tiempo constante,
   verifica la transaccion directamente contra la API oficial de Wompi y
   acredita el saldo en Supabase de forma idempotente usando service_role.
   ========================================================================== */

import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const WOMPI_PROD_API = 'https://production.wompi.co/v1/transactions';
const REQUIRED_SIGNED_PROPERTIES = [
  'transaction.id',
  'transaction.status',
  'transaction.amount_in_cents'
];
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function timingSafeHexEqual(computedHex, receivedHex) {
  if (typeof computedHex !== 'string' || typeof receivedHex !== 'string') {
    return false;
  }
  const a = Buffer.from(computedHex.toLowerCase(), 'utf8');
  const b = Buffer.from(receivedHex.toLowerCase(), 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function getNestedValue(root, path) {
  const parts = String(path).split('.');
  let current = root;
  for (const part of parts) {
    if (current === undefined || current === null) return '';
    current = current[part];
  }
  return current !== undefined && current !== null ? String(current) : '';
}

function extractUserIdFromReference(reference) {
  if (typeof reference !== 'string') return null;
  const parts = reference.split('_');
  if (parts.length < 3 || parts[0] !== 'REC') return null;
  const candidate = parts[1];
  return UUID_REGEX.test(candidate) ? candidate : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usa POST.' });
  }

  try {
    const payload = req.body;
    if (!payload || !payload.event || !payload.data || !payload.data.transaction) {
      return res.status(400).json({ error: 'Payload de evento Wompi inválido o incompleto.' });
    }

    const { event, data, environment, signature, timestamp } = payload;
    const tx = data.transaction;

    // 1. Rechazar cualquier evento que no sea de produccion
    if (environment !== 'prod') {
      console.warn(`[Wompi Webhook] Evento rechazado por entorno no productivo: ${String(environment)}`);
      return res.status(403).json({ error: 'Eventos de prueba no permitidos en producción.' });
    }

    // 2. Exigir secreto de eventos configurado exclusivamente por variable de entorno
    const eventsSecret = process.env.WOMPI_EVENTS_SECRET_PROD;
    if (!eventsSecret) {
      console.error('[Wompi Webhook] Falta WOMPI_EVENTS_SECRET_PROD en variables de entorno.');
      return res.status(500).json({ error: 'Configuración de servidor incompleta.' });
    }

    // 3. Exigir objeto signature completo y timestamp
    if (
      !signature ||
      !Array.isArray(signature.properties) ||
      signature.properties.length === 0 ||
      typeof signature.checksum !== 'string' ||
      signature.checksum.length === 0 ||
      timestamp === undefined ||
      timestamp === null
    ) {
      console.warn('[Wompi Webhook] Evento rechazado: falta firma o timestamp.');
      return res.status(401).json({ error: 'Firma de evento requerida.' });
    }

    // 4. Exigir que la firma cubra ID, estado y valor de la transaccion
    const normalizedProps = signature.properties.map((p) => String(p).trim());
    const hasRequiredProps = REQUIRED_SIGNED_PROPERTIES.every((reqProp) =>
      normalizedProps.includes(reqProp)
    );
    if (!hasRequiredProps) {
      console.warn('[Wompi Webhook] Evento rechazado: signature.properties incompletas.');
      return res.status(401).json({ error: 'La firma no cubre los campos obligatorios.' });
    }

    // 5. Verificacion criptografica SHA-256 en tiempo constante (segun especificacion Wompi: data + timestamp + secret)
    let concatenatedValues = '';
    for (const prop of normalizedProps) {
      concatenatedValues += getNestedValue(data, prop);
    }
    concatenatedValues += `${timestamp}${eventsSecret}`;

    const computedChecksum = crypto
      .createHash('sha256')
      .update(concatenatedValues, 'utf8')
      .digest('hex');

    if (!timingSafeHexEqual(computedChecksum, signature.checksum)) {
      console.warn(`[Wompi Webhook] Alerta de seguridad: checksum inválido para tx ${tx.id}.`);
      return res.status(401).json({ error: 'Firma de evento inválida.' });
    }

    // Ignorar eventos distintos a pago aprobado (ya autenticados por firma)
    if (event !== 'transaction.updated' || tx.status !== 'APPROVED') {
      return res.status(200).json({ success: true, received: true, ignored: true });
    }

    // 6. Consultar la transaccion directamente en la API oficial de Wompi (fuente de verdad)
    const wompiRes = await fetch(`${WOMPI_PROD_API}/${encodeURIComponent(tx.id)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });

    if (!wompiRes.ok) {
      console.error(`[Wompi Webhook] Error consultando API Wompi para tx ${tx.id}: HTTP ${wompiRes.status}`);
      return res.status(502).json({ error: 'No se pudo verificar la transacción en Wompi.' });
    }

    const wompiBody = await wompiRes.json();
    const verifiedTx = wompiBody?.data;

    if (
      !verifiedTx ||
      verifiedTx.id !== tx.id ||
      verifiedTx.status !== 'APPROVED' ||
      verifiedTx.currency !== 'COP' ||
      !Number.isInteger(verifiedTx.amount_in_cents) ||
      verifiedTx.amount_in_cents <= 0 ||
      verifiedTx.amount_in_cents !== tx.amount_in_cents
    ) {
      console.warn(`[Wompi Webhook] Discrepancia al verificar tx ${tx.id} contra API de Wompi.`);
      return res.status(400).json({ error: 'Los datos de la transacción no coinciden con Wompi.' });
    }

    const userId = extractUserIdFromReference(verifiedTx.reference);
    if (!userId) {
      console.error(`[Wompi Webhook] Referencia inválida en tx ${verifiedTx.id}: ${verifiedTx.reference}`);
      return res.status(400).json({ error: 'Formato de referencia incompatible con Piggy App.' });
    }

    // 7. Exigir credenciales de servidor de Supabase (sin fallback a clave publica)
    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('[Wompi Webhook] Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en variables de entorno.');
      return res.status(500).json({ error: 'Configuración de base de datos incompleta.' });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const amountToCredit = verifiedTx.amount_in_cents / 100;
    const description = `Recarga Wompi [Ref: ${verifiedTx.reference}]`;

    // 8. Insercion atomica respaldada por indice unico uq_wallet_transactions_wompi_ref
    const { error: insertError } = await supabase
      .from('wallet_transactions')
      .insert({
        user_id: userId,
        amount: amountToCredit,
        type: 'simulation_recharge',
        description,
        wallet_type: 'dinero',
        payment_method: verifiedTx.payment_method_type || 'WOMPI',
        simulation_status: 'APPROVED'
      });

    if (insertError) {
      const isDuplicate =
        insertError.code === '23505' ||
        (typeof insertError.message === 'string' && insertError.message.toLowerCase().includes('duplicate'));

      if (isDuplicate) {
        console.log(`[Wompi Webhook] Transacción ${verifiedTx.reference} ya acreditada (idempotente).`);
        return res.status(200).json({ success: true, message: 'Ya procesado.' });
      }

      console.error('[Wompi Webhook] Error al acreditar en wallet_transactions:', insertError.message);
      return res.status(500).json({ error: 'Error actualizando base de datos.' });
    }

    console.log(`[Wompi Webhook] Saldo acreditado para ${userId}: $${amountToCredit.toLocaleString('es-CO')} (tx ${verifiedTx.id}).`);
    return res.status(200).json({ success: true, credited: true });
  } catch (error) {
    console.error('[Wompi Webhook] Error crítico en el endpoint:', error);
    return res.status(500).json({ error: 'Error interno del servidor procesando el webhook.' });
  }
}
