// =====================================================================
// Lecture d'une facture fournisseur par Claude (partage par
// /api/lire-facture = depot manuel et /api/factures-mail = boites mail)
// =====================================================================
const MODELE = 'claude-opus-5-5';
const TAILLE_MAX = 20 * 1024 * 1024;        // PDF : 20 Mo (limite API : 32 Mo par requete)
const TAILLE_MAX_IMAGE = 3.7 * 1024 * 1024; // image : 5 Mo max une fois en base64
const TAUX_TGC = [0, 3, 6, 11, 22];

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['type_document', 'manuscrite', 'est_facture', 'est_avoir', 'emetteur_est_wallis', 'destinataire_nom', 'destinataire_ridet', 'destinataire_est_wallis',
    'fournisseur_nom', 'fournisseur_connu', 'ridet', 'numero_facture',
    'date_facture', 'date_echeance', 'devise', 'lignes', 'total_ht', 'tgc', 'total_tgc', 'total_ttc', 'remarque'],
  properties: {
    type_document: { type: 'string', enum: ['facture', 'avoir', 'assurance', 'releve_facture', 'releve_compte', 'devis', 'autre'],
      description: 'assurance = avis d\'echeance / appel de cotisation / quittance de prime ; releve_facture = releve qui VAUT facture (consommation, carte carburant, telephone : montant a payer, sans facture separee) ; releve_compte = recapitulatif de factures envoyees a part' },
    manuscrite: { type: 'boolean', description: 'true si la facture est ecrite a la main (carnet a souche)' },
    est_facture: { type: 'boolean', description: 'true pour une facture, un avoir, un document d\'assurance a payer (avis d\'echeance, appel de cotisation, quittance) ou un releve qui vaut facture ; false pour un releve de compte recapitulatif, un devis, bon de livraison, bon de commande, relance, publicite, ticket non nominatif' },
    est_avoir: { type: 'boolean' },
    emetteur_est_wallis: { type: 'boolean', description: 'true si la facture est EMISE par Wallis-Label (facture client), false si elle est recue d\'un fournisseur' },
    destinataire_nom: { type: ['string', 'null'], description: 'Client facture (bloc « facture a » / « client » / « doit »), tel qu\'imprime' },
    destinataire_ridet: { type: ['string', 'null'] },
    destinataire_est_wallis: { type: 'string', enum: ['oui', 'non', 'illisible'], description: 'oui si le client facture est la societe Wallis-Label (WALLIS LABEL SARL, W. LABEL...), non si c\'est une autre societe ou un particulier (meme un salarie de Wallis-Label en son nom propre), illisible si aucun client n\'apparait' },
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
    remarque: { type: ['string', 'null'], description: 'Doute de lecture ou point a verifier, sinon null' },
    pages: { type: 'array', items: { type: 'integer' }, description: 'Pages du fichier occupees par cette facture (1 = premiere page)' }
  }
};
SCHEMA.required.push('pages');

// Un fichier peut contenir PLUSIEURS factures : une entree par facture
const SCHEMA_DOC = {
  type: 'object',
  additionalProperties: false,
  required: ['factures'],
  properties: { factures: { type: 'array', items: SCHEMA } }
};

