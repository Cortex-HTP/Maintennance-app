// =====================================================================
// /api/paie-envoi - Emails de PAIE envoyes pour l'app Cortex-Paies
// =====================================================================
// Appele par Cortex-Paies (autre site, CORS limite a ses origines) avec la
// session Supabase WALLIS du compte connecte (Authorization: Bearer ...).
// Le compte doit figurer dans paies_autorises (lu AVEC son jeton : RLS =
// chacun ne voit que sa ligne).
//
// Ce point d'envoi n'est PAS un relais d'email :
//  - expediteur FIXE (noreply@wallislabel.nc, droit gmail.send seul)
//  - UN destinataire impose par la categorie :
//      compta               -> compta@wallislabel.nc uniquement
//      bulletin/fin_contrat -> exactement l'email de la fiche Personnel du
//                              salarie (parametres.personnel_data, lue avec le
//                              jeton de l'utilisateur), jamais une boite de
//                              MACHINE (emails_boites m:) ni une adresse partagee
//  - 150 envois / 24 h (audit_logs action paie_email_envoye)
//
// POST { action:"sante" }
//   -> { ok, expediteur, compta, envoiOk }
// POST { action:"envoyer", categorie, periode:"AAAA-MM", personnelCode?, to, sujet, texte,
//        pieces:[{ nom, type, b64 }], coffre?:[{ nom, b64, titre, aSigner }] }
//   -> { ok:true, messageId, coffre:[{ nom, ok, id? }] } | { ok:false, code, message }
// Coffre (fin_contrat seulement) : depot dans le Coffre-fort RH du salarie
// (bucket rh-documents + table rh_documents, comme l'admin) ; aSigner = statut
// pending_signature (signe depuis l'APP Employes). Un echec du Coffre n'annule
// pas l'email (il est deja parti) : il est renvoye dans coffre[].
// Trace : audit_logs, SANS contenu ni montant.
// =====================================================================
const { jetonGoogle, cleCompteService, adresseDuDomaine, SCOPE_ENVOI, DOMAINE } = require('./_google.js');
const { urlSupabase } = require('./_identite.js');
const { construireMime } = require('./_mime.js');

const ORIGINES = ['https://cortex-paies.vercel.app', 'https://cortex-paies-test.vercel.app', 'http://localhost:8431'];
const EXPEDITEUR_DEFAUT = 'noreply@wallislabel.nc';
const COMPTA_DEFAUT = 'compta@wallislabel.nc';
const NOM_EXPEDITEUR = 'Wallis Label - Paie';
const GMAIL_ENVOI = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media';
const CATEGORIES = ['bulletin', 'fin_contrat', 'compta'];
const TYPES = { 'application/pdf': 'pdf', 'text/csv': 'csv', 'text/plain': 'txt', 'application/zip': 'zip' };
const MAX_CORPS = 4 * 1024 * 1024;   // limite Vercel 4,5 Mo
const MAX_PIECES = 8;
const MAX_SUJET = 200;
const MAX_TEXTE = 5000;
const QUOTA_JOUR = 150;
const ACTION_TRACE = 'paie_email_envoye';
const RE_EMAIL = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}$/;
const RE_B64 = /^[A-Za-z0-9+/]+={0,2}$/;
// Parties locales d'adresses de SERVICE (partagees, non personnelles)
const LOCAUX_PARTAGES = ['noreply', 'no-reply', 'ne-pas-repondre', 'contact', 'info', 'infos', 'compta', 'comptabilite', 'rh', 'paie', 'paies',
  'admin', 'administration', 'bureau', 'direction', 'secretariat', 'accueil', 'atelier', 'facturation', 'factures', 'commercial', 'support',
  'postmaster', 'webmaster', 'exploitation', 'chantier', 'chantiers', 'magasin', 'stock', 'achats', 'devis'];

function expediteurPaie() { return String(process.env.PAIE_EXPEDITEUR || EXPEDITEUR_DEFAUT).trim().toLowerCase(); }
function comptaPaie() { return String(process.env.PAIE_COMPTA || COMPTA_DEFAUT).trim().toLowerCase(); }

function cors(req, res) {
  const o = req.headers.origin || '';
  if (ORIGINES.indexOf(o) >= 0) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}
function service() { const k = process.env.SUPABASE_SERVICE_ROLE_KEY; return { apikey: k, Authorization: 'Bearer ' + k }; }
function refus(res, statut, code, message) { return res.status(statut).json({ ok: false, code: code, message: message }); }

