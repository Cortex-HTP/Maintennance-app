// =====================================================================
// /api/lire-facture - Lecture d'une facture fournisseur par Claude
// =====================================================================
// Appelee par l'APP Compta (autre domaine -> CORS) apres depot du fichier
// dans le bucket Storage "factures-fournisseurs".
//
// POST { facture_id: number, fournisseurs?: string[] }
//   -> lit factures_compta (fichier_path), telecharge le fichier (service
//      role), l'envoie a Claude (PDF = bloc document, image = bloc image),
//      recoit un JSON structure, ecrit le resultat dans factures_compta
//      (ia_lecture + champs pre-remplis) et le renvoie.
//
// Securite : session Supabase obligatoire (compte app_users actif, comme
// le reste de l'admin) ; la facture est relue cote serveur (on ne fait
// jamais confiance a un chemin envoye par le navigateur).
// Variables Vercel (deja presentes sur maintennance-app) :
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY
// =====================================================================
const { identiteAdmin, urlSupabase } = require('./_identite');

const MODELE = 'claude-opus-5-5';
const TAILLE_MAX = 20 * 1024 * 1024;        // PDF : 20 Mo (limite API : 32 Mo par requete)
const TAILLE_MAX_IMAGE = 3.7 * 1024 * 1024; // image : 5 Mo max une fois en base64 (l'APP Compta compresse les photos avant envoi)
const DELAI_IA_MS = 50000;                  // Vercel coupe a 60 s : on abandonne avant pour pouvoir marquer « erreur »
const TAUX_TGC = [0, 3, 6, 11, 22];

function origineAutorisee(o) {
  // Domaine exact de l'APP Compta (comptabilite.vercel.app = app d'un tiers)
  return o === 'https://comptabilite-wallislabel.vercel.app' ||
    /^https:\/\/maintennance-app[a-z0-9-]*\.vercel\.app$/.test(o) ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['est_facture', 'est_avoir', 'fournisseur_nom', 'fournisseur_connu', 'ridet', 'numero_facture',
    'date_facture', 'date_echeance', 'devise', 'lignes', 'total_ht', 'tgc', 'total_tgc', 'total_ttc', 'remarque'],
  properties: {
    est_facture: { type: 'boolean', description: 'true si le document est une facture ou un avoir (pas un devis, bon de livraison, relance ou releve)' },
    est_avoir: { type: 'boolean' },
    fournisseur_nom: { type: 'string', description: "Raison sociale de l'emetteur telle qu'imprimee" },
    fournisseur_connu: { type: ['string', 'null'], description: 'Nom EXACT pris dans la liste des fournisseurs connus si c\'est le meme fournisseur, sinon null' },
    ridet: { type: ['string', 'null'] },
    numero_facture: { type: ['string', 'null'] },
    date_facture: { type: ['string', 'null'], description: 'AAAA-MM-JJ' },
    date_echeance: { type: ['string', 'null'], description: 'AAAA-MM-JJ' },
    devise: { type: 'string', description: 'XPF sauf mention contraire' },
    lignes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['designation', 'quantite', 'prix_unitaire_ht', 'montant_ht'],
        properties: {
          designation: { type: 'string' },
          quantite: { type: ['number', 'null'] },
          prix_unitaire_ht: { type: ['number', 'null'] },
          montant_ht: { type: ['number', 'null'] }
        }
      }
    },
    total_ht: { type: ['number', 'null'] },
    tgc: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['taux', 'base_ht', 'montant'],
        properties: {
          taux: { type: 'number', description: 'en %, ex. 11' },
          base_ht: { type: ['number', 'null'] },
          montant: { type: ['number', 'null'] }
        }
      }
    },
    total_tgc: { type: ['number', 'null'] },
    total_ttc: { type: ['number', 'null'], description: 'Net a payer TTC tel qu\'imprime' },
    remarque: { type: ['string', 'null'], description: 'Doute de lecture ou point a verifier, sinon null' }
  }
};

function consigne(fournisseurs) {
  const liste = (fournisseurs || []).slice(0, 400).join(' | ');
  return 'Tu lis une facture fournisseur recue par Wallis-Label SARL (forage, Nouvelle-Caledonie). ' +
    'Montants en francs CFP (XPF), sans decimales. TGC = taxe generale sur la consommation (taux NC : 0, 3, 6, 11, 22 %). ' +
    'Recopie les valeurs IMPRIMEES, ne recalcule pas et n\'invente rien : si une valeur est illisible ou absente, mets null. ' +
    'Pour un avoir, garde les montants positifs et mets est_avoir a true. Dates au format AAAA-MM-JJ (les dates imprimees sont en jour/mois/annee). ' +
    'fournisseur_connu : si l\'emetteur correspond a un nom de la liste ci-dessous (meme entreprise, ecriture differente), recopie ce nom exactement ; sinon null.\n' +
    'Fournisseurs connus : ' + (liste || '(aucun)');
}

