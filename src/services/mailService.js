/**
 * Service de gestion des emails Infomaniak
 * Gère IMAP (lecture) et SMTP (envoi) via Infomaniak
 */

import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import archiver from 'archiver';
import { once } from 'node:events';
import path from 'node:path';
import { encryptSensitiveData, decryptSensitiveData } from '../security.js';
import { findMatchingMailUids, hasMailAttachments } from './mailFilters.js';

// Configuration Infomaniak
const IMAP_CONFIG = {
  host: 'mail.infomaniak.com',
  port: 993,
  secure: true, // SSL
  logger: false
};

const SMTP_CONFIG = {
  host: 'mail.infomaniak.com',
  port: 587,
  secure: false, // STARTTLS
  requireTLS: true
};

function createImapClient(email, password) {
  const client = new ImapFlow({
    ...IMAP_CONFIG,
    auth: { user: email, pass: password },
  });
  // EventEmitter errors are not caught by the request's async try/catch.
  client.on('error', error => {
    console.error('❌ Erreur connexion IMAP:', error.code || 'IMAP_ERROR', error.message);
    client.close();
  });
  return client;
}

async function closeImapClient(client) {
  try {
    if (client.usable) await client.logout();
  } catch (error) {
    console.warn('⚠️ Fermeture IMAP interrompue:', error.code || 'IMAP_ERROR', error.message);
  } finally {
    client.close();
  }
}

// Mapping des noms de dossiers (tentatives multiples pour compatibilité)
const FOLDER_MAPPING = {
  'INBOX': ['INBOX'],
  'SENT': ['Sent', 'INBOX.Sent', 'Sent Messages', 'Sent Items', 'Envoyés', 'Elements envoyés', 'Éléments envoyés', 'INBOX.Envoyés'],
  'TRASH': ['Trash', 'INBOX.Trash', 'Deleted', 'INBOX.Deleted', 'Corbeille', 'INBOX.Corbeille'],
  'DRAFTS': ['Drafts', 'INBOX.Drafts', 'Brouillons', 'INBOX.Brouillons'],
  'SPAM': ['Spam', 'INBOX.Spam', 'Junk', 'INBOX.Junk', 'Indésirables', 'INBOX.Indésirables'],
  'ARCHIVE': ['Archives', 'Archive', 'INBOX.Archives', 'INBOX.Archive'],
  'PROMOTIONS': ['Promotions', 'INBOX.Promotions'],
  'SOCIAL_NETWORKS': ['SocialNetworks', 'INBOX.SocialNetworks', 'Réseaux sociaux', 'INBOX.Réseaux sociaux']
};

const SPECIAL_USE = {
  SENT: '\\Sent',
  TRASH: '\\Trash',
  DRAFTS: '\\Drafts',
  SPAM: '\\Junk',
  ARCHIVE: '\\Archive'
};

