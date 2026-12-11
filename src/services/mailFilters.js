export const MAIL_FILTERS = ['all', 'unread', 'starred', 'attachments'];

export function hasMailAttachments(part) {
  if (!part) return false;
  return String(part.disposition || '').toLowerCase() === 'attachment'
    || Boolean(part.dispositionParameters?.filename)
    || (part.childNodes || []).some(hasMailAttachments);
}

export async function findMatchingMailUids(client, text, filter) {
  const criteria = text
    ? { or: [{ subject: text }, { from: text }, { to: text }, { body: text }] }
    : { all: true };
  if (filter === 'unread') criteria.seen = false;
  if (filter === 'starred') criteria.flagged = true;
  const matches = (await client.search(criteria, { uid: true })) || [];
  if (filter !== 'attachments') return matches.sort((a, b) => b - a);

  // IMAP n'a pas de critere universel pour les pieces jointes : inspecter
  // uniquement les structures MIME, par lots, avant de paginer les resultats.
  const attached = [];
  for (let offset = 0; offset < matches.length; offset += 200) {
    const range = matches.slice(offset, offset + 200).join(',');
    for await (const message of client.fetch(range, { uid: true, bodyStructure: true }, { uid: true })) {
      if (hasMailAttachments(message.bodyStructure)) attached.push(message.uid);
    }
  }
  return attached.sort((a, b) => b - a);
}