function nombre(v) { return typeof v === 'number' && isFinite(v) ? Math.round(v) : null; }

// Date calendaire REELLE (2026-02-30 refusee : Postgres rejetterait tout le PATCH)
function dateOk(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const a = +d.slice(0, 4), m = +d.slice(5, 7), j = +d.slice(8, 10);
  const x = new Date(Date.UTC(a, m - 1, j));
  return a >= 2000 && a <= 2100 && x.getUTCMonth() === m - 1 && x.getUTCDate() === j ? d : null;
}

// Seuls les fichiers deposes par l'app (prefixe factures/) : pas de « .. »
// qui ferait sortir du bucket avec la cle de service.
function cheminOk(p) {
  const s = String(p || '');
  return /^factures\/[^\\]+$/.test(s) && s.split('/').every(function (seg) { return seg && seg !== '.' && seg !== '..'; });
}

async function appelClaude(cle, bloc, fournisseurs, avecRepli, signal) {
  const corps = {
    model: MODELE,
    max_tokens: 16000,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: [bloc, { type: 'text', text: consigne(fournisseurs) }] }]
  };
  const entetes = { 'Content-Type': 'application/json', 'x-api-key': cle, 'anthropic-version': '2023-06-01' };
  if (avecRepli) {
    // Repli serveur si le modele refuse (politique de securite) : meme requete
    // relancee sur un autre modele, dans le meme appel.
    corps.fallbacks = 'default';
    entetes['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }
  return fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: entetes, body: JSON.stringify(corps), signal: signal });
}

