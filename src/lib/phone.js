'use strict';

/**
 * Phone-number normalisation.
 *
 * WhatsApp gives us bare international digits (e.g. 254143242471), but the
 * owner number arrives from a .env file where it can be typed any of these ways:
 *
 *   +254143242471       international, with plus
 *   254143242471        international, no plus
 *   00254143242471      international, 00 prefix
 *   0143242471          local Kenyan form, leading 0
 *   143242471           bare subscriber number
 *
 * Every one of those must resolve to the same string, or the owner check
 * silently fails and the owner loses access to owner-only commands.
 */

/** Country dialling code used when the number is in local form. */
const COUNTRY_DIAL = String(process.env.COUNTRY_DIAL || '254').replace(/\D/g, '') || '254';

/**
 * Normalise any phone-number spelling to bare international digits.
 * Returns '' for input that carries no digits at all.
 */
function toIntl(input, dial = COUNTRY_DIAL) {
  let d = String(input || '').replace(/\D/g, '');
  if (!d) return '';

  // 00 international prefix -> drop it.
  if (d.startsWith('00')) d = d.slice(2);

  // Already in international form.
  if (d.startsWith(dial) && d.length > dial.length + 5) return d;

  // Local form with a leading 0 (0143242471 -> 254143242471).
  if (d.startsWith('0')) return dial + d.slice(1);

  // Bare subscriber number (143242471 -> 254143242471).
  if (d.length <= 10) return dial + d;

  return d;
}

/** True when both spellings refer to the same number. */
function sameAs(a, b) {
  const x = toIntl(a);
  const y = toIntl(b);
  return !!x && x === y;
}

/** The local display form, e.g. 254143242471 -> 0143242471 (Kenya). */
function toLocal(input, dial = COUNTRY_DIAL) {
  const intl = toIntl(input, dial);
  if (!intl) return '';
  if (intl.startsWith(dial)) return '0' + intl.slice(dial.length);
  return intl;
}

module.exports = { toIntl, sameAs, toLocal, COUNTRY_DIAL };