// Les images collées sont des data: URI, bloquées par la plupart des clients mail :
// on les transforme en images embarquées (cid:).
const extractInlineImages = (html) => {
  const inlineAttachments = [];
  const converted = String(html || '').replace(
    /(<img\b[^>]*?\ssrc=)(["'])data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)\2/gi,
    (_match, prefix, quote, contentType, data) => {
      const index = inlineAttachments.length + 1;
      const cid = `inline-${index}-${Date.now().toString(36)}@retromail`;
      const extension = contentType.split('/')[1].replace('jpeg', 'jpg').replace(/\+.*$/, '');
      inlineAttachments.push({
        filename: `image-${index}.${extension}`,
        content: data.replace(/\s+/g, ''),
        encoding: 'base64',
        contentType,
        cid,
        contentDisposition: 'inline'
      });
      return `${prefix}${quote}cid:${cid}${quote}`;
    }
  );
  return { html: converted, inlineAttachments };
};

const plainTextToHtml = (text) => String(text || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/\r?\n/g, '<br>');

const formatAddressList = (addresses) => (Array.isArray(addresses) ? addresses : [])
  .map((entry) => {
    const address = String(entry?.address || '').trim();
    const name = String(entry?.name || '').trim();
    if (!address) return '';
    return name ? `${name} <${address}>` : address;
  })
  .filter(Boolean)
  .join(', ');

const getMessageHeader = (source, headerName) => {
  const headerBlock = String(source || '').split(/\r?\n\r?\n/, 1)[0];
  const headerPattern = new RegExp(`^${headerName}:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*)`, 'im');
  const match = headerBlock.match(headerPattern);
  return match ? match[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
};

const normalizeMailAttachments = (attachments) => {
  if (!Array.isArray(attachments)) return [];

  return attachments.map((attachment, index) => {
    const filename = String(attachment?.filename || '').trim();
    const encodedContent = String(attachment?.content || '').replace(/\s+/g, '');

    if (!filename || !encodedContent || !/^[A-Za-z0-9+/]*={0,2}$/.test(encodedContent)) {
      throw new Error(`Pièce jointe ${index + 1} invalide.`);
    }

    const decodedSize = Buffer.byteLength(encodedContent, 'base64');
    if (decodedSize === 0) {
      throw new Error(`Pièce jointe ${index + 1} vide.`);
    }

    return {
      filename,
      content: encodedContent,
      encoding: 'base64',
      contentType: String(attachment.contentType || 'application/octet-stream'),
      contentDisposition: 'attachment'
    };
  });
};

/**
 * Trouver le vrai nom d'un dossier IMAP en essayant plusieurs variantes
 * @param {ImapFlow} client - Client IMAP connecté
 * @param {string} logicalFolder - Nom logique du dossier (INBOX, SENT, etc.)
 */
async function findFolderName(client, logicalFolder, { createIfMissing = false } = {}) {
  const candidates = FOLDER_MAPPING[logicalFolder] || [logicalFolder];
  const mailboxes = await client.list();

  const bySpecialUse = SPECIAL_USE[logicalFolder]
    ? mailboxes.find((m) => m.specialUse === SPECIAL_USE[logicalFolder])
    : null;
  if (bySpecialUse) return bySpecialUse.path;

  for (const candidate of candidates) {
    const found = mailboxes.find((m) => m.path.toLowerCase() === candidate.toLowerCase());
    if (found) return found.path;
  }

  if (createIfMissing) {
    await client.mailboxCreate(candidates[0]);
    return candidates[0];
  }

  console.warn(`⚠️  Dossier ${logicalFolder} introuvable, utilisation de ${candidates[0]}`);
  return candidates[0];
}
// Stockage temporaire des sessions (en prod, utiliser Redis ou DB)
const activeSessions = new Map();

/**
 * Créer une session mail pour un utilisateur
 * @param {string} userId - ID utilisateur
 * @param {string} email - Email Infomaniak
 * @param {string} password - Mot de passe (sera chiffré)
 */
export async function createMailSession(userId, email, password) {
  const client = createImapClient(email, password);
  try {
    console.log(`🔐 Tentative de connexion mail IMAP pour ${email}...`);
    console.log(`   Host: ${IMAP_CONFIG.host}:${IMAP_CONFIG.port}`);
    
    // Tester la connexion IMAP
    await client.connect();
    console.log(`✅ Connexion IMAP réussie pour ${email}`);

    // Chiffrer le mot de passe avant stockage
    const encryptedPassword = encryptSensitiveData(password);

    // Stocker la session
    activeSessions.set(userId, {
      email,
      password: encryptedPassword,
      createdAt: Date.now()
    });

    console.log(`✅ Session mail créée pour ${email}`);
    return { success: true, email };
  } catch (error) {
    console.error(`❌ Erreur création session mail pour ${email}:`, error.message);
    console.error(`   Code erreur:`, error.code);
    console.error(`   Détails:`, error.serverResponseText || error.response || 'N/A');
    
    // Message d'erreur plus détaillé selon le type d'erreur
    let userMessage = `Impossible de se connecter à ${email}`;
    if (error.code === 'EAUTH' || error.message.includes('auth')) {
      userMessage += ' : Identifiants incorrects (email ou mot de passe invalide)';
    } else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED') {
      userMessage += ' : Serveur mail injoignable';
    } else {
      userMessage += ` : ${error.message}`;
    }
    
    throw new Error(userMessage);
  } finally {
    await closeImapClient(client);
  }
}

/**
 * Récupérer une session mail
 * @param {string} userId - ID utilisateur
 */
export function getMailSession(userId) {
  const session = activeSessions.get(userId);
  if (!session) {
    throw new Error('Session mail non trouvée. Veuillez vous reconnecter.');
  }

  // Déchiffrer le mot de passe
  return {
    email: session.email,
    password: decryptSensitiveData(session.password),
    createdAt: session.createdAt
  };
}

/**
 * Supprimer une session mail
 * @param {string} userId - ID utilisateur
 */
export function deleteMailSession(userId) {
  activeSessions.delete(userId);
  console.log(`🗑️ Session mail supprimée pour user ${userId}`);
}

/**
 * Vérifier si une session existe
 * @param {string} userId - ID utilisateur
 */
export function hasMailSession(userId) {
  return activeSessions.has(userId);
}

/**
 * Trouver l'ID utilisateur ayant une session mail active pour un email donne
 * @param {string} email - Adresse email a rechercher
 * @returns {string|null} userId si trouve, sinon null
 */
export function getSessionUserIdByEmail(email) {
  if (!email) return null;
  const target = String(email).toLowerCase();

  for (const [userId, session] of activeSessions.entries()) {
    if ((session?.email || '').toLowerCase() === target) {
      return userId;
    }
  }

  return null;
}

/**
 * Lister les emails d'un dossier
 * @param {string} userId - ID utilisateur
 * @param {string} folder - Dossier IMAP (INBOX, SENT, etc.)
 * @param {number} limit - Nombre max d'emails à récupérer
 * @param {number} offset - Nombre de messages récents à ignorer
 */
export async function listEmails(userId, folder = 'INBOX', limit = 50, offset = 0, query = '', filter = 'all') {
  const session = getMailSession(userId);
  
  const client = createImapClient(session.email, session.password);

  try {
    await client.connect();
    
    // Trouver le vrai nom du dossier
    const realFolder = await findFolderName(client, folder);
    
    // Ouvrir le dossier
    const lock = await client.getMailboxLock(realFolder);
    
    try {
      const mailbox = await client.mailboxOpen(realFolder);
      const messageCount = mailbox.exists;
      
      console.log(`📬 Dossier ${folder} (${realFolder}) : ${messageCount} message(s)`);
      
      // Si aucun message, retourner un tableau vide
      if (messageCount === 0) {
        return { emails: [], total: 0, hasMore: false };
      }
      
      const messages = [];

      const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 100);
      const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
      const searchText = String(query || '').trim().slice(0, 200);
      let range;
      let byUid = false;
      let total = messageCount;
      let hasMore;

      if (searchText || filter !== 'all') {
        const matches = await findMatchingMailUids(client, searchText, filter);
        total = matches.length;
        const pageUids = matches.slice(safeOffset, safeOffset + safeLimit);
        if (pageUids.length === 0) return { emails: [], total, hasMore: false };
        range = pageUids.join(',');
        byUid = true;
        hasMore = safeOffset + safeLimit < total;
      } else {
        const lastSequence = messageCount - safeOffset;
        if (lastSequence < 1) {
          return { emails: [], total: messageCount, hasMore: false };
        }
        const firstSequence = Math.max(1, lastSequence - safeLimit + 1);
        range = `${firstSequence}:${lastSequence}`;
        hasMore = firstSequence > 1;
      }

      for await (let msg of client.fetch(range, {
        envelope: true,
        bodyStructure: true,
        headers: folder === 'SENT' ? ['to', 'cc', 'x-retromail-bcc'] : false,
        flags: true,
        uid: true
      }, byUid ? { uid: true } : undefined)) {
        const sourceTo = folder === 'SENT' ? getMessageHeader(msg.headers, 'to') : '';
        const sourceCc = folder === 'SENT' ? getMessageHeader(msg.headers, 'cc') : '';
        const sourceBcc = folder === 'SENT' ? getMessageHeader(msg.headers, 'x-retromail-bcc') : '';
        messages.push({
          id: msg.uid,
          from: msg.envelope.from?.[0]?.address || 'Inconnu',
          fromName: msg.envelope.from?.[0]?.name || '',
          to: formatAddressList(msg.envelope.to) || sourceTo,
          cc: formatAddressList(msg.envelope.cc) || sourceCc,
          bcc: sourceBcc,
          subject: msg.envelope.subject || '(Sans objet)',
          date: msg.envelope.date,
          read: msg.flags.has('\\Seen'), // True si marqué comme lu
          flagged: msg.flags.has('\\Flagged'),
          hasAttachments: hasMailAttachments(msg.bodyStructure),
          flags: Array.from(msg.flags)
        });
      }

      // Trier par date décroissante dans la page chargée.
      messages.sort((a, b) => new Date(b.date) - new Date(a.date));
      return {
        emails: messages,
        total,
        hasMore
      };
    } finally {
      lock.release();
    }
  } catch (error) {
    console.error('❌ Erreur listage emails:', error.message);
    console.error('Stack:', error.stack);
    throw new Error(`Impossible de lire les emails: ${error.message}`);
  } finally {
    await closeImapClient(client);
  }
}

/**
 * Compter les emails non lus dans un dossier
 * @param {string} userId - ID utilisateur
 * @param {string} folder - Dossier IMAP
 * @returns {Promise<number>} Nombre d'emails non lus
 */
export async function getUnreadCount(userId, folder = 'INBOX') {
  const session = getMailSession(userId);
  
  const client = createImapClient(session.email, session.password);

  try {
    await client.connect();
    
    // Trouver le vrai nom du dossier
    const realFolder = await findFolderName(client, folder);
    
    // Ouvrir le dossier en lecture seule
    const lock = await client.getMailboxLock(realFolder, { readonly: true });
    
    try {
      // Chercher les messages UNSEEN (non lus)
      const messages = await client.search({ seen: false });
      return messages.length;
    } finally {
      lock.release();
    }
  } catch (error) {
    console.error('❌ Erreur comptage emails non lus:', error.message);
    throw new Error(`Impossible de compter les emails non lus: ${error.message}`);
  } finally {
    await closeImapClient(client);
  }
}

function getMailParts(structure) {
  const text = [];
  const attachments = [];
  const visit = node => {
    if (!node) return;
    const type = String(node.type || 'application/octet-stream').toLowerCase();
    const filename = node.dispositionParameters?.filename || node.parameters?.name;
    const attached = String(node.disposition || '').toLowerCase() === 'attachment' || Boolean(filename) || type === 'message/rfc822';
    if (node.childNodes?.length && !attached) {
      node.childNodes.forEach(visit);
    } else if (!attached && ['text/plain', 'text/html'].includes(type)) {
      text.push({ part: node.part || '1', type });
    } else {
      attachments.push({
        part: node.part || '1',
        filename: filename || `piece-${node.part || '1'}${type === 'message/rfc822' ? '.eml' : ''}`,
        contentType: type,
        size: node.size || 0,
        cid: node.id ? String(node.id).replace(/^<|>$/g, '') : null,
      });
    }
  };
  visit(structure);
  return { text, attachments };
}

async function readMailText(client, uid, part, maxBytes) {
  const download = await client.download(uid, part, { uid: true, maxBytes: maxBytes + 1, chunkSize: 16384 });
  if (!download.content) throw new Error('Contenu du message introuvable.');
  const chunks = [];
  let size = 0;
  for await (const chunk of download.content) {
    chunks.push(chunk);
    size += chunk.length;
  }
  const data = Buffer.concat(chunks, size);
  return { text: data.subarray(0, maxBytes).toString('utf8'), truncated: size > maxBytes };
}

/**
 * Récupérer le contenu d'un email
 * @param {string} userId - ID utilisateur
 * @param {string} emailId - UID de l'email
 * @param {string} folder - Dossier IMAP
 */
export async function getEmail(userId, emailId, folder = 'INBOX', { signal } = {}) {
  const session = getMailSession(userId);
  
  const client = createImapClient(session.email, session.password);
  const abort = () => client.close();
  signal?.addEventListener('abort', abort, { once: true });

  try {
    signal?.throwIfAborted();
    await client.connect();
    
    // Trouver le vrai nom du dossier
    const realFolder = await findFolderName(client, folder);
    
    const lock = await client.getMailboxLock(realFolder);
    
    try {
      console.log(`📖 Lecture email UID ${emailId} dans ${realFolder}...`);
      
      // Fetch metadata only: full sources can contain many large attachments.
      const message = await client.fetchOne(emailId, {
        envelope: true,
        bodyStructure: true,
        headers: ['x-retromail-bcc'],
        flags: true,
        uid: true
      }, { uid: true });  // Spécifier que emailId est un UID

      if (!message) {
        throw new Error('Email non trouvé');
      }

      let body = '';
      let htmlContent = '';
      let bodyTruncated = false;
      let htmlTruncated = false;
      const parts = getMailParts(message.bodyStructure);
      if (!message.bodyStructure) throw new Error('Structure du message indisponible.');
      for (const part of parts.text) {
        signal?.throwIfAborted();
        const isHtml = part.type === 'text/html';
        const current = isHtml ? htmlContent : body;
        const remaining = (isHtml ? 5 * 1024 * 1024 : 1024 * 1024) - Buffer.byteLength(current);
        if (remaining <= 1) {
          if (isHtml) htmlTruncated = true;
          else bodyTruncated = true;
          continue;
        }
        const result = await readMailText(client, emailId, part.part, remaining - 1);
        if (isHtml) {
          htmlContent += `${result.text}\n`;
          htmlTruncated ||= result.truncated;
        } else {
          body += `${result.text}\n`;
          bodyTruncated ||= result.truncated;
        }
      }
      if (!body) body = htmlContent.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1024 * 1024);
      // Do not send an HTML fragment cut in the middle of a tag or inline image.
      if (htmlTruncated) htmlContent = '';
      const attachments = parts.attachments.map(attachment => ({ ...attachment, messageId: message.uid, folder }));
      console.log(`📄 Email lu sans charger les PJ : ${Buffer.byteLength(body)} octets texte, ${Buffer.byteLength(htmlContent)} octets HTML, ${attachments.length} PJ disponibles à la demande`);

      // Marquer comme lu
      signal?.throwIfAborted();
      try {
        await client.messageFlagsAdd(emailId, ['\\Seen'], { uid: true });
      } catch (e) {
        console.warn('⚠️  Impossible de marquer comme lu:', e.message);
      }

      console.log(`✅ Email ${emailId} lu avec succès`);

      return {
        id: message.uid,
        from: message.envelope.from?.[0]?.address || 'Inconnu',
        fromName: message.envelope.from?.[0]?.name || '',
        to: formatAddressList(message.envelope.to),
        cc: formatAddressList(message.envelope.cc),
        bcc: getMessageHeader(message.headers, 'x-retromail-bcc') || formatAddressList(message.envelope.bcc),
        subject: message.envelope.subject || '(Sans objet)',
        date: message.envelope.date,
        body: body,
        html: htmlContent || null,
        bodyTruncated: bodyTruncated || htmlTruncated,
        read: true,
        attachments: attachments
      };
    } finally {
      lock.release();
    }
  } catch (error) {
    console.error('❌ Erreur lecture email:', error.message);
    console.error('Stack:', error.stack);
    throw new Error(`Impossible de lire l'email: ${error.message}`);
  } finally {
    signal?.removeEventListener('abort', abort);
    await closeImapClient(client);
  }
}

