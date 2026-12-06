// =====================================================================
// /api/lire-releve - Lecture d'un releve de banque par Claude
// =====================================================================
// Appelee par l'APP Compta (autre domaine -> CORS) apres depot du releve
// dans le bucket Storage "factures-fournisseurs" (prefixe releves/).
//
// POST { releve_id: number, page?: number }
//   -> lit banque_releves (fichier_path), telecharge le fichier (service
//      role), envoie PAGES_PAR_APPEL pages a Claude a partir de `page`,
//      ecrit les mouvements dans banque_lignes et les soldes dans
//      banque_releves, renvoie { page_suivante } (null = releve entier lu).
//   L'app rappelle tant que page_suivante n'est pas null : un releve long
//   tient ainsi dans la limite de 60 s par appel.
//
// Securite : session Supabase obligatoire (compte app_users actif). Un
// releve qui n'est pas au nom de Wallis-Label n'est pas importe.
// Variables Vercel : SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY
// =====================================================================
const { identiteAdmin, urlSupabase } = require('./_identite');
const { MODELE, preparerBloc, dateOk, erreurLecture } = require('./_lecture_facture');

const DELAI_IA_MS = 50000;
const PAGES_PAR_APPEL = 2;

const SCHEMA_RELEVE = {
  type: 'object', additionalProperties: false,
  required: ['est_releve_bancaire', 'banque', 'titulaire', 'titulaire_est_wallis', 'date_debut', 'date_fin', 'solde_debut', 'solde_fin', 'lignes'],
  properties: {
    est_releve_bancaire: { type: 'boolean' },
    banque: { type: ['string', 'null'] },
    titulaire: { type: ['string', 'null'] },
    titulaire_est_wallis: { type: 'string', enum: ['oui', 'non', 'illisible'] },
    date_debut: { type: ['string', 'null'] },
    date_fin: { type: ['string', 'null'] },
    solde_debut: { type: ['number', 'null'] },
    solde_fin: { type: ['number', 'null'] },
    lignes: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['date', 'libelle', 'debit', 'credit'],
        properties: {
          date: { type: ['string', 'null'] },
          libelle: { type: 'string' },
          debit: { type: ['number', 'null'] },
          credit: { type: ['number', 'null'] }
        }
      }
    }
  }
};

function consigne(debut, fin, total) {
  return 'Tu lis un releve de compte bancaire d\'une entreprise de Nouvelle-Caledonie (BCI, Societe Generale...). Montants en francs pacifiques (XPF), sans decimales.\n' +
    (total > 1 ? 'Ce document est un EXTRAIT : pages ' + debut + ' a ' + fin + ' d\'un releve de ' + total + ' pages.\n' : '') +
    'lignes : UNE entree par operation du releve, dans l\'ordre, sans en oublier ni en inventer. ' +
    'libelle : le libelle complet de l\'operation sur une seule ligne (les lignes de detail sous l\'operation sont ajoutees a la suite, separees par un espace). ' +
    'debit : montant si l\'argent SORT du compte (colonne debit), sinon null. credit : montant si l\'argent ENTRE (colonne credit), sinon null. Toujours positifs. ' +
    'date : date de l\'operation au format AAAA-MM-JJ (l\'annee se deduit de la periode du releve).\n' +
    'N\'ajoute PAS dans lignes : ancien solde, solde precedent, nouveau solde, solde intermediaire, total des mouvements, report, a reporter.\n' +
    'solde_debut : l\'ancien solde (solde precedent) s\'il figure sur ces pages, sinon null. solde_fin : le nouveau solde final du releve s\'il figure sur ces pages, sinon null. ' +
    'Un solde crediteur est positif, un solde debiteur est negatif.\n' +
    'date_debut / date_fin : la periode du releve (AAAA-MM-JJ) si elle est ecrite, sinon null. banque : le nom de la banque.\n' +
    'titulaire : le nom du titulaire du compte. titulaire_est_wallis : "oui" si c\'est WALLIS LABEL (ou WALLIS-LABEL SARL), "non" si c\'est quelqu\'un d\'autre, "illisible" si le titulaire n\'apparait pas sur ces pages.\n' +
    'est_releve_bancaire : false si le document n\'est pas un releve de compte bancaire (alors lignes vide).\n' +
    'Un chiffre vraiment illisible reste null : ne devine pas.';
}

