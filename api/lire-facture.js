// =====================================================================
// /api/lire-facture - Lecture d'une facture fournisseur par Claude
// =====================================================================
// Appelee par l'APP Compta (autre domaine -> CORS) apres depot du fichier
// dans le bucket Storage "factures-fournisseurs".
//
// POST { facture_id: number, fournisseurs?: string[] }
//   -> lit factures_compta (fichier_path), telecharge le fichier (service
//      role), l'envoie a Claude (_lecture_facture.js), ecrit le resultat dans
//      factures_compta (ia_lecture + champs pre-remplis) et le renvoie.
//
// Securite : session Supabase obligatoire (compte app_users actif, comme
// le reste de l'admin) ; la facture est relue cote serveur (on ne fait
// jamais confiance a un chemin envoye par le navigateur).
// Variables Vercel (deja presentes sur maintennance-app) :
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY
// =====================================================================
const { identiteAdmin, urlSupabase } = require('./_identite');
const { preparerBloc, lireAvecClaude, champsDepuisLecture, decouperPdf } = require('./_lecture_facture');

const DELAI_IA_MS = 50000; // Vercel coupe a 60 s : on abandonne avant pour pouvoir marquer « erreur »

function origineAutorisee(o) {
  // Domaine exact de l'APP Compta (comptabilite.vercel.app = app d'un tiers)
  return o === 'https://comptabilite-wallislabel.vercel.app' ||
    /^https:\/\/maintennance-app[a-z0-9-]*\.vercel\.app$/.test(o) ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);
}

// Seuls les fichiers deposes par l'app (prefixe factures/) : pas de « .. »
// qui ferait sortir du bucket avec la cle de service.
function cheminOk(p) {
  const s = String(p || '');
  return /^factures\/[^\\]+$/.test(s) && s.split('/').every(function (seg) { return seg && seg !== '.' && seg !== '..'; });
}