function consigne(fournisseurs) {
  const liste = (fournisseurs || []).slice(0, 400).join(' | ');
  return 'Tu lis un document recu par Wallis-Label SARL (forage, Nouvelle-Caledonie). ' +
    'Montants en francs CFP (XPF), sans decimales. TGC = taxe generale sur la consommation (taux NC : 0, 3, 6, 11, 22 %). ' +
    'Recopie les valeurs IMPRIMEES, ne recalcule pas et n\'invente rien : si une valeur est illisible ou absente, mets null. ' +
    'Pour un avoir, garde les montants positifs et mets est_avoir a true. Dates au format AAAA-MM-JJ (les dates imprimees sont en jour/mois/annee). ' +
    'Indique a qui la facture est adressee (destinataire) : seule une facture adressee a la societe Wallis-Label est destinee a sa comptabilite. ' +
    'Un fichier peut contenir PLUSIEURS factures (numeros differents, souvent une par page) : mets une entree par facture dans « factures », avec ses pages. ' +
    'Une facture sur plusieurs pages = une seule entree. Les assurances empilent souvent plusieurs avis d\'echeance (un par contrat ou vehicule) dans un meme fichier : une entree par avis, chacun est a payer (est_facture true, type assurance). ' +
    'Pour un avis d\'echeance d\'assurance : numero_facture = n° de contrat suivi d\'un tiret et de l\'annee de debut de la periode assuree (ex. NC100019208AUT-2027) ; ' +
    'date_facture et date_echeance = date d\'echeance (debut de la periode) quand aucune date d\'emission n\'est imprimee ; total_ttc = « a payer TTC » ; ' +
    'les taxes d\'assurance (taxes, FGAT, FGTI) ne sont PAS de la TGC : tgc vide, total_tgc 0, total_ht = total_ttc ; ' +
    'une ligne par avis : type de contrat, vehicule ou bien assure, immatriculation, periode. ' +
    'FACTURE ECRITE A LA MAIN (carnet a souche d\'un artisan ou d\'un particulier) : c\'est une vraie facture (est_facture true, manuscrite true). ' +
    'Le fournisseur est le nom ecrit a la main en haut (personne ou entreprise, avec sa commune), PAS le nom de l\'imprimeur du carnet ; le numero est celui de la case « N° » ; ' +
    'le destinataire est dans la case « adresse de facturation ». Lis chaque ligne (designation, quantite x prix = montant). ' +
    'Pour le total, croise trois sources : la case total, la somme ecrite en toutes lettres (« arretee a la somme de... ») et l\'addition des lignes ; ' +
    'retiens le montant sur lequel au moins deux sources s\'accordent, et signale dans remarque tout chiffre douteux ou toute source qui differe. ' +
    'Cases HT et TVA vides ou barrees : pas de TGC (tgc vide, total_tgc 0, total_ht = total_ttc). Un chiffre vraiment illisible reste null : ne devine pas.\n' +
    'fournisseur_connu : si « ASSURANCES » est dans la liste des fournisseurs connus, mets-le pour tout document d\'assurance (assureur ou courtier). ' +
    'Un releve qui VAUT facture (consommation, carte carburant, telephone : montant a payer, pas de facture separee) est une facture. ' +
    'Un releve de compte qui recapitule des factures envoyees a part n\'est PAS une facture (une seule entree, est_facture false, type releve_compte) : le compter ferait un doublon. ' +
    'Document qui n\'est pas une facture : une seule entree avec est_facture false. Lignes : les 15 principales au plus par facture.\n' +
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

function erreurLecture(message, statut) { const e = new Error(message); e.statut = statut; return e; }

// Type reel par signature (pas par extension ni par en-tete). null = format non lu.
function blocDepuisBuffer(buf) {
  const b64 = buf.toString('base64');
  if (buf.slice(0, 4).toString('latin1') === '%PDF') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } };
  if (buf[0] === 0xFF && buf[1] === 0xD8) return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } };
  if (buf.slice(1, 4).toString('latin1') === 'PNG') return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } };
  if (buf.slice(8, 12).toString('latin1') === 'WEBP') return { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: b64 } };
  return null;
}

// Controle taille + format ; renvoie le bloc ou leve une erreur avec .statut
function preparerBloc(buf) {
  if (buf.length > TAILLE_MAX) throw erreurLecture('Fichier trop lourd (20 Mo max)', 413);
  const bloc = blocDepuisBuffer(buf);
  if (!bloc) throw erreurLecture('Format non lu (PDF, JPEG, PNG ou WEBP)', 415);
  if (bloc.type === 'image' && buf.length > TAILLE_MAX_IMAGE) throw erreurLecture('Photo trop lourde (3,7 Mo max) : redeposer depuis l\'app (compression auto)', 413);
  return bloc;
}

async function appelClaude(cle, bloc, fournisseurs, avecRepli, signal) {
  const corps = {
    model: MODELE,
    max_tokens: 16000,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA_DOC } },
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