async function appendSentCopy(session, mailData) {
  const client = createImapClient(session.email, session.password);

  try {
    const rawTransporter = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: 'unix'
    });
    const rawInfo = await rawTransporter.sendMail(mailData);

    await client.connect();
    const sentFolder = await findFolderName(client, 'SENT');
    await client.append(sentFolder, rawInfo.message, ['\\Seen'], new Date());
    console.log(`✅ Copie ajoutée au dossier Envoyés (${sentFolder})`);
    return { success: true, folder: sentFolder };
  } catch (error) {
    console.warn('⚠️ Copie dans Envoyés impossible:', error.message);
    return { success: false, error: error.message };
  } finally {
    await closeImapClient(client);
  }
}

/**
 * Envoyer un email
 * @param {string} userId - ID utilisateur
 * @param {object} mailOptions - Options de l'email { to, subject, body, html, attachments, fromName, profilePhoto }
 */
export async function sendEmail(userId, mailOptions) {
  const session = getMailSession(userId);

  // Créer le transporteur SMTP
  const transporter = nodemailer.createTransport({
    ...SMTP_CONFIG,
    auth: {
      user: session.email,
      pass: session.password
    }
  });

  try {
    // Construire le champ "from" avec le nom d'affichage si fourni
    const fromAddress = mailOptions.fromName 
      ? `"${mailOptions.fromName}" <${session.email}>`
      : session.email;

    const { html: htmlWithCids, inlineAttachments } = extractInlineImages(
      mailOptions.html || plainTextToHtml(mailOptions.body)
    );
    const processedAttachments = [...normalizeMailAttachments(mailOptions.attachments), ...inlineAttachments];

    console.log(`📧 Envoi email avec ${processedAttachments.length} pièce(s) jointe(s)`);

    const mailData = {
      from: fromAddress,
      to: mailOptions.to,
      cc: mailOptions.cc || undefined,
      bcc: mailOptions.bcc || undefined,
      envelope: {
        from: session.email,
        to: [...mailOptions.to, ...(mailOptions.cc || []), ...(mailOptions.bcc || [])]
      },
      subject: mailOptions.subject,
      text: mailOptions.body,
      html: htmlWithCids,
      attachments: processedAttachments,
      headers: {}
    };

    // Envoyer l'email
    const info = await transporter.sendMail(mailData);
    const sentCopy = await appendSentCopy(session, {
      ...mailData,
      headers: {
        ...mailData.headers,
        ...(mailOptions.bcc?.length ? { 'X-RetroMail-Bcc': mailOptions.bcc.join(', ') } : {})
      }
    });

    console.log(`✅ Email envoyé: ${info.messageId} (${processedAttachments.length} pièce(s) jointe(s))`);
    return { success: true, messageId: info.messageId, attachmentCount: processedAttachments.length - inlineAttachments.length, sentCopy };
  } catch (error) {
    console.error('❌ Erreur envoi email:', error.message);
    throw new Error(`Impossible d'envoyer l'email: ${error.message}`);
  } finally {
    transporter.close();
  }
}