module.exports = async function handler(req, res) {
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
  const id = parseInt(body.facture_id, 10);
  if (!id || id < 1) return res.status(400).json({ error: 'facture_id manquant' });
  const fournisseurs = Array.isArray(body.fournisseurs)
    ? body.fournisseurs.filter(function (s) { return typeof s === 'string' && s.length < 120; })
    : [];

  const H = { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE };
  // Jamais sur une facture deja comptabilisee (elle a pu etre validee pendant
  // la lecture) : filtre ecriture_piece=is.null, et on verifie qu'une ligne a bouge.
  async function patch(champs) {
    const r = await fetch(URL_SB + '/rest/v1/factures_compta?id=eq.' + id + '&ecriture_piece=is.null', {
      method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=representation' }, H), body: JSON.stringify(champs)
    });
    if (!r.ok) return false;
    const lignes = await r.json().catch(function () { return []; });
    return Array.isArray(lignes) && lignes.length > 0;
  }

  const debut = Date.now();
  try {
    const fr = await fetch(URL_SB + '/rest/v1/factures_compta?id=eq.' + id + '&select=id,fichier_path,nom_fichier,ecriture_piece', { headers: H });
    const rows = await fr.json().catch(function () { return []; });
    const f = Array.isArray(rows) ? rows[0] : null;
    if (!f) return res.status(404).json({ error: 'Facture introuvable' });
    if (f.ecriture_piece) return res.status(409).json({ error: 'Facture deja comptabilisee : relecture inutile' });
    if (!f.fichier_path) return res.status(400).json({ error: 'Aucun fichier joint a cette facture' });
    if (!cheminOk(f.fichier_path)) { await patch({ ia_statut: 'erreur' }); return res.status(400).json({ error: 'Chemin de fichier non autorise' }); }

    await patch({ ia_statut: 'en_cours' });

    const chemin = String(f.fichier_path).split('/').map(encodeURIComponent).join('/');
    const fic = await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin, { headers: H });
    if (!fic.ok) { await patch({ ia_statut: 'erreur' }); return res.status(502).json({ error: 'Fichier introuvable dans le stockage' }); }
    const buf = Buffer.from(await fic.arrayBuffer());
    if (buf.length > TAILLE_MAX) { await patch({ ia_statut: 'erreur' }); return res.status(413).json({ error: 'Fichier trop lourd (20 Mo max)' }); }

    // Type reel par signature (pas par extension ni par en-tete)
    let bloc = null;
    const b64 = buf.toString('base64');
    if (buf.slice(0, 4).toString('latin1') === '%PDF') bloc = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } };
    else if (buf[0] === 0xFF && buf[1] === 0xD8) bloc = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } };
    else if (buf.slice(1, 4).toString('latin1') === 'PNG') bloc = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } };
    else if (buf.slice(8, 12).toString('latin1') === 'WEBP') bloc = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: b64 } };
    if (!bloc) { await patch({ ia_statut: 'erreur' }); return res.status(415).json({ error: 'Format non lu (PDF, JPEG, PNG ou WEBP)' }); }
    if (bloc.type === 'image' && buf.length > TAILLE_MAX_IMAGE) { await patch({ ia_statut: 'erreur' }); return res.status(413).json({ error: 'Photo trop lourde (3,7 Mo max) : redeposer depuis l\'app (compression auto)' }); }

    // Delai global : au-dela, abandon propre (statut « erreur », pas « en_cours » fige)
    const ctrl = new AbortController();
    const minuteur = setTimeout(function () { ctrl.abort(); }, Math.max(5000, DELAI_IA_MS - (Date.now() - debut)));
    let rep;
    try {
      rep = await appelClaude(CLE, bloc, fournisseurs, true, ctrl.signal);
    } catch (e) {
      clearTimeout(minuteur);
      await patch({ ia_statut: 'erreur' });
      return res.status(504).json({ error: ctrl.signal.aborted ? 'Lecture IA trop longue : cliquer « Relire »' : 'Lecture IA injoignable' });
    }
    if (rep.status === 400) {
      // Repli serveur non accepte avec ce format de sortie : on relance sans.
      const txt = await rep.text();
      if (/fallback/i.test(txt)) {
        try { rep = await appelClaude(CLE, bloc, fournisseurs, false, ctrl.signal); }
        catch (e) { clearTimeout(minuteur); await patch({ ia_statut: 'erreur' }); return res.status(504).json({ error: 'Lecture IA trop longue : cliquer « Relire »' }); }
      }
      else { await patch({ ia_statut: 'erreur' }); return res.status(502).json({ error: 'Lecture IA refusee', detail: txt.slice(0, 300) }); }
    }
    if (!rep.ok) {
      const txt = await rep.text();
      await patch({ ia_statut: 'erreur' });
      return res.status(502).json({ error: 'Lecture IA indisponible', detail: txt.slice(0, 300) });
    }
    const data = await rep.json();
    clearTimeout(minuteur);
    if (data.stop_reason === 'refusal') { await patch({ ia_statut: 'erreur' }); return res.status(422).json({ error: 'Document refuse par l\'IA' }); }
    if (data.stop_reason === 'max_tokens') { await patch({ ia_statut: 'erreur' }); return res.status(422).json({ error: 'Facture trop longue pour une lecture complete' }); }
    const texte = (data.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    let lu;
    try { lu = JSON.parse(texte); } catch (e) { await patch({ ia_statut: 'erreur' }); return res.status(502).json({ error: 'Reponse IA illisible' }); }

    // Normalisation + champs pre-remplis (la comptable verifie a l'ecran)
    const ttc = nombre(lu.total_ttc), ht = nombre(lu.total_ht), tgc = nombre(lu.total_tgc);
    // Avoir => montants TOUJOURS negatifs, meme si l'IA les a deja lus negatifs
    const signe = function (v) { return v == null ? 0 : (lu.est_avoir ? -Math.abs(v) : v); };
    const tauxPrincipal = Array.isArray(lu.tgc) && lu.tgc.length ? lu.tgc.slice().sort(function (a, b) { return (b.montant || 0) - (a.montant || 0); })[0].taux : null;
    const lecture = Object.assign({}, lu, { modele: data.model || MODELE, lu_par: qui.email });
    const champs = {
      ia_statut: 'ok',
      ia_lecture: lecture,
      ia_lu_le: new Date().toISOString(),
      fournisseur_nom: (lu.fournisseur_connu || lu.fournisseur_nom || '').slice(0, 120) || null,
      reference: lu.numero_facture ? String(lu.numero_facture).slice(0, 60) : null,
      date_facture: dateOk(lu.date_facture),
      echeance: dateOk(lu.date_echeance),
      ht: signe(ht),
      tva: signe(tgc),
      ttc: signe(ttc),
      tgc_taux: TAUX_TGC.indexOf(tauxPrincipal) >= 0 ? tauxPrincipal : null,
      libelle: Array.isArray(lu.lignes) ? lu.lignes.slice(0, 3).map(function (l) { return l.designation; }).join(', ').slice(0, 200) : null
    };
    if (!(await patch(champs))) {
      await patch({ ia_statut: 'erreur' });
      return res.status(409).json({ error: 'Lecture faite mais non enregistree (facture comptabilisee entre-temps, ou champ refuse)' });
    }
    return res.status(200).json({ ok: true, facture_id: id, lecture: lecture, champs: champs });
  } catch (e) {
    await patch({ ia_statut: 'erreur' }).catch(function () {});
    return res.status(500).json({ error: 'Erreur interne', detail: (e && e.message) || String(e) });
  }
};
