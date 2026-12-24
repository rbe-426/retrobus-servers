export const INEO_SUPPORT_SOURCE = 'INEO_RBE_GESTIONNAIRE';

export function validateIneoSupport(body) {
  const details = body?.details;
  if (body?.category !== INEO_SUPPORT_SOURCE && details?.source !== INEO_SUPPORT_SOURCE) return null;
  if (body.category !== INEO_SUPPORT_SOURCE || details?.source !== INEO_SUPPORT_SOURCE) {
    return 'Origine du signalement InéoRBE invalide.';
  }
  for (const [value, max, required] of [
    [body.title, 200, true], [body.description, 10000, true],
    [details.page, 100, true], [details.version, 50, true],
    [details.comment, 4000, false]
  ]) {
    if ((!required && value == null)) continue;
    if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
      return 'Texte du signalement InéoRBE invalide ou trop long.';
    }
  }
  if (!['bug', 'feature', 'other'].includes(details.type)) return 'Type de demande invalide.';
  if (typeof details.capturedAt !== 'string' || details.capturedAt.length > 40 || !Number.isFinite(Date.parse(details.capturedAt))) {
    return 'Date de capture invalide.';
  }
  if (details.screenshot != null) {
    const prefix = 'data:image/png;base64,';
    const image = details.screenshot;
    if (typeof image !== 'string' || !image.startsWith(prefix) || image.length > prefix.length + 4 * Math.ceil(2 * 1024 * 1024 / 3)) {
      return 'Capture PNG invalide ou supérieure à 2 Mo.';
    }
    const encoded = image.slice(prefix.length);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > 2 * 1024 * 1024 || bytes.length < 24 ||
        bytes.toString('base64') !== encoded ||
        bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        bytes.toString('ascii', 12, 16) !== 'IHDR' ||
        bytes.readUInt32BE(16) < 1 || bytes.readUInt32BE(16) > 1600 ||
        bytes.readUInt32BE(20) < 1 || bytes.readUInt32BE(20) > 1600) {
      return 'Capture PNG invalide (dimensions maximales : 1600 × 1600).';
    }
  }
  return null;
}