function normRef(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

// Quelle facture du fichier va sur cette ligne ?
// - ligne deja issue d'un fichier a plusieurs factures (relecture) : la meme
//   (meme n° de facture, sinon meme rang), jamais de nouvelles lignes ;
// - 1re lecture : la 1re facture, et les suivantes deviennent de nouvelles lignes.
function choisirPartie(liste, f) {
  const avant = f.ia_lecture && f.ia_lecture.partie;
  if (avant && avant.total > 1) {
    const ref = normRef(f.reference);
    let k = ref ? liste.findIndex(function (x) { return normRef(x.numero_facture) === ref; }) : -1;
    if (k < 0) k = Math.min(Math.max(0, (avant.n || 1) - 1), liste.length - 1);
    return { lu: liste[k], idx: k, partie: { n: avant.n, total: avant.total, decoupe: !!avant.decoupe }, nouvelles: false };
  }
  return { lu: liste[0], idx: 0, partie: { n: 1, total: liste.length }, nouvelles: liste.length > 1 };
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
    const fr = await fetch(URL_SB + '/rest/v1/factures_compta?id=eq.' + id + '&select=id,fichier_path,nom_fichier,ecriture_piece,ia_lecture,reference,source,date_reception,uploaded_by,boites_recues,mail_message_id', { headers: H });
    const rows = await fr.json().catch(function () { return []; });
    const f = Array.isArray(rows) ? rows[0] : null;
    if (!f) return res.status(404).json({ error: 'Facture introuvable' });
    if (f.ecriture_piece) return res.status(409).json({ error: 'Facture deja comptabilisee : relecture inutile' });
    if (!f.fichier_path) return res.status(400).json({ error: 'Aucun fichier joint a cette facture' });
    if (!cheminOk(f.fichier_path)) { await patch({ ia_statut: 'erreur' }); return res.status(400).json({ error: 'Chemin de fichier non autorise' }); }

    if (body.auto) {
      // Relecture automatique (ouverture de l'ecran) : une seule a la fois par
      // facture, sinon deux postes creeraient deux fois les factures separees
      const pr = await fetch(URL_SB + '/rest/v1/factures_compta?id=eq.' + id + '&ecriture_piece=is.null&or=(ia_statut.is.null,ia_statut.neq.en_cours)', {
        method: 'PATCH', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=representation' }, H), body: JSON.stringify({ ia_statut: 'en_cours' })
      });
      const pris = pr.ok ? await pr.json().catch(function () { return []; }) : [];
      if (!Array.isArray(pris) || !pris.length) return res.status(409).json({ error: 'Lecture deja en cours sur un autre poste' });
    } else await patch({ ia_statut: 'en_cours' });

    const chemin = String(f.fichier_path).split('/').map(encodeURIComponent).join('/');
    const fic = await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin, { headers: H });
    if (!fic.ok) { await patch({ ia_statut: 'erreur' }); return res.status(502).json({ error: 'Fichier introuvable dans le stockage' }); }
    const buf = Buffer.from(await fic.arrayBuffer());

    let lecture;
    try {
      const bloc = preparerBloc(buf);
      lecture = await lireAvecClaude(CLE, bloc, fournisseurs, DELAI_IA_MS - (Date.now() - debut));
    } catch (e) {
      await patch({ ia_statut: 'erreur' });
      return res.status(e.statut || 500).json({ error: e.message });
    }

    const choix = choisirPartie(lecture.liste, f);
    const total = lecture.liste.length;
    // Fichier a plusieurs factures : chaque facture recoit SON fichier (ses pages).
    // Decoupe pas sure (pages absentes, pas un PDF) -> le fichier entier reste partage.
    const aDecouper = total > 1 && !(choix.partie && choix.partie.decoupe);
    const morceaux = aDecouper ? await decouperPdf(buf, lecture.liste) : null;
    const racine = String(f.fichier_path).replace(/(_f\d+)?\.[a-z0-9]+$/i, '');
    const nomBase = String(f.nom_fichier || 'facture').replace(/\.[a-z0-9]+$/i, '');
    async function ranger(ch, contenu) {
      const up = await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + ch.split('/').map(encodeURIComponent).join('/'), {
        method: 'POST', headers: Object.assign({ 'Content-Type': 'application/pdf', 'x-upsert': 'true' }, H), body: contenu
      });
      return up.ok;
    }
    // Rang de chaque facture dans le fichier d'origine (pour nommer son fichier)
    const rang = function (i) { return choix.nouvelles ? i + 1 : choix.partie.n; };
    let decoupe = false;
    const cheminMoi = racine + '_f' + rang(choix.idx) + '.pdf';
    if (morceaux && cheminOk(cheminMoi) && await ranger(cheminMoi, morceaux[choix.idx])) decoupe = true;

    const champs = champsDepuisLecture(choix.lu, lecture.modele, qui.email, Object.assign({}, choix.partie, { decoupe: decoupe || !!choix.partie.decoupe }));
    // Deblocage fait a la main dans l'APP Compta : une relecture ne le perd pas
    if (f.ia_lecture && f.ia_lecture.debloquee && champs.ia_lecture) champs.ia_lecture.debloquee = f.ia_lecture.debloquee;
    if (decoupe) { champs.fichier_path = cheminMoi; champs.nom_fichier = nomBase + '_' + rang(choix.idx) + 'sur' + choix.partie.total + '.pdf'; }
    if (!(await patch(champs))) {
      await patch({ ia_statut: 'erreur' });
      return res.status(409).json({ error: 'Lecture faite mais non enregistree (facture comptabilisee entre-temps, ou champ refuse)' });
    }
    // 1re lecture d'un fichier a plusieurs factures : une ligne de plus par facture
    // (sans empreinte : l'empreinte du fichier recu reste sur la 1re ligne)
    const ajoutees = [];
    if (choix.nouvelles) {
      for (let i = 1; i < total; i++) {
        const cheminI = racine + '_f' + (i + 1) + '.pdf';
        const decI = decoupe && await ranger(cheminI, morceaux[i]);
        const c = champsDepuisLecture(lecture.liste[i], lecture.modele, qui.email, { n: i + 1, total: total, decoupe: !!decI });
        const ins = await fetch(URL_SB + '/rest/v1/factures_compta', {
          method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=representation' }, H),
          body: JSON.stringify(Object.assign({}, c, {
            statut: 'nouvelle', source: f.source || 'depot',
            // Decoupe ratee pour celle-ci : elle garde le fichier entier
            fichier_path: decI ? cheminI : f.fichier_path, nom_fichier: decI ? nomBase + '_' + (i + 1) + 'sur' + total + '.pdf' : f.nom_fichier,
            date_reception: f.date_reception, uploaded_by: f.uploaded_by || qui.email,
            boites_recues: f.boites_recues || null, mail_message_id: f.mail_message_id || null
          }))
        });
        const rows2 = await ins.json().catch(function () { return []; });
        if (ins.ok && Array.isArray(rows2) && rows2[0]) ajoutees.push(rows2[0].id);
      }
    }
    // Le fichier entier n'est efface que si plus aucune facture ne s'en sert
    if (decoupe && cheminMoi !== f.fichier_path) {
      const enc = await fetch(URL_SB + '/rest/v1/factures_compta?fichier_path=eq.' + encodeURIComponent(f.fichier_path) + '&select=id&limit=1', { headers: H });
      const reste = enc.ok ? await enc.json().catch(function () { return [1]; }) : [1];
      if (Array.isArray(reste) && !reste.length) {
        await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin, { method: 'DELETE', headers: H }).catch(function () {});
      }
    }
    return res.status(200).json({ ok: true, facture_id: id, lecture: champs.ia_lecture, champs: champs, nb_factures: lecture.liste.length, ajoutees: ajoutees });
  } catch (e) {
    await patch({ ia_statut: 'erreur' }).catch(function () {});
    return res.status(500).json({ error: 'Erreur interne', detail: (e && e.message) || String(e) });
  }
};
