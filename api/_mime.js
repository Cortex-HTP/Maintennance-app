// =====================================================================
// Construction MIME d'un email (partagee par /api/gmail et /api/paie-envoi)
// =====================================================================
// MIME construit AU SERVEUR : en-tetes encodes RFC 2047, retours a la ligne
// retires des en-tetes (aucune injection CRLF possible), pieces en base64.
// =====================================================================
const crypto = require('crypto');

// Mot d'en-tete : ASCII tel quel, sinon RFC 2047 (=?UTF-8?B?...?=)
function motEntete(s) {
  const t = String(s || '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(t) ? t : '=?UTF-8?B?' + Buffer.from(t, 'utf8').toString('base64') + '?=';
}
function base64Lignes(buf) { return buf.toString('base64').replace(/(.{76})/g, '$1\r\n'); }

// o = { de, nomExpediteur, a:[...], cc?:[...], objet, texte, photos:[{ type, nom, data(base64) }],
//       inReplyTo?, references?, par? (en-tete X-Wallis-Employe, omis si vide) }
function construireMime(o) {
  const frontiere = 'wl_' + crypto.randomBytes(12).toString('hex');
  const crlf = (s) => String(s).replace(/\r?\n/g, '\r\n');
  const cc = o.cc || [];
  const pieces = o.photos || [];
  const h = [];
  h.push('From: ' + motEntete(o.nomExpediteur) + ' <' + o.de + '>');
  h.push('To: ' + o.a.join(', '));
  if (cc.length) h.push('Cc: ' + cc.join(', '));
  h.push('Subject: ' + motEntete(o.objet));
  if (o.inReplyTo) h.push('In-Reply-To: ' + o.inReplyTo);
  if (o.references) h.push('References: ' + o.references);
  if (o.par) h.push('X-Wallis-Employe: ' + motEntete(o.par));
  h.push('MIME-Version: 1.0');
  const corps = base64Lignes(Buffer.from(crlf(o.texte), 'utf8'));
  if (!pieces.length) {
    h.push('Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64');
    return h.join('\r\n') + '\r\n\r\n' + corps + '\r\n';
  }
  h.push('Content-Type: multipart/mixed; boundary="' + frontiere + '"');
  let m = h.join('\r\n') + '\r\n\r\n';
  m += '--' + frontiere + '\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + corps + '\r\n';
  pieces.forEach((p) => {
    m += '--' + frontiere + '\r\nContent-Type: ' + p.type + '; name="' + p.nom + '"\r\nContent-Disposition: attachment; filename="' + p.nom + '"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + base64Lignes(Buffer.from(p.data, 'base64')) + '\r\n';
  });
  return m + '--' + frontiere + '--\r\n';
}

module.exports = { motEntete, base64Lignes, construireMime };
