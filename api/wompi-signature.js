/* ==========================================================================
   PIGGY APP — Vercel Serverless Endpoint: /api/wompi-signature
   Genera el hash criptografico SHA256 para el atributo signature:integrity
   usando exclusivamente variables de entorno del servidor (sin secretos en codigo).
   ========================================================================== */

import crypto from 'crypto';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido. Usa POST.' });
  }

  try {
    const { reference, amountInCents, currency = 'COP' } = req.body || {};

    if (!reference || !Number.isInteger(Number(amountInCents)) || Number(amountInCents) <= 0) {
      return res.status(400).json({ error: 'Parámetros inválidos: reference y amountInCents son obligatorios.' });
    }

    const integritySecret = process.env.WOMPI_INTEGRITY_SECRET_PROD;
    if (!integritySecret) {
      console.error('[Wompi Signature] Falta WOMPI_INTEGRITY_SECRET_PROD en variables de entorno.');
      return res.status(500).json({ error: 'Secreto de integridad no configurado en el servidor.' });
    }

    const normalizedAmount = Number(amountInCents);
    const concatenated = `${reference}${normalizedAmount}${currency}${integritySecret}`;
    const signature = crypto.createHash('sha256').update(concatenated, 'utf8').digest('hex');

    return res.status(200).json({
      success: true,
      signature,
      reference,
      amountInCents: normalizedAmount,
      currency,
      environment: 'production'
    });
  } catch (error) {
    console.error('[Wompi Signature] Error generando firma:', error);
    return res.status(500).json({ error: 'Error interno al generar la firma criptográfica.' });
  }
}