function origineAutorisee(o) {
  return o === 'https://comptabilite-wallislabel.vercel.app' ||
    /^https:\/\/maintennance-app[a-z0-9-]*\.vercel\.app$/.test(o) ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);
}

function cheminOk(p) {
  const s = String(p || '');
  return /^releves\/[^\\]+$/.test(s) && s.split('/').every(function (seg) { return seg && seg !== '.' && seg !== '..'; });
}

function entier(v) { return typeof v === 'number' && isFinite(v) ? Math.round(v) : null; }

// Mouvements exploitables d'une lecture : [{ date, libelle, montant }] (montant signe, jamais 0)
function lignesDepuisLecture(lu) {
  const out = [];
  (Array.isArray(lu.lignes) ? lu.lignes : []).forEach(function (x) {
    if (!x || typeof x !== 'object') return;
    const d = Math.abs(entier(x.debit) || 0), c = Math.abs(entier(x.credit) || 0);
    const montant = c - d;
    if (!montant) return;
    out.push({ date: dateOk(x.date), libelle: String(x.libelle || '').replace(/\s+/g, ' ').trim().slice(0, 300), montant: montant });
  });
  return out;
}

// Extrait [debut, fin] (pages comptees a partir de 1) d'un PDF. Renvoie { buf, total }.
async function extrairePages(buf, debut, nb) {
  const { PDFDocument } = require('pdf-lib');
  const src = await PDFDocument.load(buf, { ignoreEncryption: true });
  const total = src.getPageCount();
  if (total <= nb && debut === 1) return { buf: buf, total: total, fin: total };
  const fin = Math.min(total, debut + nb - 1);
  if (debut > total) return { buf: null, total: total, fin: total };
  const dst = await PDFDocument.create();
  const idx = [];
  for (let i = debut; i <= fin; i++) idx.push(i - 1);
  (await dst.copyPages(src, idx)).forEach(function (p) { dst.addPage(p); });
  return { buf: Buffer.from(await dst.save()), total: total, fin: fin };
}

async function lireReleveAvecClaude(cle, bloc, texte, delaiMs) {
  const ctrl = new AbortController();
  const minuteur = setTimeout(function () { ctrl.abort(); }, Math.max(5000, delaiMs));
  try {
    let rep;
    try {
      rep = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': cle, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: MODELE, max_tokens: 16000,
          output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA_RELEVE } },
          messages: [{ role: 'user', content: [bloc, { type: 'text', text: texte }] }]
        })
      });
    } catch (e) { throw erreurLecture(ctrl.signal.aborted ? 'Lecture IA trop longue : relancer la lecture' : 'Lecture IA injoignable', 504); }
    if (rep.status === 400) { const t = await rep.text(); throw erreurLecture('Document non lisible par l\'IA : ' + t.slice(0, 200), 422); }
    if (!rep.ok) { const t = await rep.text(); throw erreurLecture('Lecture IA indisponible : ' + t.slice(0, 200), 502); }
    let data;
    try { data = await rep.json(); } catch (e) { throw erreurLecture(ctrl.signal.aborted ? 'Lecture IA trop longue : relancer la lecture' : 'Reponse IA illisible', ctrl.signal.aborted ? 504 : 502); }
    if (data.stop_reason === 'refusal') throw erreurLecture('Document refuse par l\'IA', 422);
    if (data.stop_reason === 'max_tokens') throw erreurLecture('Pages trop chargees pour une lecture complete', 422);
    const txt = (data.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    let doc;
    try { doc = JSON.parse(txt); } catch (e) { throw erreurLecture('Reponse IA illisible', 502); }
    if (!doc || typeof doc !== 'object') throw erreurLecture('Reponse IA vide', 502);
    return { lu: doc, modele: data.model || MODELE };
  } finally { clearTimeout(minuteur); }
}

