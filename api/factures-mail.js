// =====================================================================
// /api/factures-mail - Releve des factures dans les boites de la direction
// =====================================================================
// POST { boite, fournisseurs? }  (APP Compta, session obligatoire)
//   -> traite UNE boite (liste fermee : table factures_mail_boites, modifiable
//      seulement en SQL) pendant ~45 s puis rend la main { fini, ... } ;
//      l'APP Compta rappelle tant que fini = false (reprise des 2 mois).
// GET (cron Vercel, Authorization: Bearer CRON_SECRET) -> la boite la plus en retard.
//
// Pour chaque piece jointe PDF / photo d'un email recu :
//   1. empreinte du fichier (sha256) deja vue -> rien a faire (jamais relue,
//      jamais importee deux fois ; si deja importee, on note juste la boite) ;
//   2. lecture par Claude (_lecture_facture.js) ; document illisible : abandon
//      definitif (au plus 3 essais si la panne est passagere) ;
//   3. TRI : pas une facture / emise par Wallis-Label / adressee a quelqu'un
//      d'autre -> IGNOREE : on ne garde que l'empreinte et le motif (ni
//      fichier, ni nom, ni montant). Destinataire illisible -> « a trier »
//      SEULEMENT si elle arrive dans une boite pro (compta@, intendance@),
//      sinon ignoree (rien de perso des boites de Tom / Kyren) ;
//   4. insertion ATOMIQUE en base (fa_inserer_facture_mail) : meme fournisseur
//      + meme n° + meme montant deja la -> doublon, une seule facture gardee
//      (la boite est ajoutee a sa provenance) ; meme n°, montant different ->
//      importee avec « doublon suspect ».
// Lecture seule des boites (scope gmail.readonly) : aucun email n'est
// modifie, deplace ou marque lu.
// =====================================================================
const crypto = require('crypto');
const { identiteAdmin, urlSupabase } = require('./_identite');
const { jetonGoogle, SCOPE_GMAIL, adresseDuDomaine } = require('./_google');
const { preparerBloc, lireAvecClaude, champsDepuisLecture, decouperPdf } = require('./_lecture_facture');

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const BUDGET_MS = 52000;        // Vercel coupe a 60 s
const DEMARRAGE_MAX_MS = 14000; // plus de nouveaux emails au-dela
const MARGE_PIECE_MS = 26000;   // temps mini restant pour attaquer une piece (lecture IA + rangement)
const PARALLELE = 4;            // emails traites en parallele
const ESSAIS_MAX = 3;           // pannes passageres sur un meme document avant abandon
const MAX_IDS = 5000;
const VERROU_MS = 75000;
const BOITES_PRO = ['compta@wallislabel.nc', 'intendance@wallislabel.nc'];
const MIMES = { 'application/pdf': 1, 'image/jpeg': 1, 'image/jpg': 1, 'image/png': 1, 'image/webp': 1 };

function origineAutorisee(o) {
  return o === 'https://comptabilite-wallislabel.vercel.app' ||
    /^https:\/\/maintennance-app[a-z0-9-]*\.vercel\.app$/.test(o) ||
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(o);
}

function deux(n) { return (n < 10 ? '0' : '') + n; }
// Date calendaire a Noumea (UTC+11, pas d'heure d'ete)
function dateNC(ms) {
  const d = new Date(ms + 11 * 3600000);
  return d.getUTCFullYear() + '-' + deux(d.getUTCMonth() + 1) + '-' + deux(d.getUTCDate());
}
// Minuit a Noumea du jour AAAA-MM-JJ, en secondes (filtre Gmail after:)
function epochNC(jour) {
  const p = String(jour).slice(0, 10).split('-');
  return Math.floor((Date.UTC(+p[0], +p[1] - 1, +p[2]) - 11 * 3600000) / 1000);
}
function nomPropre(s) { return String(s || 'piece').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80) || 'piece'; }
// Tri d'une facture lue : motif d'exclusion, ou null si elle entre
// (« pas_facture » = ancienne regle, avant assurances et releves valant facture :
// ces documents-la sont relus une fois, voir reprendreAnciensTri)
function motifTri(lu, pro) {
  if (!lu.est_facture) return lu.type_document === 'releve_compte' ? 'releve_compte' : 'non_facture';
  if (lu.emetteur_est_wallis) return 'emise_par_wallis';
  if (lu.destinataire_est_wallis === 'non') return 'autre_destinataire';
  if (lu.destinataire_est_wallis !== 'oui' && !pro) return 'destinataire_illisible';
  return null;
}
function erreurPassagere(message) { return Object.assign(new Error(message), { transitoire: true }); }