// ── Identite : jeton Supabase verifie + autorisation paie (RLS, jeton de l'utilisateur) ──
async function identitePaie(req) {
  const auth = String(req.headers.authorization || '');
  if (!/^Bearer\s+\S+/.test(auth)) return { statut: 401, code: 'non_connecte', message: 'Connexion requise' };
  const URL_SB = urlSupabase(), ANON = process.env.SUPABASE_ANON_KEY;
  if (!URL_SB || !ANON || !process.env.SUPABASE_SERVICE_ROLE_KEY) return { statut: 500, code: 'config', message: 'Configuration serveur incomplete' };
  const u = await fetch(URL_SB + '/auth/v1/user', { headers: { apikey: ANON, Authorization: auth } });
  if (!u.ok) return { statut: 401, code: 'session_invalide', message: 'Session expiree : reconnecte-toi' };
  const me = await u.json().catch(() => ({}));
  const email = String(me.email || '').toLowerCase();
  if (!email) return { statut: 401, code: 'session_invalide', message: 'Session invalide' };
  const r = await fetch(URL_SB + '/rest/v1/paies_autorises?select=email', { headers: { apikey: ANON, Authorization: auth } });
  const rows = r.ok ? await r.json().catch(() => []) : [];
  if (!Array.isArray(rows) || !rows.length) return { statut: 403, code: 'non_autorise', message: 'Compte non autorise a la paie' };
  return { email: email, auth: auth };
}

// ── Personnel (source de verite de l'admin : parametres.personnel_data), jeton de l'utilisateur ──
async function lirePersonnel(auth) {
  const r = await fetch(urlSupabase() + '/rest/v1/parametres?select=id,valeur&categorie=eq.personnel_data&order=id.asc&limit=1',
    { headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: auth } });
  if (!r.ok) return null;
  const rows = await r.json().catch(() => null);
  if (!Array.isArray(rows) || !rows.length) return null;
  try { const l = JSON.parse(rows[0].valeur || '[]'); return Array.isArray(l) ? l : null; } catch (e) { return null; }
}
// Adresses des boites de MACHINE (emails_boites, cles m:). Table absente = aucune ;
// toute autre erreur fait echouer (jamais d'envoi a l'aveugle).
async function boitesMachines() {
  const r = await fetch(urlSupabase() + '/rest/v1/emails_boites?select=cle,email_societe&cle=like.m%3A*', { headers: service() });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    if (r.status === 404 || /42P01|does not exist|schema cache/i.test(t)) return [];
    const e = new Error('lecture des boites impossible'); e.indispo = true; throw e;
  }
  const rows = await r.json().catch(() => []);
  return (Array.isArray(rows) ? rows : []).filter((x) => String(x.cle || '').indexOf('m:') === 0)
    .map((x) => String(x.email_societe || '').trim().toLowerCase()).filter(Boolean);
}
// Meme regle que l'admin (construirePaquetPaies -> emailRefuse) : boite de machine,
// adresse de service (contact@, compta@...) ou adresse portee par plusieurs fiches
function adresseRefusee(email, machines, personnel) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return true;
  if (machines.indexOf(e) >= 0) return true;
  if (e === expediteurPaie() || e === comptaPaie()) return true;
  if (LOCAUX_PARTAGES.indexOf(e.split('@')[0]) >= 0) return true;
  const n = (personnel || []).filter((p) => p && String(p.email || '').trim().toLowerCase() === e).length;
  return n > 1;
}

// ── Quota : envois paie des dernieres 24 h ──
async function envoisDuJour() {
  const depuis = new Date(Date.now() - 24 * 3600e3).toISOString(); // instant, pas une date calendaire
  const r = await fetch(urlSupabase() + '/rest/v1/audit_logs?select=id&action=eq.' + ACTION_TRACE + '&created_at=gte.' + encodeURIComponent(depuis),
    { headers: Object.assign({ Prefer: 'count=exact', Range: '0-0' }, service()) });
  if (!r.ok && r.status !== 416) return null;
  const cr = String(r.headers.get('content-range') || '');
  const m = cr.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}