// Lecture complete. delaiMs : abandon au-dela (statut 504). Renvoie { lu, modele }.
async function lireAvecClaude(cle, bloc, fournisseurs, delaiMs) {
  const ctrl = new AbortController();
  const minuteur = setTimeout(function () { ctrl.abort(); }, Math.max(5000, delaiMs));
  try {
    let rep;
    try { rep = await appelClaude(cle, bloc, fournisseurs, true, ctrl.signal); }
    catch (e) { throw erreurLecture(ctrl.signal.aborted ? 'Lecture IA trop longue : cliquer « Relire »' : 'Lecture IA injoignable', 504); }
    if (rep.status === 400) {
      // Repli serveur non accepte avec ce format de sortie : on relance sans.
      const txt = await rep.text();
      // 400 = document refuse (PDF protege, trop de pages, corrompu) : DEFINITIF,
      // jamais relu (422), contrairement a une panne passagere (502/504)
      if (!/fallback/i.test(txt)) throw erreurLecture('Document non lisible par l\'IA : ' + txt.slice(0, 200), 422);
      try { rep = await appelClaude(cle, bloc, fournisseurs, false, ctrl.signal); }
      catch (e) { throw erreurLecture('Lecture IA trop longue : cliquer « Relire »', 504); }
    }
    if (!rep.ok) { const txt = await rep.text(); throw erreurLecture('Lecture IA indisponible : ' + txt.slice(0, 200), 502); }
    let data;
    try { data = await rep.json(); } catch (e) { throw erreurLecture(ctrl.signal.aborted ? 'Lecture IA trop longue : cliquer « Relire »' : 'Reponse IA illisible', ctrl.signal.aborted ? 504 : 502); }
    if (data.stop_reason === 'refusal') throw erreurLecture('Document refuse par l\'IA', 422);
    if (data.stop_reason === 'max_tokens') throw erreurLecture('Facture trop longue pour une lecture complete', 422);
    const texte = (data.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
    let doc;
    try { doc = JSON.parse(texte); } catch (e) { throw erreurLecture('Reponse IA illisible', 502); }
    const liste = doc && Array.isArray(doc.factures) ? doc.factures.filter(function (x) { return x && typeof x === 'object'; }) : [];
    if (!liste.length) throw erreurLecture('Reponse IA vide', 502);
    // lu = 1re facture (compatibilite), liste = toutes les factures du fichier
    return { lu: liste[0], liste: liste, modele: data.model || MODELE };
  } finally { clearTimeout(minuteur); }
}

// Champs pre-remplis de factures_compta (la comptable verifie a l'ecran)
// partie (optionnel) : { n, total } quand le fichier contient plusieurs factures
function champsDepuisLecture(lu, modele, luPar, partie) {
  const ttc = nombre(lu.total_ttc);
  // Assurance : pas de TGC (taxes d'assurance incluses) -> HT = TTC, TGC = 0
  const assur = lu.type_document === 'assurance';
  const tgc = assur ? 0 : nombre(lu.total_tgc);
  // HT absent (facture a la main, ticket) mais TTC lu : HT = TTC - TGC
  let ht = assur && ttc != null ? ttc : nombre(lu.total_ht);
  if (ht == null && ttc != null) ht = ttc - (tgc || 0);
  // Pas de TGC : le HT est le TTC (regle Tom 2026-12-07). Un HT LU different du TTC
  // n'est pas ecrase : l'APP Compta bloque la facture pour verification.
  // Avoir => montants TOUJOURS negatifs, meme si l'IA les a deja lus negatifs
  const signe = function (v) { return v == null ? 0 : (lu.est_avoir ? -Math.abs(v) : v); };
  const tauxPrincipal = Array.isArray(lu.tgc) && lu.tgc.length ? lu.tgc.slice().sort(function (a, b) { return (b.montant || 0) - (a.montant || 0); })[0].taux : null;
  const lecture = Object.assign({}, lu, { modele: modele, lu_par: luPar });
  if (partie && partie.total > 1) {
    const pages = (Array.isArray(lu.pages) ? lu.pages : []).filter(function (p) { return Number.isInteger(p) && p > 0 && p < 1000; });
    // decoupe = true : la facture a SON fichier (ses pages seulement)
    lecture.partie = { n: partie.n, total: partie.total, pages: pages, decoupe: !!partie.decoupe };
    // La decoupe a ete tentee (reussie ou non) : l'APP Compta ne relance pas la relecture en boucle
    lecture.decoupe_essayee = true;
  }
  return {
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
    tgc_taux: assur ? 0 : (TAUX_TGC.indexOf(tauxPrincipal) >= 0 ? tauxPrincipal : null),
    libelle: Array.isArray(lu.lignes) ? lu.lignes.slice(0, 3).map(function (l) { return l.designation; }).join(', ').slice(0, 200) : null
  };
}

// Decoupe d'un PDF a plusieurs factures : un PDF par facture, avec SES pages.
// liste = factures lues (champ pages). Renvoie un tableau de Buffer (meme ordre)
// ou null si la decoupe n'est pas sure (pas un PDF, pages absentes, hors
// fichier ou partagees entre deux factures) : on garde alors le fichier entier.
async function decouperPdf(buf, liste) {
  try {
    if (!Array.isArray(liste) || liste.length < 2 || buf.slice(0, 4).toString('latin1') !== '%PDF') return null;
    const { PDFDocument } = require('pdf-lib');
    const src = await PDFDocument.load(buf, { ignoreEncryption: true });
    const nb = src.getPageCount(), vues = {};
    const plans = [];
    for (let i = 0; i < liste.length; i++) {
      const pages = Array.isArray(liste[i].pages) ? liste[i].pages.slice() : [];
      if (!pages.length) return null;
      for (let k = 0; k < pages.length; k++) {
        const p = pages[k];
        if (!Number.isInteger(p) || p < 1 || p > nb || vues[p]) return null;
        vues[p] = 1;
      }
      plans.push(pages.sort(function (a, b) { return a - b; }));
    }
    const sorties = [];
    for (let i = 0; i < plans.length; i++) {
      const out = await PDFDocument.create();
      const copies = await out.copyPages(src, plans[i].map(function (p) { return p - 1; }));
      copies.forEach(function (pg) { out.addPage(pg); });
      sorties.push(Buffer.from(await out.save()));
    }
    return sorties;
  } catch (e) { return null; }
}

module.exports = { MODELE, SCHEMA, SCHEMA_DOC, decouperPdf, preparerBloc, lireAvecClaude, champsDepuisLecture, dateOk, erreurLecture };
