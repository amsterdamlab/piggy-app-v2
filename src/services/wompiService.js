/* ==========================================================================
   PIGGY APP — Wompi Service Wrapper (Frontend)
   Gestiona la carga del WidgetCheckout de Wompi, la firma desde servidor
   (/api/wompi-signature) y la espera de confirmacion del webhook en Supabase.
   ========================================================================== */

import { getClient, isUsingMockData } from './supabase.js';

const WOMPI_SCRIPT_URL = 'https://checkout.wompi.co/widget.js';

/**
 * Devuelve el entorno activo de Wompi.
 * @returns {'production'}
 */
export function getWompiEnvironment() {
  return 'production';
}

/**
 * Devuelve la llave publica de Wompi (publicable por diseno).
 * @returns {string}
 */
export function getWompiPublicKey() {
  return import.meta.env.VITE_WOMPI_PUB_KEY_PROD || 'pub_prod_OPvpEQEiVOBRszfS3isZNLi673cNrhFK';
}

/**
 * Carga dinamicamente el script de Wompi en el DOM si no esta cargado.
 * @returns {Promise<boolean>}
 */
export function loadWompiScript() {
  return new Promise((resolve, reject) => {
    if (window.WidgetCheckout) {
      return resolve(true);
    }

    const existingScript = document.querySelector(`script[src="${WOMPI_SCRIPT_URL}"]`);
    if (existingScript) {
      existingScript.addEventListener('load', () => resolve(true));
      existingScript.addEventListener('error', () => reject(new Error('Error al cargar el script de Wompi.')));
      return;
    }

    const script = document.createElement('script');
    script.src = WOMPI_SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => reject(new Error('No se pudo cargar la pasarela de pagos Wompi. Verifica tu conexión a internet.'));

    document.head.appendChild(script);
  });
}

/**
 * Solicita al servidor (/api/wompi-signature) la firma criptografica SHA256.
 * Nunca utiliza secretos embebidos en el navegador.
 */
export async function fetchWompiSignature(reference, amountInCents, currency = 'COP') {
  try {
    const response = await fetch('/api/wompi-signature', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference, amountInCents, currency })
    });

    if (!response.ok) {
      return null;
    }

    const data = await response.json();
    return data?.signature || null;
  } catch (error) {
    console.error('[Wompi Service] Error solicitando firma al servidor:', error);
    return null;
  }
}

/**
 * Espera a que el webhook oficial de Wompi registre la acreditacion en Supabase.
 * Solo lectura: nunca inserta saldo desde el navegador.
 *
 * @param {string} reference - Referencia REC_<userId>_<timestamp>
 * @param {string} userId - UUID del usuario autenticado
 * @param {Object} [options]
 * @returns {Promise<{ confirmed: boolean, amountCredited?: number, newBalance?: number }>}
 */
export async function waitForWompiWebhookCredit(reference, userId, { maxAttempts = 10, intervalMs = 2000 } = {}) {
  const client = getClient();
  if (!client || isUsingMockData() || !reference || !userId) {
    return { confirmed: false };
  }

  const expectedDescription = `Recarga Wompi [Ref: ${reference}]`;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const { data: txRow } = await client
        .from('wallet_transactions')
        .select('id, amount, simulation_status')
        .eq('user_id', userId)
        .eq('description', expectedDescription)
        .maybeSingle();

      if (txRow && txRow.simulation_status === 'APPROVED') {
        const { data: prof } = await client
          .from('profiles')
          .select('wallet_balance')
          .eq('id', userId)
          .maybeSingle();

        return {
          confirmed: true,
          amountCredited: Number(txRow.amount),
          newBalance: prof?.wallet_balance !== undefined ? Number(prof.wallet_balance) : undefined
        };
      }
    } catch (err) {
      console.warn('[Wompi Service] Error consultando confirmación de webhook:', err);
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }

  return { confirmed: false };
}

/**
 * Abre el Widget de Wompi para realizar una recarga en la aplicacion.
 */
export async function openWompiWidget({ amountInCOP, userId, customerData = {} }) {
  if (!amountInCOP || amountInCOP <= 0) {
    return { success: false, reason: 'Monto inválido para recarga.' };
  }

  try {
    await loadWompiScript();
  } catch (error) {
    return { success: false, reason: error.message };
  }

  if (!window.WidgetCheckout) {
    return { success: false, reason: 'El componente WidgetCheckout de Wompi no está disponible en el navegador.' };
  }

  const amountInCents = Math.round(amountInCOP * 100);
  const currency = 'COP';
  const reference = `REC_${userId || 'anon'}_${Date.now()}`;
  const publicKey = getWompiPublicKey();

  const signatureHex = await fetchWompiSignature(reference, amountInCents, currency);
  if (!signatureHex) {
    return { success: false, reason: 'No se pudo generar la firma de seguridad para la transacción.' };
  }

  const redirectUrl = window.location.origin;

  const widgetConfig = {
    currency,
    amountInCents,
    reference,
    publicKey,
    redirectUrl,
    signature: {
      integrity: signatureHex
    }
  };

  if (customerData.email || customerData.fullName || customerData.phone) {
    widgetConfig.customerData = {};
    if (customerData.email) widgetConfig.customerData.email = customerData.email;
    if (customerData.fullName) widgetConfig.customerData.fullName = customerData.fullName;
    if (customerData.phone) {
      widgetConfig.customerData.phoneNumber = customerData.phone;
      widgetConfig.customerData.phoneNumberPrefix = '+57';
    }
  }

  return new Promise((resolve) => {
    try {
      const checkout = new window.WidgetCheckout(widgetConfig);

      checkout.open(function (result) {
        const tx = result && result.transaction;

        if (!tx) {
          return resolve({
            success: false,
            reason: 'El proceso de pago fue cerrado o cancelado por el usuario.',
            status: 'CANCELLED'
          });
        }

        if (tx.status === 'APPROVED') {
          return resolve({
            success: true,
            transaction: tx,
            transactionId: tx.id,
            reference: tx.reference,
            amountInCOP
          });
        }

        return resolve({
          success: false,
          transaction: tx,
          transactionId: tx.id,
          reference: tx.reference,
          reason: tx.status_message || `El pago finalizó con estado: ${tx.status}`,
          status: tx.status
        });
      });
    } catch (err) {
      console.error('[Wompi Service] Excepción al ejecutar checkout.open:', err);
      resolve({ success: false, reason: 'Error inesperado al inicializar la ventana de Wompi.' });
    }
  });
}