async function tracer(email, details) {
  try {
    await fetch(urlSupabase() + '/rest/v1/audit_logs', {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }, service()),
      body: JSON.stringify({ actor_email: email, actor_role: 'paie', action: ACTION_TRACE, target_type: 'email', target_id: details.messageId || null, details: details })
    });
  } catch (e) { /* la trace ne bloque jamais un envoi deja parti */ }
}

// ── Pieces ──
function nomPropre(n, i, ext) {
  let s = String(n || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').replace(/_+/g, '_').slice(0, 80);
  if (!s) s = 'piece-' + (i + 1);
  if (!new RegExp('\\.' + ext + '$', 'i').test(s)) s = s.replace(/\.[A-Za-z0-9]{1,5}$/, '') + '.' + ext;
  return s;
}
function b64Propre(v) { return String(v || '').replace(/\s+/g, ''); }
function estPdf(b64) { return Buffer.from(b64.slice(0, 1400), 'base64').toString('latin1').indexOf('%PDF-') >= 0; }

// ── Coffre-fort RH : type du document deduit du nom / titre ──
function typeCoffre(nom, titre) {
  const s = (String(titre || '') + ' ' + String(nom || '')).toLowerCase();
  if (/solde/.test(s)) return 'solde';
  if (/certificat/.test(s)) return 'certificat';
  if (/attestation/.test(s)) return 'attestation';
  if (/bulletin|fiche.?de.?paie|paie/.test(s)) return 'fiche_paie';
  return 'autre';
}
function jourNC() { // date calendaire de Noumea (UTC+11, sans heure d'ete)
  const d = new Date(Date.now() + 11 * 3600e3);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
async function deposerCoffre(doc, fiche, email, periode) {
  const code = String(fiche.code);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const chemin = code + '/' + ts + '_' + doc.nom;
  const base = urlSupabase();
  const up = await fetch(base + '/storage/v1/object/rh-documents/' + chemin.split('/').map(encodeURIComponent).join('/'), {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/pdf', 'x-upsert': 'false', 'cache-control': '3600' }, service()),
    body: Buffer.from(doc.b64, 'base64')
  });
  if (!up.ok) { const t = await up.json().catch(() => ({})); throw new Error('stockage : ' + (t.message || t.error || ('HTTP ' + up.status))); }
  const ligne = {
    personnel_code: code,
    personnel_nom: ((fiche.prenom || '') + ' ' + (fiche.nom || '')).trim() || null,
    type_document: typeCoffre(doc.nom, doc.titre),
    nom_fichier: doc.nom,
    storage_path: chemin,
    date_emission: jourNC(),
    date_expiration: null,
    status: doc.aSigner ? 'pending_signature' : 'active',
    needs_signature: !!doc.aSigner,
    remis_via: null,
    deadline_at: null,
    uploaded_by: email,
    notes: 'Cortex-Paies - fin de contrat ' + periode + (doc.titre ? ' - ' + doc.titre : '')
  };
  const ins = await fetch(base + '/rest/v1/rh_documents?select=id', {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=representation' }, service()),
    body: JSON.stringify(ligne)
  });
  const d = await ins.json().catch(() => null);
  if (!ins.ok || !Array.isArray(d) || !d[0]) {
    // fichier orphelin retire (comme l'admin quand l'insertion echoue)
    try { await fetch(base + '/storage/v1/object/rh-documents', { method: 'DELETE', headers: Object.assign({ 'Content-Type': 'application/json' }, service()), body: JSON.stringify({ prefixes: [chemin] }) }); } catch (e) { /* rien */ }
    throw new Error('coffre : ' + ((d && (d.message || d.error)) || ('HTTP ' + ins.status)));
  }
  return d[0].id;
}

module.exports = async function handler(req, res) {
  cors(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return refus(res, 405, 'methode', 'POST uniquement');
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  if (!body || typeof body !== 'object') body = {};
  const taille = Number(req.headers['content-length']) || Buffer.byteLength(JSON.stringify(body));
  if (taille > MAX_CORPS) return refus(res, 413, 'trop_lourd', 'Envoi trop lourd (4 Mo maximum au total)');

  let moi;
  try { moi = await identitePaie(req); }
  catch (e) { return refus(res, 503, 'indisponible', 'Service momentanement indisponible, reessaie dans un instant'); }
  if (moi.statut) return refus(res, moi.statut, moi.code, moi.message);

  const expediteur = adresseDuDomaine(expediteurPaie());
  const compta = comptaPaie();
  if (!expediteur) return refus(res, 500, 'config', 'Expediteur de paie invalide (doit etre une adresse @' + DOMAINE + ')');

  if (body.action === 'sante') {
    let envoiOk = false;
    try { cleCompteService(); await jetonGoogle(expediteur, [SCOPE_ENVOI]); envoiOk = true; } catch (e) { envoiOk = false; }
    return res.status(200).json({ ok: true, expediteur: expediteur, compta: compta, envoiOk: envoiOk });
  }
  if (body.action !== 'envoyer') return refus(res, 400, 'action_invalide', 'Action inconnue');

  // 1. Contenu valide (rien d'invalide ne part)
  const categorie = String(body.categorie || '');
  if (CATEGORIES.indexOf(categorie) < 0) return refus(res, 400, 'categorie_invalide', 'Categorie : bulletin, fin_contrat ou compta');
  const periode = String(body.periode || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periode)) return refus(res, 400, 'periode_invalide', 'Periode attendue au format AAAA-MM');
  const to = String(body.to || '').trim();
  if (!RE_EMAIL.test(to)) return refus(res, 400, 'adresse_invalide', 'Adresse du destinataire invalide');
  const sujet = String(body.sujet || '').replace(/[\r\n]+/g, ' ').trim();
  if (!sujet || sujet.length > MAX_SUJET) return refus(res, 400, 'sujet_invalide', 'Objet obligatoire (' + MAX_SUJET + ' caracteres maximum)');
  const texte = String(body.texte == null ? '' : body.texte);
  if (texte.length > MAX_TEXTE) return refus(res, 400, 'texte_trop_long', 'Message trop long (' + MAX_TEXTE + ' caracteres maximum)');
  const brutes = body.pieces == null ? [] : body.pieces;
  if (!Array.isArray(brutes)) return refus(res, 400, 'piece_invalide', 'pieces doit etre une liste');
  if (brutes.length > MAX_PIECES) return refus(res, 400, 'trop_de_pieces', MAX_PIECES + ' pieces jointes maximum');
  const pieces = [];
  for (let i = 0; i < brutes.length; i++) {
    const p = brutes[i] || {};
    const type = String(p.type || '');
    if (!Object.prototype.hasOwnProperty.call(TYPES, type)) return refus(res, 400, 'type_interdit', 'Piece ' + (i + 1) + ' : type non autorise (PDF, CSV, texte ou ZIP)');
    const data = b64Propre(p.b64);
    if (!data || !RE_B64.test(data)) return refus(res, 400, 'piece_invalide', 'Piece ' + (i + 1) + ' illisible (base64 attendu)');
    if (type === 'application/pdf' && !estPdf(data)) return refus(res, 400, 'piece_invalide', 'Piece ' + (i + 1) + ' : ce n\'est pas un PDF');
    pieces.push({ type: type, data: data, nom: nomPropre(p.nom, i, TYPES[type]) });
  }
  if (!texte.trim() && !pieces.length) return refus(res, 400, 'vide', 'Le message est vide');
  const coffreBrut = body.coffre == null ? [] : body.coffre;
  if (!Array.isArray(coffreBrut)) return refus(res, 400, 'coffre_invalide', 'coffre doit etre une liste');
  if (coffreBrut.length && categorie !== 'fin_contrat') return refus(res, 400, 'coffre_interdit', 'Depot au Coffre RH reserve a la fin de contrat');
  if (coffreBrut.length > MAX_PIECES) return refus(res, 400, 'coffre_invalide', MAX_PIECES + ' documents maximum pour le Coffre');
  const coffre = [];
  for (let j = 0; j < coffreBrut.length; j++) {
    const c = coffreBrut[j] || {};
    const data = b64Propre(c.b64);
    if (!data || !RE_B64.test(data) || !estPdf(data)) return refus(res, 400, 'coffre_invalide', 'Document Coffre ' + (j + 1) + ' : PDF illisible');
    coffre.push({ nom: nomPropre(c.nom, j, 'pdf'), b64: data, titre: String(c.titre || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120), aSigner: c.aSigner === true });
  }

  // 2. Destinataire impose (pas de relais : une seule adresse, controlee ici)
  let fiche = null;
  const toMin = to.toLowerCase();
  try {
    if (categorie === 'compta') {
      if (toMin !== compta) return refus(res, 400, 'adresse_refusee', 'Les envois comptables partent uniquement a ' + compta);
    } else {
      const code = String(body.personnelCode || '').trim();
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) return refus(res, 400, 'personnel_invalide', 'personnelCode obligatoire');
      const personnel = await lirePersonnel(moi.auth);
      if (!personnel || !personnel.length) return refus(res, 503, 'personnel_illisible', 'Fiches du personnel illisibles : reessaie dans un instant');
      fiche = personnel.filter((p) => p && String(p.code || '') === code)[0] || null;
      if (!fiche) return refus(res, 400, 'fiche_introuvable', 'Aucune fiche Personnel avec le code ' + code);
      const emailFiche = String(fiche.email || '').trim().toLowerCase();
      if (!emailFiche) return refus(res, 400, 'adresse_refusee', 'La fiche Personnel de ce salarie n\'a pas d\'email');
      if (toMin !== emailFiche) return refus(res, 400, 'adresse_refusee', 'Le destinataire doit etre l\'email de la fiche Personnel du salarie');
      const machines = await boitesMachines();
      if (adresseRefusee(emailFiche, machines, personnel)) return refus(res, 400, 'adresse_refusee', 'Adresse refusee : boite de machine ou adresse partagee (renseigne l\'email personnel du salarie sur sa fiche)');
    }
  } catch (e) { return refus(res, 503, 'indisponible', 'Verification du destinataire impossible, reessaie dans un instant'); }

  // 3. Quota du jour
  const n = await envoisDuJour().catch(() => null);
  if (n === null) return refus(res, 503, 'quota_illisible', 'Compteur d\'envois illisible, reessaie dans un instant');
  if (n >= QUOTA_JOUR) return refus(res, 429, 'quota', 'Limite de ' + QUOTA_JOUR + ' emails de paie par 24 h atteinte');

  // 4. Droit d'envoi de la boite expeditrice
  let jeton;
  try { jeton = await jetonGoogle(expediteur, [SCOPE_ENVOI]); }
  catch (e) {
    if (e.code === 'invalid_grant' || e.code === 'unauthorized_client' || e.code === 'access_denied')
      return refus(res, 409, 'expediteur_indisponible', 'La boite ' + expediteur + ' n\'existe pas ou ne peut pas envoyer : creer la boite dans Google Workspace (Admin > Utilisateurs) puis reessayer');
    if (/^cle_/.test(String(e.etape || ''))) return refus(res, 500, 'config', 'Cle Google absente ou illisible (GOOGLE_SA_KEY)');
    return refus(res, 502, 'google', 'Connexion Google impossible : ' + e.message);
  }

  // 5. Envoi (MIME construit ici, un seul destinataire, aucun Cc/Bcc)
  const mime = construireMime({ de: expediteur, nomExpediteur: NOM_EXPEDITEUR, a: [to], cc: [], objet: sujet, texte: texte, photos: pieces });
  let r, d;
  try {
    r = await fetch(GMAIL_ENVOI, { method: 'POST', headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'message/rfc822' }, body: mime });
    d = await r.json().catch(() => ({}));
  } catch (e) { return refus(res, 502, 'google', 'Envoi impossible : ' + e.message); }
  if (!r.ok) return refus(res, 502, 'google', 'Envoi refuse par Google : ' + ((d.error && d.error.message) || ('HTTP ' + r.status)));
  const messageId = d.id || null;

  // 6. Trace (jamais le contenu ni les montants)
  await tracer(moi.email, {
    categorie: categorie, periode: periode, personnelCode: fiche ? String(fiche.code) : (body.personnelCode ? String(body.personnelCode).slice(0, 40) : null),
    destinataire: to, pieces: pieces.map((p) => p.nom), coffre: coffre.map((c) => c.nom), messageId: messageId, expediteur: expediteur
  });

  // 7. Coffre-fort RH (l'email est parti : un echec est seulement signale)
  const resultatsCoffre = [];
  for (let k = 0; k < coffre.length; k++) {
    try { const id = await deposerCoffre(coffre[k], fiche, moi.email, periode); resultatsCoffre.push({ nom: coffre[k].nom, ok: true, id: id }); }
    catch (e) { resultatsCoffre.push({ nom: coffre[k].nom, ok: false, message: String(e.message || e).slice(0, 200) }); }
  }
  return res.status(200).json({ ok: true, messageId: messageId, coffre: resultatsCoffre });
};