const withMailbox = async (userId, work, { signal } = {}) => {
  const session = getMailSession(userId);
  const client = createImapClient(session.email, session.password);
  const abort = () => client.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    await client.connect();
    return await work(client);
  } finally {
    signal?.removeEventListener('abort', abort);
    await closeImapClient(client);
  }
};

export async function downloadEmailFile(userId, emailId, folder, part, consume, { signal } = {}) {
  return withMailbox(userId, async client => {
    const realFolder = await findFolderName(client, folder);
    const lock = await client.getMailboxLock(realFolder, { readonly: true });
    try {
      const download = await client.download(emailId, part === 'source' ? undefined : part, { uid: true, chunkSize: 65536 });
      if (!download.content) throw new Error('Pièce jointe introuvable.');
      // The consumer must finish streaming before releasing the mailbox/connection.
      await consume(download);
    } finally {
      lock.release();
    }
  }, { signal });
}

function zipAttachmentName(filename, index, usedNames) {
  let name = String(filename || '').split(/[\\/]/).pop()
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^\.+/, '').replace(/[. ]+$/, '').slice(0, 180).replace(/[. ]+$/, '');
  if (!name) name = `piece-jointe-${index + 1}`;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  let candidate = name;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) candidate = `${stem} (${suffix++})${extension}`;
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