// Pieces jointes utiles d'un message (PDF / photos ; logos et signatures ecartes)
function piecesUtiles(payload) {
  const out = [];
  (function marche(p) {
    if (!p) return;
    const b = p.body || {};
    if (b.attachmentId) {
      let mime = String(p.mimeType || '').toLowerCase();
      const nom = String(p.filename || '');
      if (mime === 'application/octet-stream') {
        if (/\.pdf$/i.test(nom)) mime = 'application/pdf';
        else if (/\.(jpe?g)$/i.test(nom)) mime = 'image/jpeg';
        else if (/\.png$/i.test(nom)) mime = 'image/png';
      }
      const taille = Number(b.size) || 0;
      const image = mime.indexOf('image/') === 0;
      if (MIMES[mime] && taille <= 20 * 1024 * 1024 && taille >= (image ? 30000 : 1000)) {
        out.push({ partId: String(p.partId || out.length), nom: nom, mime: mime, attachmentId: b.attachmentId });
      }
    }
    (p.parts || []).forEach(marche);
  })(payload);
  return out;
}

module.exports = async function handler(req, res) {
  const o = String(req.headers.origin || '');
  if (origineAutorisee(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const CLE = process.env.ANTHROPIC_API_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY, URL_SB = urlSupabase();
  if (!CLE || !SERVICE || !URL_SB) return res.status(500).json({ error: 'Configuration serveur incomplete' });

  let parCron = false;
  if (req.method === 'GET') {
    const secret = process.env.CRON_SECRET || '';
    if (!secret || String(req.headers.authorization || '') !== 'Bearer ' + secret) return res.status(401).json({ error: 'Non autorise' });
    parCron = true;
  } else if (req.method === 'POST') {
    const qui = await identiteAdmin(req).catch(function () { return null; });
    if (!qui) return res.status(401).json({ error: 'Session invalide' });
  } else return res.status(405).json({ error: 'Methode non autorisee' });

  const debut = Date.now();
  const reste = function () { return BUDGET_MS - (Date.now() - debut); };
  const H = { apikey: SERVICE, Authorization: 'Bearer ' + SERVICE };
  async function sb(chemin, opts) {
    const r = await fetch(URL_SB + '/rest/v1/' + chemin, Object.assign({}, opts || {}, { headers: Object.assign({ 'Content-Type': 'application/json' }, H, (opts && opts.headers) || {}) }));
    const txt = await r.text();
    let d = null; try { d = txt ? JSON.parse(txt) : null; } catch (e) { d = txt; }
    return { ok: r.ok, status: r.status, data: d };
  }
  async function noterPiece(boite, messageId, partId, champs) {
    await sb('factures_mail_pieces?on_conflict=boite,message_id,part_id', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(Object.assign({ boite: boite, message_id: messageId, part_id: partId, essais: 0 }, champs))
    });
  }
  async function ajouterBoite(id, boite) {
    await sb('rpc/fa_ajouter_boite', { method: 'POST', body: JSON.stringify({ p_id: id, p_boite: boite }) });
  }
  async function supprimerFichier(chemin) {
    await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + chemin.split('/').map(encodeURIComponent).join('/'), { method: 'DELETE', headers: H }).catch(function () {});
  }

  const body = req.body || {};
  // Fournisseurs connus (pour reconnaitre les noms) : envoyes par l'APP Compta
  // (historique FEC), sinon ceux deja vus. Caracteres limites : c'est du texte
  // remis a l'IA, pas d'instructions.
  const nomSain = function (s) { return typeof s === 'string' && /^[A-Za-z0-9À-ÿ &'.,()\/+-]{1,80}$/.test(s); };
  let fournisseurs = Array.isArray(body.fournisseurs) ? body.fournisseurs.filter(nomSain).slice(0, 400) : [];
  if (!fournisseurs.length) {
    const fr = await sb('factures_compta?select=fournisseur_nom&fournisseur_nom=not.is.null&order=id.desc&limit=1000');
    const s = {}; (Array.isArray(fr.data) ? fr.data : []).forEach(function (x) { if (nomSain(x.fournisseur_nom)) s[x.fournisseur_nom] = 1; });
    fournisseurs = Object.keys(s).slice(0, 400);
  }

  // Reprise unique : documents ecartes « pas une facture » par l'ancienne regle
  // (avis d'echeance d'assurance, releves valant facture...) -> on efface leur
  // trace (et celle de leurs copies dans les autres boites) et on remet la boite
  // a relire depuis la date de reprise. Les emails deja traites sont sautes.
  async function reprendreAnciensTri() {
    const r = await sb('factures_mail_pieces?resultat=eq.ignoree&motif=eq.pas_facture&select=boite,message_id,sha256&limit=1000');
    const vieux = Array.isArray(r.data) ? r.data : [];
    if (!vieux.length) return;
    const shas = {}, msgs = {}, bx = {};
    vieux.forEach(function (x) { if (x.sha256) shas[x.sha256] = 1; msgs[x.boite + '|' + x.message_id] = x; bx[x.boite] = 1; });
    const ls = Object.keys(shas);
    for (let i = 0; i < ls.length; i += 50) {
      const lot = ls.slice(i, i + 50);
      // Copies du meme fichier ailleurs (« deja_vu ») : elles aussi a relire
      const c = await sb('factures_mail_pieces?resultat=eq.ignoree&sha256=in.(' + lot.join(',') + ')&select=boite,message_id');
      (Array.isArray(c.data) ? c.data : []).forEach(function (x) { msgs[x.boite + '|' + x.message_id] = x; bx[x.boite] = 1; });
      await sb('factures_mail_pieces?resultat=eq.ignoree&sha256=in.(' + lot.join(',') + ')', { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    }
    const lm = Object.keys(msgs);
    for (let i = 0; i < lm.length; i++) {
      const x = msgs[lm[i]];
      await sb('factures_mail_pieces?boite=eq.' + encodeURIComponent(x.boite) + '&message_id=eq.' + encodeURIComponent(x.message_id) + '&part_id=eq.*', { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    }
    const lb = Object.keys(bx);
    for (let i = 0; i < lb.length; i++) {
      await sb('factures_mail_boites?adresse=eq.' + encodeURIComponent(lb[i]), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ dernier_scan_le: null }) });
    }
  }
  await reprendreAnciensTri().catch(function () {});

  const bq = await sb('factures_mail_boites?actif=eq.true&order=dernier_scan_le.asc.nullsfirst');
  if (!bq.ok) return res.status(503).json({ error: 'Table factures_mail_boites absente : executer lot2_factures_mail.sql' });
  let boites = Array.isArray(bq.data) ? bq.data : [];
  if (!parCron) {
    const demandee = adresseDuDomaine(body.boite);
    boites = boites.filter(function (b) { return b.adresse === demandee; });
    if (!boites.length) return res.status(400).json({ error: 'Boite inconnue (liste fermee)' });
  }

  // ─── Une piece jointe ──────────────────────────────────────────────
  // Renvoie normalement ; leve { reporte } si plus assez de temps (repris au
  // prochain appel, sans compter d'essai) ou { transitoire } (panne passagere).
  async function traiterPiece(boite, jeton, m, p, st) {
    if (reste() < MARGE_PIECE_MS) throw Object.assign(new Error('temps ecoule'), { reporte: true });
    const prec = await sb('factures_mail_pieces?boite=eq.' + encodeURIComponent(boite) + '&message_id=eq.' + encodeURIComponent(m.id) + '&part_id=eq.' + encodeURIComponent(p.partId) + '&select=resultat,essais');
    const avant = Array.isArray(prec.data) && prec.data[0] ? prec.data[0] : null;
    if (avant && avant.resultat !== 'erreur') return; // piece deja faite (email repris apres un report)
    const essais = avant ? (avant.essais || 0) : 0;
    let sha = null;
    try {
      const a = await fetch(GMAIL + '/messages/' + m.id + '/attachments/' + p.attachmentId, { headers: { Authorization: 'Bearer ' + jeton } });
      if (!a.ok) throw erreurPassagere('Piece illisible (Gmail ' + a.status + ')');
      const d = await a.json();
      const buf = Buffer.from(String(d.data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      sha = crypto.createHash('sha256').update(buf).digest('hex');
      if (!essais) st.lus++;
      await traiterContenu(boite, m, p, buf, sha, st);
    } catch (e) {
      if (e.reporte || !e.transitoire) throw e;
      // Panne passagere : on compte l'essai ; au 3e, abandon definitif (plus jamais relue)
      if (essais + 1 >= ESSAIS_MAX) {
        await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'ignoree', motif: 'illisible_apres_' + ESSAIS_MAX + '_essais' });
        st.ignores++; st.abandons++;
        return;
      }
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'erreur', motif: String(e.message || '').slice(0, 120), essais: essais + 1 });
      throw e;
    }
  }

  async function traiterContenu(boite, m, p, buf, sha, st) {
    const pro = BOITES_PRO.indexOf(boite) >= 0;
    // 1. Fichier deja vu ?
    const dejaF = await sb('factures_compta?fichier_sha256=eq.' + sha + '&select=id');
    const fx = Array.isArray(dejaF.data) ? dejaF.data[0] : null;
    if (fx) {
      await ajouterBoite(fx.id, boite);
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'doublon_fichier', facture_id: fx.id });
      st.doublons++; return;
    }
    const dejaP = await sb('factures_mail_pieces?sha256=eq.' + sha + '&resultat=neq.erreur&select=motif&limit=20');
    const vus = Array.isArray(dejaP.data) ? dejaP.data : [];
    // Ignore ailleurs uniquement faute de destinataire lisible, et arrive ici dans
    // une boite pro (ex. transfere a compta@) : on le relit pour le mettre « a trier ».
    const relire = pro && vus.length && vus.every(function (x) { return x.motif === 'destinataire_illisible'; });
    if (vus.length && !relire) {
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'ignoree', motif: 'deja_vu' });
      st.ignores++; return;
    }

    // 2. Lecture (definitif si refuse / format ; passager si delai / panne)
    let lecture, typeBloc;
    try {
      const bloc = preparerBloc(buf);
      typeBloc = bloc.type;
      lecture = await lireAvecClaude(CLE, bloc, fournisseurs, Math.min(40000, reste() - 6000));
    } catch (e) {
      if (e.statut === 504 || e.statut === 502) throw erreurPassagere(e.message);
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'ignoree', motif: e.statut === 422 ? 'illisible_par_ia' : 'format' });
      st.ignores++; return;
    }
    // 3. Tri, facture par facture (un PDF peut en contenir plusieurs) :
    // rien de perso ni de parasite ne doit entrer
    const total = lecture.liste.length;
    const gardees = [];
    let motif1 = null;
    lecture.liste.forEach(function (lu, i) {
      const motif = motifTri(lu, pro);
      if (motif) { if (!motif1) motif1 = motif; return; }
      gardees.push({ lu: lu, n: i + 1 });
    });
    if (!gardees.length) {
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'ignoree', motif: motif1 });
      st.ignores++; return;
    }

    // 4. Fichiers : un PDF a plusieurs factures est DECOUPE (chaque facture a
    // son fichier, avec ses pages) ; si la decoupe n'est pas sure, le fichier
    // entier est range une fois et partage. Puis une insertion atomique par
    // facture (doublons tranches en base).
    const ext = typeBloc === 'document' ? 'pdf' : (p.mime === 'image/png' ? 'png' : (p.mime === 'image/webp' ? 'webp' : 'jpg'));
    const nomBase = nomPropre(String(p.nom || '').replace(/\.[a-z0-9]+$/i, ''));
    const nomFic = nomBase + '.' + ext;
    const racine = 'factures/mail/' + Date.now() + '_' + sha.slice(0, 8) + '_' + nomBase;
    const chemin = racine + '.' + ext;
    async function ranger(ch, contenu) {
      const up = await fetch(URL_SB + '/storage/v1/object/factures-fournisseurs/' + ch.split('/').map(encodeURIComponent).join('/'), {
        method: 'POST', headers: Object.assign({ 'Content-Type': ext === 'pdf' ? 'application/pdf' : 'image/' + (ext === 'jpg' ? 'jpeg' : ext), 'x-upsert': 'false' }, H), body: contenu
      });
      return up.ok ? 0 : up.status;
    }
    const morceaux = total > 1 ? await decouperPdf(buf, lecture.liste) : null;
    if (!morceaux) {
      const e0 = await ranger(chemin, buf);
      if (e0) throw erreurPassagere('Stockage du fichier impossible (' + e0 + ')');
    }
    let premiere = null, premiereTrier = false, nbNouvelles = 0, idDoublon = null;
    for (let g = 0; g < gardees.length; g++) {
      const lu = gardees[g].lu, n = gardees[g].n;
      const aTrier = lu.destinataire_est_wallis !== 'oui';
      const champs = champsDepuisLecture(lu, lecture.modele, 'mail:' + boite, { n: n, total: total, decoupe: !!morceaux });
      const cheminF = morceaux ? racine + '_f' + n + '.pdf' : chemin;
      let echec = null;
      if (morceaux) { const e1 = await ranger(cheminF, morceaux[n - 1]); if (e1) echec = 'Stockage du fichier impossible (' + e1 + ')'; }
      let ins = null;
      if (!echec) {
        ins = await sb('rpc/fa_inserer_facture_mail', { method: 'POST', body: JSON.stringify({ p: Object.assign({}, champs, {
          // L'empreinte du fichier RECU ne va que sur la 1re facture importee (index unique)
          fichier_path: cheminF, nom_fichier: morceaux ? nomBase + '_' + n + 'sur' + total + '.pdf' : (p.nom || nomFic), fichier_sha256: nbNouvelles === 0 ? sha : null, boites_recues: [boite], mail_message_id: m.id,
          date_reception: dateNC(Number(m.internalDate) || Date.now()), a_trier: aTrier,
          a_trier_motif: aTrier ? 'Destinataire illisible sur la facture' : null, uploaded_by: 'mail:' + boite
        }) }) });
        if (!ins.ok || !ins.data || !ins.data.id) echec = 'Enregistrement impossible : ' + JSON.stringify(ins.data).slice(0, 160);
      }
      if (echec) {
        if (morceaux) await supprimerFichier(cheminF);
        if (!nbNouvelles) {
          if (!morceaux) await supprimerFichier(chemin);
          throw erreurPassagere(echec);
        }
        // Des factures du meme fichier sont deja entrees : on garde ce qui est entre
        st.erreurs++; st.derniereErreur = 'Facture ' + n + '/' + total + ' non enregistree';
        continue;
      }
      if (ins.data.doublon) { if (morceaux) await supprimerFichier(cheminF); st.doublons++; if (!idDoublon) idDoublon = ins.data.id; continue; }
      nbNouvelles++; st.factures++;
      if (!premiere) { premiere = ins.data.id; premiereTrier = aTrier; }
    }
    if (!premiere) {
      if (!morceaux) await supprimerFichier(chemin);
      await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: 'doublon_facture', facture_id: idDoublon });
      return;
    }
    await noterPiece(boite, m.id, p.partId, { sha256: sha, resultat: premiereTrier ? 'a_trier' : 'importee', facture_id: premiere });
  }

  // ─── Un message ────────────────────────────────────────────────────
  async function traiterMessage(boite, jeton, id, st) {
    const r = await fetch(GMAIL + '/messages/' + id + '?format=full', { headers: { Authorization: 'Bearer ' + jeton } });
    if (!r.ok) { st.erreurs++; st.derniereErreur = 'Gmail ' + r.status; return; }
    const m = await r.json();
    const pieces = piecesUtiles(m.payload);
    try {
      for (let i = 0; i < pieces.length; i++) await traiterPiece(boite, jeton, m, pieces[i], st);
      // Marque « message traite » seulement quand toutes ses pieces sont faites
      await noterPiece(boite, id, '*', { resultat: pieces.length ? 'message_traite' : 'sans_piece' });
    } catch (e) {
      // Pas de marque : l'email sera repris (les pieces deja faites sont sautees)
      if (e.reporte) { st.reportes++; return; }
      st.erreurs++; st.derniereErreur = e.message;
    }
  }

  // ─── Une boite ─────────────────────────────────────────────────────
  async function releverBoite(b) {
    const st = { boite: b.adresse, lus: 0, factures: 0, ignores: 0, doublons: 0, erreurs: 0, abandons: 0, reportes: 0, reste: 0, fini: false };
    const maintenant = new Date().toISOString();
    const v = await sb('factures_mail_boites?adresse=eq.' + encodeURIComponent(b.adresse) + '&or=(verrou_jusqua.is.null,verrou_jusqua.lt.' + maintenant + ')', {
      method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ verrou_jusqua: new Date(Date.now() + VERROU_MS).toISOString() })
    });
    if (!v.ok || !Array.isArray(v.data) || !v.data.length) { st.occupe = true; return st; }
    const debutReleve = new Date().toISOString();
    try {
      const jeton = await jetonGoogle(b.adresse, [SCOPE_GMAIL]);
      // Depuis le dernier releve complet (2 jours de recouvrement), sinon depuis la date de reprise
      let apres = epochNC(b.depuis);
      if (b.dernier_scan_le) apres = Math.max(apres, Math.floor(new Date(b.dernier_scan_le).getTime() / 1000) - 2 * 86400);
      // Spam inclus (une facture peut y tomber), corbeille exclue
      const q = 'has:attachment -in:sent -in:drafts -in:chats -in:trash after:' + apres;
      let ids = [], jetonPage = '';
      do {
        const r = await fetch(GMAIL + '/messages?maxResults=500&includeSpamTrash=true&q=' + encodeURIComponent(q) + (jetonPage ? '&pageToken=' + jetonPage : ''), { headers: { Authorization: 'Bearer ' + jeton } });
        const d = await r.json().catch(function () { return {}; });
        if (!r.ok) throw new Error((d.error && d.error.message) || ('Gmail ' + r.status));
        (d.messages || []).forEach(function (x) { ids.push(x.id); });
        jetonPage = d.nextPageToken || '';
      } while (jetonPage && ids.length < MAX_IDS);
      const tronque = !!jetonPage;

      // Deja traites
      const faits = {};
      for (let i = 0; i < ids.length; i += 150) {
        const lot = ids.slice(i, i + 150);
        const r = await sb('factures_mail_pieces?boite=eq.' + encodeURIComponent(b.adresse) + '&part_id=eq.*&message_id=in.(' + lot.join(',') + ')&select=message_id');
        (Array.isArray(r.data) ? r.data : []).forEach(function (x) { faits[x.message_id] = 1; });
      }
      const aFaire = ids.filter(function (id) { return !faits[id]; }).reverse(); // plus anciens d'abord
      let i = 0;
      while (i < aFaire.length && Date.now() - debut < DEMARRAGE_MAX_MS) {
        const lot = aFaire.slice(i, i + PARALLELE);
        await Promise.all(lot.map(function (id) { return traiterMessage(b.adresse, jeton, id, st); }));
        i += lot.length;
      }
      st.reste = aFaire.length - i + st.reportes + (tronque ? 1 : 0);
      st.fini = st.reste === 0 && st.erreurs === 0;
      const maj = {
        verrou_jusqua: null, derniere_erreur: st.erreurs ? String(st.derniereErreur || 'erreur passagere').slice(0, 300) : null,
        nb_lus: (b.nb_lus || 0) + st.lus, nb_factures: (b.nb_factures || 0) + st.factures, nb_ignores: (b.nb_ignores || 0) + st.ignores + st.doublons
      };
      if (st.fini) maj.dernier_scan_le = debutReleve;
      await sb('factures_mail_boites?adresse=eq.' + encodeURIComponent(b.adresse), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(maj) });
    } catch (e) {
      st.erreur = (e && e.message) || String(e);
      await sb('factures_mail_boites?adresse=eq.' + encodeURIComponent(b.adresse), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ verrou_jusqua: null, derniere_erreur: st.erreur.slice(0, 300) }) });
    }
    return st;
  }

  // Une boite par appel (le cron prend la plus en retard : chacune son tour)
  const st = await releverBoite(boites[0]);
  return res.status(200).json(parCron ? { ok: true, boites: [st] } : Object.assign({ ok: true }, st));
};