async function handler(req, res) {
  const o = String(req.headers.origin || '');
  if (origineAutorisee(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Methode non autorisee' });

  const CLE = process.env.ANTHROPIC_API_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY, URL_SB = urlSupabase();
  if (!CLE || !SERVICE || !URL_SB) return res.status(500).json({ error: 'Configuration serveur incomplete' });

  const qui = await identiteAdmin(req).catch(function () { return null; });
  if (!qui) return res.status(401).json({ error: 'Session invalide' });

  const body = req.body || {};
  const id = parseInt(body.releve_id, 10);
  const page = Math.max(1, parseInt(body.page, 10) || 1);
  if (!id || id < 1) return res.status(400).json({ error: 'releve_id manquant' });

  const H = { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE };
  const JH = Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=representation' }, H);
  async function patch(champs) {
    const r = await fetch(URL_SB + '/rest/v1/banque_releves?id=eq.' + id + '&statut=eq.ouvert', { method: 'PATCH', headers: JH, body: JSON.stringify(champs) });
    return r.ok;
  }
  async function echec(statut, message) {
    await patch({ ia_statut: 'erreur', ia_info: { erreur: message, page: page } }).catch(function () {});
    return res.status(statut).json({ error: message });
  }

  const debutMs = Date.now();
  try {
    const fr = await fetch(URL_SB + '/rest/v1/banque_releves?id=eq.' + id + '&select=*', { headers: H });
    const rows = await fr.json().catch(function () { return []; });
    const r = Array.isArray(rows) ? rows[0] : null;
    if (!r) return res.status(404).json({ error: 'Releve introuvable' });
    if (r.statut !== 'ouvert') return res.status(409).json({ error: 'Releve cloture : relecture impossible' });
    if (!cheminOk(r.fichier_path)) return echec(400, 'Chemin de fichier non autorise');

    const chemin = String(r.fichier_path).split('/').map(encodeURIComponent).join('/');
    const fic = await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin, { headers: H });
    if (!fic.ok) return echec(502, 'Fichier introuvable dans le stockage');
    const buf = Buffer.from(await fic.arrayBuffer());

    // PDF : par tranches de pages. Photo : en une fois.
    const estPdf = buf.slice(0, 4).toString('latin1') === '%PDF';
    let morceau = { buf: buf, total: 1, fin: 1 };
    if (estPdf) {
      try { morceau = await extrairePages(buf, page, PAGES_PAR_APPEL); }
      catch (e) { if (page > 1) return echec(422, 'PDF illisible page ' + page); }
    } else if (page > 1) morceau = { buf: null, total: 1, fin: 1 };
    if (!morceau.buf) { await patch({ ia_statut: 'ok' }); return res.status(200).json({ ok: true, page_suivante: null, pages_total: morceau.total, lignes: 0 }); }

    // Relecture : seules les lignes « a faire » de cette tranche sont remplacees.
    // Les lignes deja rapprochees restent, et ne sont pas recreees en double.
    const rangMin = page * 1000, rangMax = (morceau.fin + 1) * 1000;
    const filtre = 'releve_id=eq.' + id + '&rang=gte.' + rangMin + '&rang=lt.' + rangMax;
    const dj = await fetch(URL_SB + '/rest/v1/banque_lignes?' + filtre + '&etat=eq.rapprochee&select=rang,date_op,libelle,montant', { headers: H });
    const gardees = dj.ok ? await dj.json().catch(function () { return null; }) : null;
    if (!Array.isArray(gardees)) return res.status(502).json({ error: 'Lignes du releve illisibles' });

    await patch({ ia_statut: 'en_cours' });
    let lecture;
    try {
      const bloc = preparerBloc(morceau.buf);
      lecture = await lireReleveAvecClaude(CLE, bloc, consigne(page, morceau.fin, morceau.total), DELAI_IA_MS - (Date.now() - debutMs));
    } catch (e) { return echec(e.statut || 500, e.message); }
    const lu = lecture.lu;

    // Ces deux refus ne valent que pour la 1re page : une page de fin (mentions
    // legales, page blanche) est simplement vide, elle n'annule pas le releve.
    if (page === 1 && lu.est_releve_bancaire === false) return echec(422, 'Ce document n\'est pas un releve de banque');
    // Rien de perso dans l'app : un releve qui n'est pas celui de Wallis-Label n'est pas importe
    if (page === 1 && lu.titulaire_est_wallis === 'non') {
      await fetch(URL_SB + '/rest/v1/banque_lignes?releve_id=eq.' + id + '&etat=eq.a_faire', { method: 'DELETE', headers: H }).catch(function () {});
      // ... et rien n'en reste : ni le fichier, ni la fiche du releve (si rien n'y est rapproche)
      const rp = await fetch(URL_SB + '/rest/v1/banque_lignes?releve_id=eq.' + id + '&etat=eq.rapprochee&select=id&limit=1', { headers: H });
      const encore = rp.ok ? await rp.json().catch(function () { return [1]; }) : [1];
      if (Array.isArray(encore) && !encore.length) {
        await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin, { method: 'DELETE', headers: H }).catch(function () {});
        await fetch(URL_SB + '/rest/v1/banque_releves?id=eq.' + id + '&statut=eq.ouvert', { method: 'DELETE', headers: H }).catch(function () {});
        return res.status(422).json({ error: 'Ce releve n\'est pas au nom de Wallis-Label : il a ete efface, rien n\'a ete importe' });
      }
      return echec(422, 'Ce releve n\'est pas au nom de Wallis-Label : rien n\'a ete importe');
    }

    const lues = page > 1 && lu.est_releve_bancaire === false ? [] : lignesDepuisLecture(lu);
    const ignorees = (Array.isArray(lu.lignes) ? lu.lignes.length : 0) - lues.length;
    // Une ligne deja rapprochee n'est pas recreee (meme date, meme montant, meme libelle : une seule fois chacune)
    const reste = gardees.map(function (g) { return (g.date_op || '') + '|' + Math.round(Number(g.montant)) + '|' + (g.libelle || ''); });
    const lignes = lues.filter(function (l) { const k = reste.indexOf((l.date || '') + '|' + l.montant + '|' + l.libelle); if (k < 0) return true; reste.splice(k, 1); return false; });
    const pris = {}; gardees.forEach(function (g) { pris[g.rang] = 1; });
    let rangLibre = rangMin;
    lignes.forEach(function (l) { while (pris[rangLibre]) rangLibre++; l.rang = rangLibre++; });
    const del = await fetch(URL_SB + '/rest/v1/banque_lignes?' + filtre + '&etat=eq.a_faire', { method: 'DELETE', headers: H });
    if (!del.ok) return echec(500, 'Lignes precedentes non remplacees');
    if (lignes.length) {
      const ins = await fetch(URL_SB + '/rest/v1/banque_lignes', {
        method: 'POST', headers: JH,
        body: JSON.stringify(lignes.map(function (l, i) { return { releve_id: id, rang: l.rang, date_op: l.date, libelle: l.libelle, montant: l.montant }; }))
      });
      if (!ins.ok) { const t = await ins.text(); return echec(500, 'Lignes non enregistrees : ' + t.slice(0, 200)); }
    }

    const suivante = morceau.fin < morceau.total ? morceau.fin + 1 : null;
    const maj = { ia_statut: suivante ? 'en_cours' : 'ok', ia_info: { pages_total: morceau.total, pages_lues: morceau.fin, modele: lecture.modele, lu_par: qui.email,
      // Lignes au montant illisible, non importees (l'ecart de solde le signalera)
      lignes_ignorees: (page > 1 && r.ia_info && r.ia_info.lignes_ignorees ? r.ia_info.lignes_ignorees : 0) + Math.max(0, ignorees) } };
    const sd = entier(lu.solde_debut), sf = entier(lu.solde_fin);
    // Ancien solde : celui de la 1re page qui le donne. Nouveau solde : le dernier lu.
    if (sd != null && (page === 1 || r.solde_debut == null)) maj.solde_debut = sd;
    if (sf != null) maj.solde_fin = sf;
    if (dateOk(lu.date_debut) && (page === 1 || !r.date_debut)) maj.date_debut = dateOk(lu.date_debut);
    if (dateOk(lu.date_fin)) maj.date_fin = dateOk(lu.date_fin);
    if (lu.banque && !r.banque) maj.banque = String(lu.banque).slice(0, 80);
    await patch(maj);

    return res.status(200).json({ ok: true, page_suivante: suivante, pages_total: morceau.total, pages_lues: morceau.fin, lignes: lignes.length });
  } catch (e) {
    await patch({ ia_statut: 'erreur', ia_info: { erreur: 'Erreur interne', page: page } }).catch(function () {});
    return res.status(500).json({ error: 'Erreur interne', detail: (e && e.message) || String(e) });
  }
}

module.exports = handler;
module.exports.lignesDepuisLecture = lignesDepuisLecture;
module.exports.extrairePages = extrairePages;
module.exports.SCHEMA_RELEVE = SCHEMA_RELEVE;
