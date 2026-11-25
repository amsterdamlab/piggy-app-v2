/* ============================================
   PIGGY APP — Email Domain Validation
   Blocks disposable / temporary email domains during registration
   ============================================ */

export const DISPOSABLE_EMAIL_ERROR_MESSAGE =
  'No se permiten correos temporales o desechables. Por favor usa tu correo personal real.';

export const INVALID_EMAIL_FORMAT_MESSAGE =
  'Por favor ingresa un correo electrónico válido.';

export const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'euploading.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'tempmail.com',
  'temp-mail.org',
  'temp-mail.io',
  'tmpmail.org',
  'tmpmail.net',
  'tempmailo.com',
  'mail-temp.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'sharklasers.com',
  'grr.la',
  '10minutemail.com',
  '10minutemail.net',
  'throwawaymail.com',
  'getnada.com',
  'nada.email',
  'trashmail.com',
  'trashmail.net',
  'trash-mail.com',
  'dispostable.com',
  'fakeinbox.com',
  'maildrop.cc',
  'mohmal.com',
  'emailondeck.com',
  'mintemail.com',
  'burnermail.io',
  'mailnesia.com',
  'mytemp.email',
  'tempr.email',
  'discard.email',
  'spamgourmet.com',
  'inboxbear.com',
  'jetable.org',
  'tempinbox.com',
  'mailcatch.com',
  'spam4.me',
  'harakirimail.com',
  'incognitomail.org',
  'crazymailing.com',
  'dropmail.me',
  'linshi-email.com',
  'mailnull.com',
  'sneakemail.com',
  'spambox.us',
  'tempail.com',
  'wegwerfmail.de',
]);

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Extract normalized lowercase domain from an email address.
 * @param {string} email
 * @returns {string | null}
 */
export function extractEmailDomain(email) {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  const parts = trimmed.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return parts[1];
}

/**
 * Check whether a domain (or parent domain) is in the disposable blocklist.
 * @param {string} domain
 * @returns {boolean}
 */
export function isDisposableEmailDomain(domain) {
  if (typeof domain !== 'string' || !domain) return false;
  const normalized = domain.trim().toLowerCase();
  if (DISPOSABLE_EMAIL_DOMAINS.has(normalized)) return true;

  for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
    if (normalized.endsWith(`.${blocked}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate an email address for account registration.
 * @param {string} email
 * @returns {{ valid: boolean, normalizedEmail?: string, domain?: string, code?: string, reason?: string }}
 */
export function validateRegistrationEmail(email) {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!normalizedEmail || !EMAIL_FORMAT_REGEX.test(normalizedEmail)) {
    return {
      valid: false,
      code: 'invalid_format',
      reason: INVALID_EMAIL_FORMAT_MESSAGE,
    };
  }

  const domain = extractEmailDomain(normalizedEmail);
  if (!domain) {
    return {
      valid: false,
      code: 'invalid_format',
      reason: INVALID_EMAIL_FORMAT_MESSAGE,
    };
  }

  if (isDisposableEmailDomain(domain)) {
    return {
      valid: false,
      code: 'disposable_domain',
      domain,
      reason: DISPOSABLE_EMAIL_ERROR_MESSAGE,
    };
  }

  return {
    valid: true,
    normalizedEmail,
    domain,
  };
}
