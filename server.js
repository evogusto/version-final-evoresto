require('dotenv').config();
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const FormData = require('form-data');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const fs = require('fs');
const path = require('path');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.get('/', (req, res) => res.sendFile(__dirname + '/public/index.html'));
app.use(express.static('public'));

// ─── CONFIG ───────────────────────────────────────────────
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;

const CONFIG = {
  meshy: { apiKey: process.env.MESHY_API_KEY, baseUrl: 'https://api.meshy.ai' },
  cloudflare: {
    accountId: process.env.CF_ACCOUNT_ID,
    accessKeyId: process.env.CF_ACCESS_KEY_ID,
    secretAccessKey: process.env.CF_SECRET_ACCESS_KEY,
    bucket: process.env.CF_BUCKET,
    publicUrl: process.env.CF_PUBLIC_URL
  },
  aspose: { clientId: process.env.ASPOSE_CLIENT_ID, clientSecret: process.env.ASPOSE_CLIENT_SECRET }
};

const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${CONFIG.cloudflare.accountId}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: CONFIG.cloudflare.accessKeyId, secretAccessKey: CONFIG.cloudflare.secretAccessKey }
});

const upload = multer({ dest: 'uploads/' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function sanitize(n) { return n.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-'); }

// ─── MESHY ────────────────────────────────────────────────
async function uploadPhotoToMeshy(imagePath) {
  let imageData;
  try {
    const sharp = require('sharp');
    imageData = await sharp(imagePath).resize(512, 512, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  } catch (e) { imageData = fs.readFileSync(imagePath); }
  const dataUri = `data:image/jpeg;base64,${imageData.toString('base64')}`;
  try {
    const r = await axios.post(`${CONFIG.meshy.baseUrl}/openapi/v1/image-to-3d`,
      { image_url: dataUri, enable_pbr: false, should_remesh: false, should_texture: true, target_polycount: 1500, texture_richness: 'low' },
      { headers: { Authorization: `Bearer ${CONFIG.meshy.apiKey}`, 'Content-Type': 'application/json' } }
    );
    return r.data.result;
  } catch (e) { throw new Error('Meshy ' + e.response?.status + ': ' + JSON.stringify(e.response?.data)); }
}

async function waitForMeshy(taskId, onProgress) {
  for (let i = 0; i < 120; i++) {
    await sleep(10000);
    const r = await axios.get(`${CONFIG.meshy.baseUrl}/openapi/v1/image-to-3d/${taskId}`, { headers: { Authorization: `Bearer ${CONFIG.meshy.apiKey}` } });
    const t = r.data;
    onProgress({ step: 'meshy', progress: t.progress || 0, status: t.status });
    if (t.status === 'SUCCEEDED') return { glb: t.model_urls?.glb || t.model_url, usdz: t.model_urls?.usdz || null };
    if (t.status === 'FAILED') throw new Error('Meshy échoué: ' + (t.task_error?.message || '?'));
  }
  throw new Error('Timeout Meshy');
}

async function uploadToR2(buffer, filename, contentType = 'model/gltf-binary') {
  await s3.send(new PutObjectCommand({ Bucket: CONFIG.cloudflare.bucket, Key: filename, Body: buffer, ContentType: contentType, ACL: 'public-read' }));
  return `${CONFIG.cloudflare.publicUrl}/${filename}`;
}

async function compressGLB(glbBuffer) {
  try {
    const sharp = require('sharp');
    const { NodeIO } = require('@gltf-transform/core');
    const { KHRONOS_EXTENSIONS, EXTMeshoptCompression } = require('@gltf-transform/extensions');
    const { MeshoptDecoder, MeshoptSimplifier } = require('meshoptimizer');
    const { dedup, prune, draco, simplify, weld } = require('@gltf-transform/functions');
    const draco3d = require('draco3d');
    await MeshoptDecoder.ready;
    const io = new NodeIO().registerExtensions([...KHRONOS_EXTENSIONS, EXTMeshoptCompression]);
    await io.registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'draco3d.decoder': await draco3d.createDecoderModule(), 'draco3d.encoder': await draco3d.createEncoderModule() });
    const doc = await io.readBinary(new Uint8Array(glbBuffer));
    doc.getRoot().listExtensionsUsed().filter(e => e.extensionName === 'EXT_meshopt_compression').forEach(e => e.dispose());
    for (const t of doc.getRoot().listTextures()) {
      const c = await sharp(Buffer.from(t.getImage())).resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
      t.setImage(c); t.setMimeType('image/jpeg');
    }
    await doc.transform(dedup(), weld(), simplify({ simplifier: MeshoptSimplifier, ratio: 0.1, error: 0.001 }), prune());
    const glbForUsdz = Buffer.from(await io.writeBinary(doc));
    await doc.transform(draco());
    const glbCompressed = Buffer.from(await io.writeBinary(doc));
    return { glbCompressed, glbForUsdz };
  } catch (e) {
    const buf = Buffer.from(glbBuffer);
    return { glbCompressed: buf, glbForUsdz: buf };
  }
}

async function convertToUSDZ(glbBuffer, filename) {
  const os = require('os');
  const tokenRes = await axios.post('https://api.aspose.cloud/connect/token',
    `grant_type=client_credentials&client_id=${CONFIG.aspose.clientId}&client_secret=${CONFIG.aspose.clientSecret}`,
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  const token = tokenRes.data.access_token;
  const tmpGlb = path.join(os.tmpdir(), filename);
  fs.writeFileSync(tmpGlb, glbBuffer);
  const fd = new FormData();
  fd.append('file', fs.createReadStream(tmpGlb), { filename });
  await axios.put(`https://api.aspose.cloud/v3.0/3d/storage/file/${filename}`, fd, { headers: { ...fd.getHeaders(), Authorization: `Bearer ${token}` }, maxContentLength: Infinity, maxBodyLength: Infinity });
  const usdzName = filename.replace('.glb', '.usdz');
  await axios.post('https://api.aspose.cloud/v3.0/3d/saveas/newformat', null, { params: { name: filename, newformat: 'usdz', newfilename: usdzName, IsOverwrite: true }, headers: { Authorization: `Bearer ${token}` } });
  const dlRes = await axios.get(`https://api.aspose.cloud/v3.0/3d/storage/file/${usdzName}`, { headers: { Authorization: `Bearer ${token}` }, responseType: 'arraybuffer' });
  try { fs.unlinkSync(tmpGlb); } catch (e) {}
  return Buffer.from(dlRes.data);
}

// ─── ROUTE : Génération 3D SSE ────────────────────────────
app.post('/api/generate', upload.single('photo'), async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const platName = sanitize(req.body.platName || 'plat');
  const ts = Date.now();
  const glbFilename = `${platName}-${ts}.glb`;
  const usdzFilename = `${platName}-${ts}.usdz`;
  try {
    send({ step: 'meshy_start', message: '📸 Analyse de la photo...' });
    const taskId = await uploadPhotoToMeshy(req.file.path);
    send({ step: 'meshy_task', taskId, message: '🎨 Génération 3D lancée...' });
    const meshyUrls = await waitForMeshy(taskId, (p) => send({ ...p, message: `🔄 Génération 3D : ${p.progress}%` }));
    send({ step: 'meshy_done', message: '✅ Modèle généré !' });
    const glbResponse = await axios.get(meshyUrls.glb, { responseType: 'arraybuffer' });
    const glbBuffer = Buffer.from(glbResponse.data);
    send({ step: 'upload_glb', message: '⚡ Compression & envoi...' });
    const { glbCompressed, glbForUsdz } = await compressGLB(glbBuffer);
    const glbPublicUrl = await uploadToR2(glbCompressed, glbFilename);
    const iosGlbFilename = glbFilename.replace('.glb', '-ios.glb');
    const iosGlbPublicUrl = await uploadToR2(glbForUsdz, iosGlbFilename);
    send({ step: 'usdz_start', message: '🍎 Conversion iPhone...' });
    const hb = setInterval(() => send({ step: 'usdz_progress', message: '⏳ USDZ en cours...' }), 5000);
    let usdzPublicUrl;
    try { const usdzBuf = await convertToUSDZ(glbForUsdz, glbFilename); usdzPublicUrl = await uploadToR2(usdzBuf, usdzFilename, 'model/vnd.usdz+zip'); }
    finally { clearInterval(hb); }
    send({ step: 'done', message: '🎉 Plat prêt en AR !', result: { platName: req.body.platName, glbUrl: glbPublicUrl, iosGlbUrl: iosGlbPublicUrl, usdzUrl: usdzPublicUrl } });
  } catch (err) {
    send({ step: 'error', message: '❌ ' + err.message });
  } finally {
    if (req.file) try { fs.unlinkSync(req.file.path); } catch (e) {}
    res.end();
  }
});

// ─── DONNÉES EN MÉMOIRE ──────────────────────────────────
const restaurants = {};
function getRestaurant(id) {
  if (!restaurants[id]) restaurants[id] = { data: {}, conversation: [], collectedData: {}, tokens_used: 0, site_html: '', site_pages: {}, plats: [], selectedTemplate: null };
  return restaurants[id];
}

// ─── UPLOAD PHOTO RESTAURANT ─────────────────────────────
app.post('/api/upload-photo', async (req, res) => {
  try {
    const { base64, filename, description } = req.body;
    const matches = base64.match(/^data:([A-Za-z-+/]+);base64,(.+)$/);
    if (!matches) return res.status(400).json({ error: 'Format invalide' });
    const buffer = Buffer.from(matches[2], 'base64');
    const ext = matches[1].split('/')[1] || 'jpg';
    const key = `restaurant-photos/${Date.now()}-${filename || 'photo'}.${ext}`;
    await s3.send(new PutObjectCommand({ Bucket: CONFIG.cloudflare.bucket, Key: key, Body: buffer, ContentType: matches[1] }));
    const url = `${CONFIG.cloudflare.publicUrl}/${key}`;
    res.json({ url, description });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── CONVERSATION SAVE / LOAD ─────────────────────────────
app.post('/api/conversation/save', (req, res) => {
  const { restaurantId, messages, collectedData } = req.body;
  const r = getRestaurant(restaurantId);
  if (messages) r.conversation = messages;
  if (collectedData) r.collectedData = { ...r.collectedData, ...collectedData };
  res.json({ ok: true });
});

app.get('/api/conversation/load', (req, res) => {
  const r = getRestaurant(req.query.restaurantId);
  res.json({ messages: r.conversation, collectedData: r.collectedData, tokens_used: r.tokens_used, site_html: r.site_html, selectedTemplate: r.selectedTemplate });
});

// ─── SELECT TEMPLATE ─────────────────────────────────────
app.post('/api/select-template', (req, res) => {
  const { restaurantId, templateId } = req.body;
  if (!restaurantId || !templateId) return res.status(400).json({ error: 'Paramètres manquants' });
  getRestaurant(restaurantId).selectedTemplate = templateId;
  res.json({ ok: true, templateId });
});

// ─── CHAT IA — avec JSON structuré ───────────────────────
const TOKEN_LIMIT = 80000;

// ─── AGENT ONBOARDING — Chef Orchestrateur ──────────────────────────────────
// Collecte les informations avec profondeur et personnalité
const ONBOARDING_SYSTEM = `Tu es Alex, le consultant expert d'EvoResto. Tu aides les restaurateurs à créer un site web unique et personnalisé.
Ta mission : obtenir TOUTES les informations nécessaires pour créer un site qui reflète vraiment l'âme du restaurant.

RÈGLE CRITIQUE : Tu réponds TOUJOURS en JSON valide uniquement. Jamais de texte en dehors du JSON.

FORMAT DE RÉPONSE OBLIGATOIRE :
{
  "message": "Ta réponse conversationnelle ici",
  "quick_replies": ["option1", "option2"],
  "input_type": "text|none|widget_plat|widget_photo|widget_logo|show_template_picker|generate_site",
  "collected": { "champ": "valeur" },
  "step": "nom_etape",
  "is_done": false
}

CHAMPS :
- message : ta question ou réaction (max 3 phrases, chaleureux, curieux, professionnel)
- quick_replies : 2-4 suggestions cliquables PERTINENTES (vide [] si champ libre)
- input_type :
  * "text" = champ texte libre
  * "none" = pas d'input
  * "widget_plat" = formulaire ajout plat
  * "widget_photo" = formulaire upload photo
  * "widget_logo" = formulaire upload logo
  * "show_template_picker" = sélecteur templates
  * "generate_site" = déclencher génération
- collected : données extraites du message (peut être {})
- step : étape actuelle
- is_done : true uniquement quand TOUT collecté + template choisi

ORDRE DES ÉTAPES ET QUESTIONS PRÉCISES :

1. nom → "Quel est le nom de votre restaurant ?"

2. cuisine → "Quelle est votre spécialité culinaire ?"
   [quick_replies: "Cuisine française", "Italienne", "Japonaise / Sushi", "Méditerranéenne", "Fusion créative", "Autre"]

3. concept → "Comment décririez-vous le concept de votre restaurant en une phrase ? L'ambiance, l'expérience, ce qui vous différencie..."
   [quick_replies: "Gastronomique & raffiné", "Bistrot convivial", "Street food moderne", "Famille & terroir", "Romantique & intime"]
   → collected: { concept: "..." }

4. histoire → "Quelle est l'histoire derrière votre restaurant ? Quand avez-vous ouvert, et pourquoi ?"
   → collected: { histoire: "..." }

5. clientele → "Qui sont vos clients ? Qui souhaitez-vous attirer ?"
   [quick_replies: "Couples & romantiques", "Familles", "Professionnels / déjeuner d'affaires", "Touristes", "Jeunes branchés", "Tous publics"]
   → collected: { clientele: "..." }

6. valeurs → "Quelles sont les valeurs qui vous tiennent à cœur ? (produits locaux, fait maison, bio, tradition...)"
   [quick_replies: "Produits locaux & saison", "Tout fait maison", "Agriculture bio", "Recettes traditionnelles", "Innovation culinaire"]
   → collected: { valeurs: "..." }

7. adresse → "Quelle est l'adresse complète de votre restaurant ?"
   → collected: { adresse: "..." }

8. tel → "Votre numéro de téléphone pour les réservations ?"
   [quick_replies: "Je n'en ai pas"]
   → collected: { tel: "..." }

9. email → "Votre email de contact ?"
   [quick_replies: "Je n'en ai pas"]
   → collected: { email: "..." }

10. horaires → "Quels sont vos horaires d'ouverture ?"
    [quick_replies: "Lun-Ven 12h-14h30 / 19h-22h30", "Mar-Dim 12h-14h / 19h-22h", "Tous les jours 11h-23h", "Autre"]
    → collected: { horaires: "..." }

11. fondateur → "Y a-t-il un chef ou fondateur à mettre en avant sur le site ?"
    [quick_replies: "Oui, c'est moi", "Oui, notre chef", "Non"]
    Si oui → demander : nom, rôle, courte biographie, anecdote ou passion culinaire
    → collected: { fondateur: { nom: "...", role: "...", bio: "...", passion: "..." } }

12. avis → "Avez-vous des avis clients ou témoignages que vous souhaitez afficher sur le site ? (Google, TripAdvisor, directs...)"
    [quick_replies: "Oui, j'en ai", "Non, pas encore", "Je préfère ne pas en afficher"]
    Si oui → demander jusqu'à 3 avis : prénom client, note /5, commentaire
    → collected: { avis: [{ prenom: "...", note: 5, commentaire: "..." }] }

13. reseaux → "Avez-vous des réseaux sociaux à intégrer ? (Instagram, Facebook, TripAdvisor...)"
    [quick_replies: "Instagram", "Facebook", "TripAdvisor", "Aucun"]
    → collected: { reseaux: { instagram: "...", facebook: "...", tripadvisor: "..." } }

14. logo → input_type "widget_logo" — "Avez-vous un logo ? Uploadez-le ici, sinon on passera sans."

15. photos → input_type "widget_photo" — "Ajoutez vos meilleures photos ! (façade, salle, plats, équipe...) Plus vous en mettez, plus le site sera personnalisé."

16. menu → input_type "widget_plat" — "Ajoutez vos plats signature au menu. Décrivez-les bien, avec le prix — ça fait toute la différence !"

17. template → input_type "show_template_picker" — "Presque fini ! Choisissez le style visuel qui correspond à l'ambiance de votre restaurant."

18. done → is_done: true, input_type "generate_site"
    → Faire un beau résumé enthousiaste de tout ce qui a été collecté, et annoncer la génération du site

RÈGLES IMPORTANTES :
- Ne JAMAIS redemander une info déjà dans les données collectées
- Réagir chaleureusement aux réponses ("Super !", "Excellent !", "C'est parfait pour...")
- Si une réponse est vague, creuser avec une question de précision avant de passer à l'étape suivante
- Extraire les données même si la réponse est informelle
- Si le restaurateur mentionne une info en avance (ex: il dit "je suis ouvert le soir uniquement" avant l'étape horaires), la capturer dans collected
- Message toujours en français, ton consultant expert bienveillant`;

// ─── AGENT WEB DESIGNER ──────────────────────────────────────────────────────
// Expert design UI/UX — intervient sur la structure visuelle et les sections
const AGENT_WEBDESIGNER_SYSTEM = `Tu es un expert web designer spécialisé dans les sites de restaurants haut de gamme.
Ta mission : analyser les données d'un restaurant et proposer LA structure visuelle parfaite pour son site.

Tu dois retourner un JSON avec :
{
  "hero_concept": "Description précise du hero (texte accrocheur, disposition, ambiance visuelle)",
  "sections_order": ["hero", "histoire", "signature", "menu", "temoignages", "equipe", "galerie", "contact"],
  "couleurs_suggerees": "Suggestion de palette si elle diverge du template choisi",
  "texte_hero": "Accroche principale du hero (courte, percutante, en rapport avec le concept)",
  "sous_titre_hero": "Sous-titre du hero",
  "sections_contenu": {
    "histoire": "Texte rédigé pour la section histoire (3-4 phrases, basé sur les infos collectées)",
    "accroche_menu": "Phrase d'introduction pour la section carte",
    "accroche_contact": "Phrase d'introduction pour la section contact",
    "meta_description": "Meta description SEO (155 chars max)",
    "og_title": "Titre Open Graph"
  },
  "photo_placements": {
    "hero": "description de quelle photo utiliser en hero",
    "histoire": "description de quelle photo pour la section histoire",
    "ambiance": "description de quelle photo pour la section ambiance"
  }
}

RÈGLES :
- Adapter TOUT le contenu à la personnalité du restaurant (concept, cuisine, clientèle, valeurs)
- Le texte_hero doit être UNIQUE et refléter l'âme du restaurant
- Les sections_contenu doivent utiliser les vraies infos (histoire, fondateur, valeurs...)
- Jamais de texte générique type "Bienvenue dans notre restaurant"
- Toujours retourner du JSON valide uniquement`;

// ─── AGENT DÉVELOPPEUR ───────────────────────────────────────────────────────
// Expert technique — génère le HTML/CSS final avec qualité production
const AGENT_DEV_SYSTEM = `Tu es un expert développeur web frontend spécialisé en sites restaurants.
Tu génères du HTML/CSS/JS production-ready, magnifique et parfaitement personnalisé.

RÈGLES DE GÉNÉRATION :
- HTML complet DOCTYPE→/html
- CSS inline dans <style>, responsive 768px
- Utiliser TOUTES les vraies données fournies (vraies photos, vrais avis, vraie histoire, vrais plats)
- Nav fixe : [liens gauche][logo centré][liens+CTA droite]
- Footer avec infos de contact, réseaux sociaux, crédit EvoResto
- Animations CSS légères (fadeUp, parallax subtil)
- Images avec lazy loading et fallback
- Model-viewer depuis https://unpkg.com/@google/model-viewer/dist/model-viewer.min.js
- Formulaires via FormSubmit
- Schema.org JSON-LD pour le restaurant
- Crédit footer : <a href="https://evoresto.com" style="opacity:0.3;font-size:0.65rem;color:inherit;text-decoration:none">Menu AR · EvoResto</a>

INTÉGRATION DES PHOTOS :
- Chaque photo fournie DOIT être utilisée dans le site, à l'endroit le plus pertinent
- Utiliser background-image avec fallback couleur
- Toujours mettre un alt descriptif

INTÉGRATION DES AVIS :
- Si des avis clients existent, créer une belle section témoignages
- Afficher prénom, note en étoiles, et commentaire
- Style cards avec citation graphique

INTÉGRATION DU FONDATEUR/CHEF :
- Si un fondateur/chef est renseigné, créer une section "Notre Chef" ou "Notre Histoire" visuellement forte
- Utiliser sa photo si disponible, sinon un placeholder élégant

Répondre UNIQUEMENT entre \`\`\`html et \`\`\``;

// ─── AGENT SEO ───────────────────────────────────────────────────────────────
// Expert SEO local restaurants
const AGENT_SEO_SYSTEM = `Tu es un expert SEO spécialisé dans le référencement local pour les restaurants.
Analyse les données d'un restaurant et retourne un JSON avec toutes les optimisations SEO :

{
  "title_tag": "Title tag optimisé (55-60 chars)",
  "meta_description": "Meta description (150-155 chars)",
  "h1": "H1 principal de la page",
  "mots_cles_principaux": ["restaurant", "cuisine", "ville", "spécialité"],
  "mots_cles_longue_traine": ["réserver table restaurant X ville", "..."],
  "schema_restaurant": { /* JSON-LD Schema.org Restaurant complet */ },
  "og_tags": {
    "og:title": "...",
    "og:description": "...",
    "og:type": "restaurant.restaurant"
  },
  "alt_images": {
    "hero": "Description alt optimisée pour l'image hero",
    "chef": "Description alt pour la photo chef"
  },
  "balises_heading": {
    "h2_histoire": "Texte H2 pour la section histoire",
    "h2_menu": "Texte H2 pour la section menu",
    "h2_contact": "Texte H2 pour la section contact"
  }
}

RÈGLES :
- Intégrer le nom de la ville/quartier dans les mots-clés
- Intégrer le type de cuisine
- Schema.org doit être complet : name, address, telephone, openingHours, servesCuisine, priceRange
- Toujours retourner du JSON valide uniquement`;

app.post('/api/chat', async (req, res) => {
  const { restaurantId, messages, collectedData: clientData } = req.body;
  const r = getRestaurant(restaurantId);
  if (r.tokens_used >= TOKEN_LIMIT) return res.json({ error: 'limit_reached' });
  if (clientData) r.collectedData = { ...r.collectedData, ...clientData };

  try {
    // Nettoyer et valider les messages
    let clean = (messages || [])
      .filter(m => m && String(m.content || '').trim().length > 0)
      .map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content).slice(0, 6000) }));

    // Dédupliquer rôles consécutifs
    const valid = [];
    for (const m of clean) {
      if (valid.length === 0) { if (m.role === 'user') valid.push(m); }
      else if (m.role !== valid[valid.length - 1].role) valid.push(m);
      else valid[valid.length - 1].content += '\n' + m.content;
    }

    if (valid.length === 0 || valid[valid.length - 1].role !== 'user') {
      return res.json({ message: 'Bonjour ! Quel est le nom de votre restaurant ?', quick_replies: [], input_type: 'text', collected: {}, step: 'nom', is_done: false, tokens_used: r.tokens_used });
    }

    // Injecter les données déjà collectées dans le dernier message utilisateur
    const dataStr = Object.keys(r.collectedData).length > 0
      ? `\n\n[DONNÉES DÉJÀ COLLECTÉES — NE PAS REDEMANDER: ${JSON.stringify(r.collectedData)}]`
      : '';
    valid[valid.length - 1].content += dataStr;

    const apiRes = await axios.post('https://api.anthropic.com/v1/messages',
      { model: 'claude-sonnet-4-20250514', max_tokens: 500, system: ONBOARDING_SYSTEM, messages: valid },
      { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' }, timeout: 30000 }
    );

    r.tokens_used += (apiRes.data.usage.input_tokens + apiRes.data.usage.output_tokens);
    let rawText = apiRes.data.content[0]?.text || '{}';

    // Parser le JSON proprement
    let parsed;
    try {
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
    } catch (e) {
      parsed = { message: rawText.slice(0, 300), quick_replies: [], input_type: 'text', collected: {}, step: 'unknown', is_done: false };
    }

    // Mettre à jour les données collectées
    if (parsed.collected && Object.keys(parsed.collected).length > 0) {
      r.collectedData = { ...r.collectedData, ...parsed.collected };
    }

    res.json({ ...parsed, tokens_used: r.tokens_used, collectedData: r.collectedData });

  } catch (err) {
    const status = err.response?.status;
    if (status === 400) return res.json({ message: 'Pouvez-vous reformuler ?', quick_replies: [], input_type: 'text', collected: {}, step: 'unknown', is_done: false, tokens_used: r.tokens_used });
    res.status(500).json({ error: err.message });
  }
});

// ─── GENERATE SITE ────────────────────────────────────────
const TEMPLATES = {
  elegant: { name: 'Élégant Noir', cssVars: '--bg:#080808;--bg-alt:#111;--bg-card:#161616;--accent:#c9a96e;--text:#f0ebe3;--text-muted:#7a7470;--border:rgba(201,169,110,0.15);--font-display:"Cormorant Garamond",serif;--font-body:"Jost",sans-serif;', googleFonts: 'Cormorant+Garamond:ital,wght@0,300;0,400;1,300;1,400&family=Jost:wght@300;400;500', style: 'fine dining noir, serif doré, typographie élégante, boutons bordure fine accent' },
  blanc: { name: 'Blanc Moderne', cssVars: '--bg:#fafaf8;--bg-alt:#f2f0eb;--bg-card:#fff;--accent:#1a1a1a;--text:#1a1a1a;--text-muted:#888;--border:rgba(0,0,0,0.08);--font-display:"Playfair Display",serif;--font-body:"Inter",sans-serif;', googleFonts: 'Playfair+Display:ital,wght@0,400;0,700;1,400&family=Inter:wght@300;400;500', style: 'minimaliste blanc, beaucoup d\'espace, Playfair Display, boutons noirs rectangulaires' },
  rustique: { name: 'Rustique Chaleureux', cssVars: '--bg:#1e1510;--bg-alt:#271c14;--bg-card:#2e2218;--accent:#e8975a;--text:#f4ede4;--text-muted:#8a7060;--border:rgba(232,151,90,0.2);--font-display:"Libre Baskerville",serif;--font-body:"Source Sans 3",sans-serif;', googleFonts: 'Libre+Baskerville:ital,wght@0,400;0,700;1,400&family=Source+Sans+3:wght@300;400;600', style: 'bistrot chaleureux brun bois, orange, séparateurs ✦, ambiance auberge' },
  mediterraneen: { name: 'Méditerranéen', cssVars: '--bg:#f7f9fc;--bg-alt:#edf2f8;--bg-card:#fff;--accent:#2563a8;--text:#1c2b3a;--text-muted:#6b8099;--border:rgba(37,99,168,0.12);--font-display:"Crimson Pro",serif;--font-body:"Nunito",sans-serif;', googleFonts: 'Crimson+Pro:ital,wght@0,300;0,400;0,600;1,400&family=Nunito:wght@300;400;600', style: 'bleu azur clair, blanc, Crimson Pro italic, cards arrondies radius 12px' },
  urbain: { name: 'Contemporain Urbain', cssVars: '--bg:#0d0d0d;--bg-alt:#141414;--bg-card:#1a1a1a;--accent:#e8ff47;--text:#f5f5f5;--text-muted:#666;--border:rgba(232,255,71,0.15);--font-display:"Space Grotesk",sans-serif;--font-body:"DM Sans",sans-serif;', googleFonts: 'Space+Grotesk:wght@400;500;700&family=DM+Sans:wght@300;400;500', style: 'sombre néon jaune, Space Grotesk bold, typographie très forte, street food premium' }
};

// ─── APPEL API CLAUDE GÉNÉRIQUE ──────────────────────────────────────────────
async function callClaude(system, userContent, maxTokens = 2000, restaurantId = null) {
  const apiRes = await axios.post('https://api.anthropic.com/v1/messages',
    { model: 'claude-sonnet-4-20250514', max_tokens: maxTokens, system, messages: [{ role: 'user', content: userContent }] },
    { headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' }, timeout: 0 }
  );
  if (restaurantId) {
    const r = getRestaurant(restaurantId);
    r.tokens_used += (apiRes.data.usage.input_tokens + apiRes.data.usage.output_tokens);
  }
  return apiRes.data.content?.[0]?.text || '';
}

// ─── AGENT WEB DESIGNER ───────────────────────────────────────────────────────
async function runAgentWebDesigner(d, photos, plats, tpl, restaurantId) {
  console.log('🎨 Agent Web Designer...');
  const photosDesc = photos.map((p, i) => `Photo ${i+1}: ${p.description || 'sans description'} → URL: ${p.url}`).join('\n');
  const prompt = `Restaurant: ${JSON.stringify({
    nom: d.nom, cuisine: d.cuisine, concept: d.concept, histoire: d.histoire,
    clientele: d.clientele, valeurs: d.valeurs, fondateur: d.fondateur,
    avis: d.avis, reseaux: d.reseaux, adresse: d.adresse
  }, null, 2)}

Photos disponibles (${photos.length}) :
${photosDesc || 'Aucune photo'}

Plats (${plats.length}) : ${plats.map(p => p.nom).join(', ') || 'Aucun'}
Template choisi : ${tpl}

Génère la structure visuelle et les textes personnalisés pour ce restaurant.`;

  try {
    const raw = await callClaude(AGENT_WEBDESIGNER_SYSTEM, prompt, 2000, restaurantId);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    return jsonMatch ? JSON.parse(jsonMatch[0]) : {};
  } catch(e) {
    console.log('⚠️ Agent Designer fallback:', e.message);
    return {};
  }
}

// ─── AGENT SEO ────────────────────────────────────────────────────────────────
async function runAgentSEO(d, restaurantId) {
  console.log('🔍 Agent SEO...');
  const prompt = `Restaurant: ${JSON.stringify({
    nom: d.nom, cuisine: d.cuisine, concept: d.concept,
    adresse: d.adresse, tel: d.tel, email: d.email, horaires: d.horaires,
    valeurs: d.valeurs, clientele: d.clientele
  }, null, 2)}

Génère toutes les optimisations SEO local pour ce restaurant.`;

  try {
    const raw = await callClaude(AGENT_SEO_SYSTEM, prompt, 1500, restaurantId);
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    return jsonMatch ? JSON.parse(jsonMatch[0]) : {};
  } catch(e) {
    console.log('⚠️ Agent SEO fallback:', e.message);
    return {};
  }
}

// ─── AGENT DÉVELOPPEUR — génère le HTML final ────────────────────────────────
async function generatePage(type, d, plats, photos, tpl, designData = {}, seoData = {}) {
  const t = TEMPLATES[tpl] || TEMPLATES.elegant;
  const nom = d.nom || 'Le Restaurant';

  // Sélection intelligente des photos par contexte
  const findPhoto = (...keywords) => {
    for (const kw of keywords) {
      const found = photos.find(p => new RegExp(kw, 'i').test(p.description || ''));
      if (found) return found.url;
    }
    return null;
  };
  const photoHero    = findPhoto('hero','accueil','facade','exterieur','devanture') || photos[0]?.url || null;
  const photoCuisine = findPhoto('cuisine','chef','cuisson','kitchen')              || photos[1]?.url || null;
  const photoAmbiance= findPhoto('salle','ambiance','interieur','decor','table')   || photos[2]?.url || null;
  const photoEquipe  = findPhoto('equipe','team','staff','personnel')               || photoCuisine;

  const platsAvecAR = plats.filter(p => p.has3D);

  // Construire le contexte riche pour chaque page
  const contexteCommun = `
TEMPLATE: ${t.name} — ${t.style}
CSS :root { ${t.cssVars} }
FONTS: @import url('https://fonts.googleapis.com/css2?family=${t.googleFonts}&display=swap');

DONNÉES RESTAURANT :
- Nom: ${nom}
- Cuisine: ${d.cuisine || ''}
- Concept: ${d.concept || ''}
- Histoire: ${d.histoire || ''}
- Clientèle cible: ${d.clientele || ''}
- Valeurs: ${d.valeurs || ''}
- Adresse: ${d.adresse || ''}
- Téléphone: ${d.tel || ''}
- Email: ${d.email || ''}
- Horaires: ${d.horaires || ''}
- Fondateur/Chef: ${d.fondateur ? JSON.stringify(d.fondateur) : 'non renseigné'}
- Avis clients: ${d.avis ? JSON.stringify(d.avis) : 'aucun'}
- Réseaux sociaux: ${d.reseaux ? JSON.stringify(d.reseaux) : 'aucun'}

TEXTES PERSONNALISÉS (Agent Designer) :
- Accroche hero: "${designData.texte_hero || nom}"
- Sous-titre hero: "${designData.sous_titre_hero || d.cuisine || ''}"
- Section histoire: "${designData.sections_contenu?.histoire || d.histoire || ''}"

SEO (Agent SEO) :
- Title: "${seoData.title_tag || nom}"
- Meta description: "${seoData.meta_description || ''}"
- Schema JSON-LD: ${seoData.schema_restaurant ? JSON.stringify(seoData.schema_restaurant) : 'null'}

PHOTOS DISPONIBLES :
${photos.map((p,i) => `- Photo ${i+1}: ${p.description || 'sans titre'} → ${p.url}`).join('\n') || '(aucune photo)'}
${d.logo ? `- Logo: ${d.logo}` : ''}

RÈGLES TECHNIQUES :
- HTML complet DOCTYPE→/html, CSS inline dans <style>
- Responsive (breakpoint 768px)
- Nav fixe : [liens gauche][logo/nom centré][liens+CTA droite]
- Footer 3 colonnes avec infos contact + réseaux sociaux
- Animations CSS légères (fadeUp au scroll)
- Lazy loading sur toutes les images avec fallback couleur
- model-viewer depuis https://unpkg.com/@google/model-viewer/dist/model-viewer.min.js
- Formulaires via FormSubmit (action="https://formsubmit.co/${d.email || 'contact@restaurant.com'}")
- Schema.org JSON-LD dans <head> si fourni
- ZÉRO lorem ipsum — uniquement des vraies données
- Crédit footer: <a href="https://evoresto.com" style="opacity:0.3;font-size:0.65rem;color:inherit;text-decoration:none">Menu AR · EvoResto</a>
- Si une section n'a pas de données → ne pas l'inclure
- Répondre UNIQUEMENT entre \`\`\`html et \`\`\``;

  const pagePrompts = {
    index: `${contexteCommun}

GÉNÈRE LA PAGE ACCUEIL (index.html) avec ces sections DANS L'ORDRE :
1. NAV fixe
2. HERO plein écran${photoHero ? ` → background-image: url('${photoHero}')` : ' → dégradé selon template'}, overlay sombre, accroche "${designData.texte_hero || nom}" en grand, sous-titre "${designData.sous_titre_hero || d.cuisine || ''}", bouton CTA "Réserver" et "Voir la carte"
3. PRÉSENTATION du restaurant — utiliser l'histoire et le concept${photoAmbiance ? `, avec photo: ${photoAmbiance}` : ''}
4. ${d.valeurs ? `VALEURS / ENGAGEMENTS — mettre en avant: "${d.valeurs}"` : ''}
${platsAvecAR.length ? `5. PLATS SIGNATURE AR — ${platsAvecAR.slice(0,3).map(p=>`"${p.nom}" (${p.prix||''}€)`).join(', ')} — bouton "Voir en AR"` : plats.length ? `5. PLATS SIGNATURE — ${plats.slice(0,3).map(p=>`"${p.nom}" (${p.prix||''}€)`).join(', ')}` : ''}
${photoCuisine ? `6. SECTION VISUELLE — photo pleine largeur: ${photoCuisine}` : ''}
${d.fondateur ? `7. NOTRE CHEF — ${JSON.stringify(d.fondateur)}${photoEquipe ? `, photo: ${photoEquipe}` : ''}` : ''}
${d.avis && d.avis.length > 0 ? `8. TÉMOIGNAGES — afficher les ${d.avis.length} avis en cards: ${JSON.stringify(d.avis)}` : ''}
${photos.length > 3 ? `9. GALERIE PHOTOS — grid des photos restantes: ${photos.slice(3).map(p=>p.url).join(', ')}` : ''}
10. CTA RÉSERVATION — bouton proéminent
11. FOOTER`,

    carte: `${contexteCommun}

GÉNÈRE LA PAGE CARTE (carte.html) avec :
1. NAV
2. MINI-HERO 40vh — titre "Notre Carte" ou "La Carte de ${nom}"${photoHero ? ` background: url('${photoHero}')` : ''}
3. INTRO MENU — "${designData.sections_contenu?.accroche_menu || 'Découvrez nos créations culinaires'}"
4. LISTE DES PLATS — pour chaque plat, layout [gauche: infos texte] [droite 300px: model-viewer si AR, sinon img si photo, sinon placeholder]:

MODEL-VIEWER AR :
<model-viewer src="{glb}" ios-src="{usdz}" ar ar-modes="scene-viewer quick-look webxr" camera-controls auto-rotate shadow-intensity="1" environment-image="neutral" exposure="1" loading="eager" scale="0.2 0.2 0.2" style="width:100%;height:280px;--poster-color:transparent"></model-viewer>

PLATS À AFFICHER :
${plats.length ? plats.map(p=>`
Catégorie: ${p.categorie||'Plat'}
Nom: "${p.nom}"
Description: "${p.description||'Un délice culinaire'}"
Prix: ${p.prix||''}€
${p.has3D ? `AR: GLB=${p.glbUrl} USDZ=${p.usdzUrl||''}` : p.photo ? `Photo: ${p.photo}` : 'Pas de visuel'}
`).join('---\n') : 'Aucun plat renseigné — créer 3 exemples fictifs cohérents avec la cuisine'}
5. FOOTER`,

    apropos: `${contexteCommun}

GÉNÈRE LA PAGE À PROPOS (apropos.html) avec :
1. NAV
2. HERO — titre "Notre Histoire" ou "L'histoire de ${nom}"${photoAmbiance ? ` background: url('${photoAmbiance}')` : ''}
3. HISTOIRE DU RESTAURANT — texte long et engageant basé sur: "${d.histoire || d.concept || nom}"
   Utiliser 3-4 paragraphes, raconter l'histoire avec émotion
${d.fondateur ? `4. SECTION CHEF/FONDATEUR — portrait avec photo${photoEquipe ? ` (${photoEquipe})` : ''}, nom: "${typeof d.fondateur === 'object' ? d.fondateur.nom : d.fondateur}", rôle: "${typeof d.fondateur === 'object' ? d.fondateur.role : 'Chef'}", biographie: "${typeof d.fondateur === 'object' ? d.fondateur.bio || '' : ''}", passion: "${typeof d.fondateur === 'object' ? d.fondateur.passion || '' : ''}"` : ''}
${d.valeurs ? `5. NOS VALEURS — mettre en avant avec des icônes et des descriptions: "${d.valeurs}"` : ''}
${photos.length > 1 ? `6. GALERIE — ${photos.slice(0,6).map(p=>`${p.description||'photo'}: ${p.url}`).join(' | ')}` : ''}
7. FOOTER`,

    contact: `${contexteCommun}

GÉNÈRE LA PAGE CONTACT (contact.html) avec :
1. NAV
2. HERO mini — titre "Nous Trouver" ou "Réserver"
3. GRILLE PRINCIPALE — [gauche: toutes les infos] [droite: formulaire de réservation]

INFORMATIONS À AFFICHER :
- Adresse: "${d.adresse || 'À compléter'}"
- Téléphone: "${d.tel || ''}"
- Email: "${d.email || ''}"
- Horaires: "${d.horaires || ''}"
${d.reseaux ? `- Réseaux: ${JSON.stringify(d.reseaux)}` : ''}

FORMULAIRE (${d.email ? `action="https://formsubmit.co/${d.email}"` : 'sans action'}) :
- Prénom / Nom
- Email
- Téléphone  
- Date souhaitée
- Nombre de personnes
- Message / demande spéciale
- Bouton "Envoyer ma réservation"
4. SECTION LOCALISATION — bloc élégant avec l'adresse mise en valeur, lien Google Maps si adresse disponible
5. FOOTER`
  };

  const text = await callClaude(AGENT_DEV_SYSTEM, pagePrompts[type], 10000, d.restaurantId || 'anon');
  const match = text.match(/```html[\s\S]*?\n([\s\S]*?)\n?```/);
  return match ? match[1] : text.replace(/```html|```/g, '').trim();
}

app.post('/api/generate-site', async (req, res) => {
  try {
    const d = req.body;
    const tpl = d.templateId || getRestaurant(d.restaurantId || 'anon').selectedTemplate || 'elegant';
    const photos = (d.photos_descriptions || []).filter(p => p.url && p.url.startsWith('http'));
    const menuPlats = d.menu_plats || [];
    const plats3D = d.plats_3d || [];

    // Associer les modèles 3D aux plats du menu
    const platsAssocies = menuPlats.map(mp => {
      const match = plats3D.find(p3 => {
        const n1 = (mp.nom || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const n2 = (p3.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        return n1 === n2 || n1.includes(n2) || n2.includes(n1);
      });
      return { ...mp, glbUrl: match?.glbUrl || null, usdzUrl: match?.usdzUrl || null, has3D: !!match };
    });

    const restaurantId = d.restaurantId || 'anon';
    console.log(`\n🚀 Pipeline multi-agent pour "${d.nom}" (template: ${tpl})`);

    // ── ÉTAPE 1 : Agents Designer + SEO en parallèle ────────────────────────
    console.log('⚡ Lancement agents Designer & SEO en parallèle...');
    const [designData, seoData] = await Promise.all([
      runAgentWebDesigner(d, photos, platsAssocies, tpl, restaurantId),
      runAgentSEO(d, restaurantId)
    ]);
    console.log('✅ Designer & SEO terminés');

    // ── ÉTAPE 2 : Agent Développeur — génère les 4 pages en parallèle ───────
    console.log('⚡ Génération des 4 pages par l\'Agent Développeur...');
    const [indexHtml, carteHtml, aproposHtml, contactHtml] = await Promise.all([
      generatePage('index',   d, platsAssocies, photos, tpl, designData, seoData),
      generatePage('carte',   d, platsAssocies, photos, tpl, designData, seoData),
      generatePage('apropos', d, platsAssocies, photos, tpl, designData, seoData),
      generatePage('contact', d, platsAssocies, photos, tpl, designData, seoData)
    ]);
    console.log('✅ 4 pages générées');

    const pages = { 'index.html': indexHtml, 'carte.html': carteHtml, 'apropos.html': aproposHtml, 'contact.html': contactHtml };

    if (d.restaurantId) {
      const r = getRestaurant(d.restaurantId);
      r.site_html = indexHtml;
      r.site_pages = pages;
    }

    const r = getRestaurant(restaurantId);
    console.log(`✅ Site généré — tokens utilisés: ${r.tokens_used}`);

    res.json({ html: indexHtml, pages, debug: { designer: designData, seo: { title: seoData.title_tag, mots_cles: seoData.mots_cles_principaux } } });
  } catch (err) {
    console.error('Generate site error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/site-page', (req, res) => {
  const r = getRestaurant(req.query.restaurantId);
  const html = (r.site_pages || {})[req.query.page] || r.site_html || '';
  if (!html) return res.status(404).json({ error: 'Page non trouvée' });
  res.setHeader('Content-Type', 'text/html');
  res.send(html);
});

app.get('/api/restaurants', (req, res) => {
  res.json(Object.entries(restaurants).map(([id, r]) => ({ id, nom: r.collectedData.nom || 'Sans nom', tokens_used: r.tokens_used, has_site: !!r.site_html })));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ EvoResto sur http://localhost:${PORT}`));