export async function downloadEmailZip(userId, emailId, folder, consume, { signal } = {}) {
  return withMailbox(userId, async client => {
    const realFolder = await findFolderName(client, folder);
    const lock = await client.getMailboxLock(realFolder, { readonly: true });
    try {
      const message = await client.fetchOne(emailId, { bodyStructure: true }, { uid: true });
      if (!message?.bodyStructure) throw new Error('Message introuvable ou structure indisponible.');
      const { attachments } = getMailParts(message.bodyStructure);
      if (!attachments.length) throw new Error('Ce message ne contient aucune pièce jointe.');

      const archive = archiver('zip', { zlib: { level: 6 } });
      archive.on('warning', error => archive.destroy(error));
      const abort = () => archive.destroy(new Error('Téléchargement ZIP interrompu.'));
      signal?.addEventListener('abort', abort, { once: true });
      const output = consume(archive);
      // Observe output failures immediately, including while waiting for IMAP.
      output.catch(error => {
        archive.destroy(error);
        client.close();
      });
      try {
        const names = new Set();
        for (const [index, attachment] of attachments.entries()) {
          signal?.throwIfAborted();
          if (archive.destroyed) throw new Error('Téléchargement ZIP interrompu.');
          const { content, meta } = await client.download(emailId, attachment.part, { uid: true, chunkSize: 65536 });
          if (!content) throw new Error(`Pièce jointe ${index + 1} introuvable : archive annulée.`);
          if (signal?.aborted || archive.destroyed) {
            content.destroy();
            throw new Error('Téléchargement ZIP interrompu.');
          }
          const entry = once(archive, 'entry', { signal });
          archive.append(content, { name: zipAttachmentName(meta.filename || attachment.filename, index, names) });
          // One IMAP stream at a time, respecting ZIP/HTTP backpressure.
          await entry;
        }
        await archive.finalize();
        await output;
      } catch (error) {
        archive.destroy(error);
        await Promise.allSettled([output]);
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    } finally {
      lock.release();
    }
  }, { signal });
}

/**
 * Supprimer un email : déplacé vers la corbeille, ou supprimé définitivement
 * s'il se trouve déjà dans la corbeille ou les indésirables.
 * @param {string} userId - ID utilisateur
 * @param {string} emailId - UID de l'email
 * @param {string} folder - Dossier IMAP logique
 */
export async function deleteEmail(userId, emailId, folder = 'INBOX') {
  try {
    return await withMailbox(userId, async (client) => {
      const realFolder = await findFolderName(client, folder);
      const trashFolder = await findFolderName(client, 'TRASH');
      const permanent = ['TRASH', 'SPAM'].includes(folder) || realFolder === trashFolder;

      const lock = await client.getMailboxLock(realFolder);
      try {
        if (permanent) {
          await client.messageFlagsAdd(emailId, ['\\Deleted'], { uid: true });
          await client.messageDelete(emailId, { uid: true });
        } else {
          await client.messageMove(emailId, trashFolder, { uid: true });
        }
        return { success: true, permanent };
      } finally {
        lock.release();
      }
    });
  } catch (error) {
    console.error('❌ Erreur suppression email:', error.message);
    throw new Error(`Impossible de supprimer l'email: ${error.message}`);
  }
}

/**
 * Déplacer un email vers un dossier
 * @param {string} userId - ID utilisateur
 * @param {string} emailId - UID de l'email
 * @param {string} fromFolder - Dossier source
 * @param {string} toFolder - Dossier destination
 */
export async function moveEmail(userId, emailId, fromFolder, toFolder) {
  try {
    return await withMailbox(userId, async (client) => {
      const realFromFolder = await findFolderName(client, fromFolder);
      const realToFolder = await findFolderName(client, toFolder, { createIfMissing: toFolder === 'ARCHIVE' });

      const lock = await client.getMailboxLock(realFromFolder);
      try {
        await client.messageMove(emailId, realToFolder, { uid: true });
        return { success: true };
      } finally {
        lock.release();
      }
    });
  } catch (error) {
    console.error('❌ Erreur déplacement email:', error.message);
    throw new Error(`Impossible de déplacer l'email: ${error.message}`);
  }
}

/**
 * Modifier les indicateurs d'un email (lu / non lu, étoile)
 * @param {{ seen?: boolean, flagged?: boolean }} changes
 */
export async function setEmailFlags(userId, emailId, folder, changes = {}) {
  try {
    return await withMailbox(userId, async (client) => {
      const realFolder = await findFolderName(client, folder);
      const lock = await client.getMailboxLock(realFolder);
      try {
        const apply = async (flag, enabled) => {
          if (enabled === undefined) return;
          if (enabled) await client.messageFlagsAdd(emailId, [flag], { uid: true });
          else await client.messageFlagsRemove(emailId, [flag], { uid: true });
        };
        await apply('\\Seen', changes.seen);
        await apply('\\Flagged', changes.flagged);
        return { success: true };
      } finally {
        lock.release();
      }
    });
  } catch (error) {
    console.error('❌ Erreur mise à jour indicateurs:', error.message);
    throw new Error(`Impossible de mettre à jour l'email: ${error.message}`);
  }
}
/**
 * Nettoyer les sessions expirées (appeler périodiquement)
 * @param {number} maxAge - Age max en ms (défaut: 24h)
 */
export function cleanupExpiredSessions(maxAge = 24 * 60 * 60 * 1000) {
  const now = Date.now();
  let cleaned = 0;

  for (const [userId, session] of activeSessions.entries()) {
    if (now - session.createdAt > maxAge) {
      activeSessions.delete(userId);
      cleaned++;
    }
  }

  if (cleaned > 0) {
    console.log(`🧹 ${cleaned} session(s) mail expirée(s) nettoyée(s)`);
  }
}

// Nettoyer les sessions toutes les heures
setInterval(() => cleanupExpiredSessions(), 60 * 60 * 1000);







