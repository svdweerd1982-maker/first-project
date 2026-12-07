/* ==========================================================================
   PokéValuator — Pokémon Kaart Scanner, Waarde, PSA & Set Tracker
   Data via TCGdex API v2 (Cardmarket EUR & TCGplayer USD)
   ========================================================================== */

const API_BASE = 'https://api.tcgdex.net/v2/en';
const STORAGE_COLLECTION_KEY = 'pokevaluator_collection_v1';
const STORAGE_GEMINI_KEY = 'pokevaluator_gemini_key_v1';
const USD_TO_EUR = 0.92;
const PSA_GRADING_COST_EUR = 22;

const PLACEHOLDER_CARD_SVG =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 245 337"><rect width="245" height="337" rx="14" fill="#172036"/><rect x="14" y="14" width="217" height="309" rx="10" fill="none" stroke="#334155" stroke-width="2" stroke-dasharray="6 6"/><text x="122" y="165" fill="#64748b" font-family="sans-serif" font-size="16" text-anchor="middle">Geen afbeelding</text></svg>`
  );

// Global app state
const state = {
  collection: [],
  geminiKey: '',
  uploadedPhotoDataUrl: null,
  uploadedPhotoThumb: null,
  currentCard: null,
  currentSet: null,
  currentVariants: [],
  selectedVariantIdx: 0,
  allSets: null,
  setCache: new Map(),
  cardCache: new Map(),
  activeSetDetail: null,
  activeSetFilter: 'all',
  ocrWorker: null,
};

// DOM helper
const $ = (id) => document.getElementById(id);

/* --------------------------------------------------------------------------
   Initialization
   -------------------------------------------------------------------------- */
document.addEventListener('DOMContentLoaded', () => {
  loadLocalState();
  bindNavigation();
  bindUploadAndScanner();
  bindResultControls();
  bindCollectionControls();
  bindSetsControls();
  bindSettingsControls();
  updateAiModeUI();
  renderCollection();
});

function loadLocalState() {
  try {
    const raw = localStorage.getItem(STORAGE_COLLECTION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) state.collection = parsed;
    }
  } catch (err) {
    console.warn('Kon verzameling niet laden:', err);
  }

  try {
    state.geminiKey = localStorage.getItem(STORAGE_GEMINI_KEY) || '';
    if ($('gemini-key-input')) $('gemini-key-input').value = state.geminiKey;
  } catch (err) {
    console.warn('Kon API-sleutel niet laden:', err);
  }
}

function saveCollectionToStorage() {
  try {
    localStorage.setItem(STORAGE_COLLECTION_KEY, JSON.stringify(state.collection));
  } catch (err) {
    console.warn('localStorage vol, probeer zonder eigen foto-thumbnails:', err);
    const stripped = state.collection.map((item) => ({ ...item, userPhoto: null }));
    try {
      localStorage.setItem(STORAGE_COLLECTION_KEY, JSON.stringify(stripped));
    } catch (_) {
      showToast('Opslaglimiet bereikt — exporteer je verzameling als JSON.');
    }
  }
}

/* --------------------------------------------------------------------------
   Navigation & Tabs
   -------------------------------------------------------------------------- */
function bindNavigation() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('[data-tab-jump]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      switchTab(el.dataset.tabJump);
    });
  });

  $('recognition-mode-pill').addEventListener('click', () => switchTab('settings'));
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });

  if (tabName === 'sets' && !state.allSets) {
    loadAllSets();
  }
  if (tabName === 'collection') {
    renderCollection();
  }
}

/* --------------------------------------------------------------------------
   Upload, Camera, Drag & Drop, Demo Chips & Manual Search
   -------------------------------------------------------------------------- */
function bindUploadAndScanner() {
  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  const cameraInput = $('camera-input');

  $('btn-choose-file').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  $('btn-take-photo').addEventListener('click', (e) => {
    e.stopPropagation();
    cameraInput.click();
  });

  $('btn-change-photo').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  dropzone.addEventListener('click', (e) => {
    if (!state.uploadedPhotoDataUrl && !e.target.closest('button')) {
      fileInput.click();
    }
  });

  dropzone.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !state.uploadedPhotoDataUrl) {
      e.preventDefault();
      fileInput.click();
    }
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('dragover');
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type.startsWith('image/')) {
      handlePhotoFile(file);
    }
  });

  fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handlePhotoFile(file);
    fileInput.value = '';
  });

  cameraInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handlePhotoFile(file);
    cameraInput.value = '';
  });

  $('btn-toggle-grid').addEventListener('click', () => {
    $('centering-overlay').classList.toggle('hidden');
  });

  $('btn-clear-photo').addEventListener('click', clearUploadedPhoto);

  $('btn-rescan').addEventListener('click', () => {
    if (state.uploadedPhotoDataUrl) {
      analyzeUploadedPhoto(state.uploadedPhotoDataUrl);
    }
  });

  // Manual search
  $('card-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('card-search-input').value.trim();
    if (q) searchCardsFromQuery(q);
  });

  // Quick demo cards
  document.querySelectorAll('[data-demo-id]').forEach((chip) => {
    chip.addEventListener('click', () => {
      selectCardById(chip.dataset.demoId);
    });
  });
}

async function handlePhotoFile(file) {
  try {
    const dataUrl = await readFileAsDataUrl(file);
    const resized = await resizeImageDataUrl(dataUrl, 1100, 0.88);
    const thumb = await resizeImageDataUrl(dataUrl, 160, 0.65);

    state.uploadedPhotoDataUrl = resized;
    state.uploadedPhotoThumb = thumb;

    $('uploaded-photo').src = resized;
    $('dropzone-empty').classList.add('hidden');
    $('photo-preview-wrap').classList.remove('hidden');
    $('btn-toggle-grid').classList.remove('hidden');
    $('btn-clear-photo').classList.remove('hidden');
    $('ai-vision-report').classList.add('hidden');

    await analyzeUploadedPhoto(resized);
  } catch (err) {
    console.error('Fout bij verwerken foto:', err);
    showToast('Kon de foto niet inlezen. Probeer een JPG of PNG afbeelding.');
  }
}

function clearUploadedPhoto() {
  state.uploadedPhotoDataUrl = null;
  state.uploadedPhotoThumb = null;
  $('uploaded-photo').removeAttribute('src');
  $('dropzone-empty').classList.remove('hidden');
  $('photo-preview-wrap').classList.add('hidden');
  $('centering-overlay').classList.add('hidden');
  $('btn-toggle-grid').classList.add('hidden');
  $('btn-clear-photo').classList.add('hidden');
  $('scan-status').classList.add('hidden');
  $('ai-vision-report').classList.add('hidden');
}

/* --------------------------------------------------------------------------
   Photo Analysis: Gemini Vision (optional) OR Local Tesseract.js OCR
   -------------------------------------------------------------------------- */
async function analyzeUploadedPhoto(dataUrl) {
  if (state.geminiKey) {
    await analyzeWithGeminiVision(dataUrl);
  } else {
    await analyzeWithLocalOCR(dataUrl);
  }
}

async function analyzeWithGeminiVision(dataUrl) {
  setScanStatus(true, 'Gemini AI Vision analyseert kaart...', 'Naam, nummer, set en zichtbare conditie worden bepaald');
  $('ai-vision-report').classList.add('hidden');

  try {
    const base64 = dataUrl.split(',')[1];
    const mimeMatch = dataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

    const prompt = `Je bent een expert in Pokémon TCG kaarten en PSA grading.
Analyseer deze foto van een Pokémon-kaart en antwoord ALLEEN met een geldig JSON-object (zonder markdown backticks):
{
  "name": "Exacte Engelse Pokémon-naam op de kaart (bijv. Charizard, Pikachu VMAX, Umbreon ex)",
  "cardNumber": "Kaartnummer zonder totaal (bijv. 4, 173, 215, SVP085 of leeg als onleesbaar)",
  "setTotal": "Totaal nummer achter de slash (bijv. 102, 165, 203 of leeg)",
  "setName": "Engelse naam van de Pokémon TCG set indien herkenbaar, anders leeg",
  "variant": "Holo / Reverse Holo / Normal / 1st Edition / Shadowless / Full Art / Illustration Rare",
  "estimatedCondition": "Een van: Mint (M), Near Mint (NM), Excellent (EX), Good / Lightly Played, Played (PL), Poor / Damaged",
  "estimatedPsaRange": "Bijv. PSA 8 - 9",
  "conditionNotesNl": "Korte beoordeling in het Nederlands (1-2 zinnen) over zichtbare centering, randen, hoeken en oppervlak op de foto."
}`;

    const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
    let jsonResult = null;
    let lastError = null;

    for (const model of models) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(state.geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: prompt },
                    { inline_data: { mime_type: mimeType, data: base64 } },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.1,
                responseMimeType: 'application/json',
              },
            }),
          }
        );

        if (!res.ok) {
          const errBody = await res.text();
          throw new Error(`Gemini HTTP ${res.status}: ${errBody.slice(0, 140)}`);
        }

        const payload = await res.json();
        const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const cleaned = text.replace(/```json|```/gi, '').trim();
        jsonResult = JSON.parse(cleaned);
        break;
      } catch (e) {
        lastError = e;
      }
    }

    if (!jsonResult) throw lastError || new Error('Geen geldig antwoord van Gemini.');

    // Show AI Vision condition report
    const reportEl = $('ai-vision-report');
    reportEl.innerHTML = `
      <div><strong>✨ AI Vision Herkenning:</strong> ${escapeHtml(jsonResult.name || '?')} ${
        jsonResult.cardNumber ? `<code>#${escapeHtml(jsonResult.cardNumber)}${jsonResult.setTotal ? '/' + escapeHtml(jsonResult.setTotal) : ''}</code>` : ''
      } ${jsonResult.setName ? `· ${escapeHtml(jsonResult.setName)}` : ''}</div>
      <div style="margin-top:0.35rem;">
        <strong>Zichtbare staat:</strong> ${escapeHtml(jsonResult.estimatedCondition || 'Near Mint (NM)')}
        ${jsonResult.estimatedPsaRange ? ` · <strong>Geschatte PSA-range:</strong> ${escapeHtml(jsonResult.estimatedPsaRange)}` : ''}
      </div>
      ${jsonResult.conditionNotesNl ? `<div style="margin-top:0.25rem;color:#cbd5e1;">${escapeHtml(jsonResult.conditionNotesNl)}</div>` : ''}
    `;
    reportEl.classList.remove('hidden');

    // Sync condition dropdown with AI estimate
    applyConditionLabel(jsonResult.estimatedCondition);

    // Search TCGdex with parsed AI fields
    const queryStr = [jsonResult.name, jsonResult.cardNumber ? `${jsonResult.cardNumber}${jsonResult.setTotal ? '/' + jsonResult.setTotal : ''}` : '']
      .filter(Boolean)
      .join(' ');
    $('card-search-input').value = queryStr;

    setScanStatus(true, 'Kaart opzoeken in database...', `Zoeken naar "${queryStr}"`);
    await searchCardsStructured({
      name: jsonResult.name || '',
      localId: jsonResult.cardNumber || '',
      setTotal: jsonResult.setTotal || '',
      setName: jsonResult.setName || '',
      autoSelectBest: true,
    });
    setScanStatus(false);
  } catch (err) {
    console.warn('Gemini Vision mislukt, schakel over naar lokale OCR:', err);
    showToast('Gemini Vision fout — valt terug op lokale OCR-scan.');
    await analyzeWithLocalOCR(dataUrl);
  }
}

async function analyzeWithLocalOCR(dataUrl) {
  setScanStatus(true, 'Foto wordt uitgelezen (lokale OCR)...', 'Eerste keer kan ~5 sec duren om de scanner te laden');

  if (typeof Tesseract === 'undefined') {
    setScanStatus(false);
    showToast('OCR-bibliotheek nog niet geladen. Typ de kaartnaam handmatig hieronder.');
    return;
  }

  try {
    const img = await loadImage(dataUrl);

    // Crop top strip (name + HP) and bottom strip (card number like 173/165)
    const topCrop = createPreprocessedCrop(img, 0.03, 0.02, 0.94, 0.20, 2);
    const bottomCrop = createPreprocessedCrop(img, 0.02, 0.78, 0.96, 0.21, 2);

    setScanStatus(true, 'Kaartnaam en nummer herkennen...', 'Boven- en onderkant van de kaart worden gescand');

    const [topRes, bottomRes] = await Promise.all([
      Tesseract.recognize(topCrop, 'eng'),
      Tesseract.recognize(bottomCrop, 'eng'),
    ]);

    const topText = topRes?.data?.text || '';
    const bottomText = bottomRes?.data?.text || '';
    let parsed = parseOcrCardText(topText, bottomText);

    // Fallback full scan if name wasn't found in top strip (e.g. rotated or zoomed-out photo)
    if (!parsed.name && !parsed.localId) {
      setScanStatus(true, 'Uitgebreide scan uitvoeren...', 'Volledige foto wordt gecontroleerd');
      const fullCanvas = createPreprocessedCrop(img, 0, 0, 1, 1, 1.3);
      const fullRes = await Tesseract.recognize(fullCanvas, 'eng');
      const fullText = fullRes?.data?.text || '';
      parsed = parseOcrCardText(fullText, fullText);
    }

    const searchDisplay = [
      parsed.name,
      parsed.localId ? (parsed.setTotal ? `${parsed.localId}/${parsed.setTotal}` : parsed.localId) : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (searchDisplay) {
      $('card-search-input').value = searchDisplay;
      setScanStatus(true, 'Matches zoeken in TCGdex...', `Herkend: "${searchDisplay}"`);
      await searchCardsStructured({
        name: parsed.name,
        localId: parsed.localId,
        setTotal: parsed.setTotal,
        autoSelectBest: true,
      });
      setScanStatus(false);
    } else {
      setScanStatus(false);
      showToast('Tekst lastig leesbaar op foto. Typ de kaartnaam of het nummer hieronder (of activeer gratis Gemini AI Vision).');
    }
  } catch (err) {
    console.error('OCR fout:', err);
    setScanStatus(false);
    showToast('Lokale scan mislukt — zoek de kaart hieronder op naam of nummer.');
  }
}

function createPreprocessedCrop(img, xRatio, yRatio, wRatio, hRatio, scale = 1.5) {
  const sx = Math.floor(img.width * xRatio);
  const sy = Math.floor(img.height * yRatio);
  const sw = Math.max(10, Math.floor(img.width * wRatio));
  const sh = Math.max(10, Math.floor(img.height * hRatio));

  const canvas = document.createElement('canvas');
  canvas.width = Math.min(1400, Math.round(sw * scale));
  canvas.height = Math.min(900, Math.round(sh * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  // Enhance contrast & grayscale for cleaner OCR on glossy holo cards
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = imgData.data;
  const contrast = 1.35;
  const intercept = 128 * (1 - contrast);
  for (let i = 0; i < d.length; i += 4) {
    const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const adj = Math.max(0, Math.min(255, gray * contrast + intercept));
    d[i] = d[i + 1] = d[i + 2] = adj;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

function parseOcrCardText(topText, bottomText) {
  const combinedBottom = `${bottomText}\n${topText}`;

  // 1. Extract card number like 173/165, 025/198, 4/102, TG05/TG30, GG70/GG70, SV049/SV122
  let localId = '';
  let setTotal = '';

  const slashMatch = combinedBottom.match(/\b([A-Za-z]{0,3}\d{1,3})\s*\/\s*([A-Za-z]{0,3}\d{1,3})\b/);
  if (slashMatch) {
    localId = slashMatch[1].toUpperCase();
    setTotal = slashMatch[2].replace(/^[A-Za-z]+/, '');
  } else {
    // Check promo formats: SWSH123, SVP 085, SM123, XY45
    const promoMatch = combinedBottom.match(/\b(SWSH|SVP|SM|XY|BW)\s*0*(\d{1,3})\b/i);
    if (promoMatch) {
      localId = `${promoMatch[1].toUpperCase()}${promoMatch[2]}`;
    }
  }

  // 2. Extract Pokémon name from topText
  const noiseWords = new Set([
    'BASIC', 'STAGE', 'STAGE1', 'STAGE2', 'EVOLVES', 'FROM', 'HP', 'POKEMON',
    'TRAINER', 'ITEM', 'SUPPORTER', 'STADIUM', 'ENERGY', 'VSTAR', 'VMAX', 'VUNION',
    'PUT', 'ONTO', 'THE', 'ACTIVE', 'CARD', 'RULE', 'BOX', 'TERA', 'RADIANT',
    'ANCIENT', 'FUTURE', 'ILLUS', 'NINTENDO', 'CREATURES', 'GAMEFREAK', 'WIZARDS',
  ]);

  const lines = topText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 3);

  let bestName = '';
  for (const line of lines) {
    // Strip HP and trailing numbers like "Charizard HP 120" or "Pikachu 60 HP"
    let cleaned = line
      .replace(/\bHP\s*\d+\b/gi, '')
      .replace(/\b\d+\s*HP\b/gi, '')
      .replace(/[^A-Za-z\s'\-éÉ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const words = cleaned
      .split(' ')
      .filter((w) => w.length >= 2 && !noiseWords.has(w.toUpperCase()));

    if (words.length > 0) {
      // Keep first 1-2 meaningful words as Pokémon name
      const candidate = words.slice(0, 2).join(' ');
      if (candidate.length >= 3) {
        bestName = candidate;
        break;
      }
    }
  }

  return { name: bestName, localId, setTotal };
}

function setScanStatus(visible, title = '', detail = '') {
  const el = $('scan-status');
  if (!visible) {
    el.classList.add('hidden');
    return;
  }
  $('scan-status-title').textContent = title;
  $('scan-status-detail').textContent = detail;
  el.classList.remove('hidden');
}

/* --------------------------------------------------------------------------
   TCGdex Search & Card Fetching
   -------------------------------------------------------------------------- */
async function searchCardsFromQuery(rawQuery) {
  const q = rawQuery.trim();
  if (!q) return;

  // Direct ID shortcut (e.g. "base1-4", "sv03.5-199")
  if (/^[a-z0-9.]+-[a-z0-9]+$/i.test(q)) {
    const ok = await selectCardById(q.toLowerCase());
    if (ok) return;
  }

  // Parse query into name + optional number/total (e.g., "Charizard 4/102" or "Pikachu 173")
  let name = q;
  let localId = '';
  let setTotal = '';

  const slash = q.match(/\b([A-Za-z]{0,3}\d{1,3})\s*\/\s*(\d{1,3})\b/);
  if (slash) {
    localId = slash[1];
    setTotal = slash[2];
    name = q.replace(slash[0], '').trim();
  } else {
    const numMatch = q.match(/(?:^|\s)#?([A-Za-z]{0,3}\d{1,3})$/);
    if (numMatch && q.replace(numMatch[0], '').trim().length >= 2) {
      localId = numMatch[1];
      name = q.replace(numMatch[0], '').trim();
    }
  }

  await searchCardsStructured({ name, localId, setTotal, autoSelectBest: false });
}

async function searchCardsStructured({ name = '', localId = '', setTotal = '', setName = '', autoSelectBest = false }) {
  const matchesSection = $('matches-section');
  const matchesGrid = $('matches-grid');
  matchesSection.classList.remove('hidden');
  matchesGrid.innerHTML = `<div class="muted small" style="grid-column:1/-1;padding:0.5rem 0;">Kaarten zoeken in TCGdex...</div>`;

  try {
    let results = [];
    const cleanName = name.trim();
    const cleanLocal = localId.trim();

    // Strategy 1: Name + localId
    if (cleanName && cleanLocal) {
      results = await fetchCardsQuery({ name: cleanName, localId: cleanLocal });
      // Try unpadded / padded variants (e.g. "004" vs "4" or "025" vs "25")
      if (results.length === 0 && /^\d+$/.test(cleanLocal)) {
        const unpadded = String(parseInt(cleanLocal, 10));
        const padded = unpadded.padStart(3, '0');
        const alt = unpadded === cleanLocal ? padded : unpadded;
        results = await fetchCardsQuery({ name: cleanName, localId: alt });
      }
    }

    // Strategy 2: Name only
    if (results.length === 0 && cleanName) {
      results = await fetchCardsQuery({ name: cleanName });
    }

    // Strategy 3: First word of name (if OCR appended extra word)
    if (results.length === 0 && cleanName.includes(' ')) {
      const firstWord = cleanName.split(/\s+/)[0];
      if (firstWord.length >= 3) {
        results = await fetchCardsQuery(
          cleanLocal ? { name: firstWord, localId: cleanLocal } : { name: firstWord }
        );
        if (results.length === 0 && cleanLocal) {
          results = await fetchCardsQuery({ name: firstWord });
        }
      }
    }

    // Strategy 4: localId only
    if (results.length === 0 && cleanLocal) {
      results = await fetchCardsQuery({ localId: cleanLocal });
    }

    // Filter out digital Pokémon TCG Pocket (/tcgp/) cards when physical cards exist
    const physical = results.filter((c) => !isPocketCard(c));
    let finalList = physical.length > 0 ? physical : results;

    // Sort/prioritize by exact localId match & setName hint
    if (cleanLocal || setName) {
      const targetNum = cleanLocal.replace(/^0+/, '').toLowerCase();
      const setHint = setName.toLowerCase();
      finalList = [...finalList].sort((a, b) => {
        const score = (c) => {
          let s = 0;
          if (targetNum && String(c.localId || '').replace(/^0+/, '').toLowerCase() === targetNum) s += 10;
          if (c.image) s += 2;
          if (setHint && c.id?.toLowerCase().includes(setHint.slice(0, 4))) s += 3;
          return s;
        };
        return score(b) - score(a);
      });
    }

    // Limit displayed candidates to keep UI snappy
    const displayed = finalList.slice(0, 36);
    renderMatchCandidates(displayed, finalList.length);

    if (displayed.length === 0) {
      matchesGrid.innerHTML = `<div class="muted small" style="grid-column:1/-1;padding:0.5rem 0;">Geen kaarten gevonden voor deze zoekopdracht. Probeer alleen de Pokémon-naam (bijv. <code>Pikachu</code> of <code>Charizard</code>).</div>`;
      return;
    }

    // If setTotal hint exists and multiple candidates match, check top 5 to see which matches setTotal
    if (autoSelectBest || displayed.length === 1) {
      let bestId = displayed[0].id;
      if (setTotal && displayed.length > 1) {
        const topSlice = displayed.slice(0, 6);
        const detailed = await Promise.all(topSlice.map((c) => fetchCardDetails(c.id).catch(() => null)));
        const exactSetMatch = detailed.find(
          (d) =>
            d &&
            (String(d.set?.cardCount?.official) === String(setTotal) ||
              String(d.set?.cardCount?.total) === String(setTotal))
        );
        if (exactSetMatch) bestId = exactSetMatch.id;
      }
      await selectCardById(bestId);
    }
  } catch (err) {
    console.error('Zoekfout:', err);
    matchesGrid.innerHTML = `<div class="muted small" style="grid-column:1/-1;padding:0.5rem 0;">Fout bij verbinden met de kaartdatabase. Controleer je internetverbinding.</div>`;
  }
}

async function fetchCardsQuery(params) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v) qs.set(k, v);
  });
  const res = await fetch(`${API_BASE}/cards?${qs.toString()}`);
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

function isPocketCard(card) {
  if (!card) return false;
  if (typeof card.image === 'string' && card.image.includes('/tcgp/')) return true;
  if (typeof card.id === 'string' && /^[AB]\d[a-z]?-/i.test(card.id)) return true;
  return false;
}

function renderMatchCandidates(cards, totalCount) {
  const grid = $('matches-grid');
  $('matches-count').textContent = totalCount > cards.length ? `${cards.length} van ${totalCount}` : `${totalCount} gevonden`;

  grid.innerHTML = cards
    .map((c) => {
      const imgUrl = c.image ? `${c.image}/low.webp` : PLACEHOLDER_CARD_SVG;
      const isSelected = state.currentCard && state.currentCard.id === c.id;
      const setCode = (c.id || '').split('-')[0].toUpperCase();
      return `
        <button type="button" class="match-card ${isSelected ? 'selected' : ''}" data-card-id="${escapeAttr(c.id)}">
          <img src="${escapeAttr(imgUrl)}" alt="${escapeAttr(c.name)}" loading="lazy" onerror="this.onerror=null;this.src='${PLACEHOLDER_CARD_SVG}'" />
          <div class="match-card-name" title="${escapeAttr(c.name)}">${escapeHtml(c.name)}</div>
          <div class="match-card-meta">${escapeHtml(setCode)} · #${escapeHtml(c.localId || '?')}</div>
        </button>
      `;
    })
    .join('');

  grid.querySelectorAll('.match-card').forEach((btn) => {
    btn.addEventListener('click', () => selectCardById(btn.dataset.cardId));
  });
}

async function fetchCardDetails(cardId) {
  if (state.cardCache.has(cardId)) return state.cardCache.get(cardId);
  const res = await fetch(`${API_BASE}/cards/${encodeURIComponent(cardId)}`);
  if (!res.ok) throw new Error(`Kaart ${cardId} niet gevonden`);
  const data = await res.json();
  state.cardCache.set(cardId, data);
  return data;
}

async function fetchSetDetails(setId) {
  if (state.setCache.has(setId)) return state.setCache.get(setId);
  const res = await fetch(`${API_BASE}/sets/${encodeURIComponent(setId)}`);
  if (!res.ok) throw new Error(`Set ${setId} niet gevonden`);
  const data = await res.json();
  state.setCache.set(setId, data);
  return data;
}

async function selectCardById(cardId) {
  $('result-empty').classList.add('hidden');
  $('result-content').classList.add('hidden');
  $('result-loading').classList.remove('hidden');

  // Highlight selected match card if visible
  document.querySelectorAll('.match-card').forEach((el) => {
    el.classList.toggle('selected', el.dataset.cardId === cardId);
  });

  try {
    const card = await fetchCardDetails(cardId);
    let setDetail = null;
    if (card.set?.id) {
      setDetail = await fetchSetDetails(card.set.id).catch(() => null);
    }

    state.currentCard = card;
    state.currentSet = setDetail;
    state.currentVariants = extractCardVariants(card);
    state.selectedVariantIdx = 0;

    renderCardResult();
    $('result-loading').classList.add('hidden');
    $('result-content').classList.remove('hidden');

    // On narrow mobile screens, smoothly scroll to the evaluation
    if (window.innerWidth < 980) {
      $('result-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return true;
  } catch (err) {
    console.error('Fout bij laden kaartdetails:', err);
    $('result-loading').classList.add('hidden');
    $('result-empty').classList.remove('hidden');
    showToast('Kon kaartdetails niet ophalen.');
    return false;
  }
}

/* --------------------------------------------------------------------------
   Pricing Extraction & PSA Valuation Model
   -------------------------------------------------------------------------- */
function extractCardVariants(card) {
  const variants = [];

  if (Array.isArray(card.variants_detailed) && card.variants_detailed.length > 0) {
    card.variants_detailed.forEach((v, idx) => {
      const labelParts = [];
      if (v.type) labelParts.push(capitalize(v.type));
      if (v.subtype && v.subtype !== 'standard') labelParts.push(capitalize(v.subtype));
      if (Array.isArray(v.stamp) && v.stamp.length > 0) {
        labelParts.push(v.stamp.map((s) => capitalize(s.replace(/-/g, ' '))).join(', '));
      }
      const label = labelParts.join(' · ') || `Variant ${idx + 1}`;
      const metrics = parsePricingObject(v.pricing, v.type);
      variants.push({
        label,
        type: v.type || 'normal',
        isFirstEd: Array.isArray(v.stamp) && v.stamp.some((s) => s.includes('1st')),
        isShadowless: v.subtype === 'shadowless',
        metrics,
      });
    });
  }

  // Fallback to root pricing object if variants_detailed empty or has no prices
  const hasAnyDetailedPrice = variants.some((v) => v.metrics.baseEur > 0);
  if (variants.length === 0 || !hasAnyDetailedPrice) {
    const rootMetrics = parsePricingObject(card.pricing, 'standard');
    if (variants.length === 0) {
      variants.push({
        label: 'Standaard marktprijs',
        type: 'standard',
        isFirstEd: false,
        isShadowless: false,
        metrics: rootMetrics,
      });
    } else if (rootMetrics.baseEur > 0) {
      variants[0].metrics = rootMetrics;
    }
  }

  // Prefer a variant with actual pricing data first (usually Unlimited/Standard before exotic stamps)
  const pricedIdx = variants.findIndex((v) => v.metrics.baseEur > 0);
  if (pricedIdx > 0) {
    const [picked] = variants.splice(pricedIdx, 1);
    variants.unshift(picked);
  }

  return variants;
}

function parsePricingObject(pricing, variantType = '') {
  const cm = pricing?.cardmarket || null;
  const tcg = pricing?.tcgplayer || null;

  const isHolo = String(variantType).toLowerCase().includes('holo') && !String(variantType).toLowerCase().includes('reverse');
  const isReverse = String(variantType).toLowerCase().includes('reverse');

  // Cardmarket EUR values
  let cmTrend = null;
  let cmLow = null;
  let cmAvg30 = null;
  if (cm) {
    if (isReverse) {
      cmTrend = pickNumber(cm['trend-holo'], cm['avg30-holo'], cm['avg-holo'], cm.trend, cm.avg30, cm.avg);
      cmLow = pickNumber(cm['low-holo'], cm.low);
      cmAvg30 = pickNumber(cm['avg30-holo'], cm['avg-holo'], cm.avg30, cm.avg);
    } else {
      cmTrend = pickNumber(cm.trend, cm.avg30, cm.avg, cm['trend-holo'], cm.low);
      cmLow = pickNumber(cm.low, cm['low-holo']);
      cmAvg30 = pickNumber(cm.avg30, cm.avg, cm['avg30-holo']);
    }
  }

  // TCGplayer USD values
  let tcgMarket = null;
  let tcgLow = null;
  let tcgMid = null;
  if (tcg) {
    const preferredKeys = isReverse
      ? ['reverse-holofoil', 'reverseHolofoil', 'holofoil', 'normal']
      : isHolo
      ? ['holofoil', '1stEditionHolofoil', 'unlimitedHolofoil', 'normal', 'reverse-holofoil']
      : ['normal', 'holofoil', 'unlimitedHolofoil', 'reverse-holofoil', '1stEditionHolofoil'];

    let bucket = null;
    for (const k of preferredKeys) {
      if (tcg[k] && typeof tcg[k] === 'object') {
        bucket = tcg[k];
        break;
      }
    }
    if (!bucket) {
      bucket = Object.values(tcg).find((val) => val && typeof val === 'object' && ('marketPrice' in val || 'midPrice' in val));
    }
    if (bucket) {
      tcgMarket = pickNumber(bucket.marketPrice, bucket.midPrice, bucket.lowPrice);
      tcgLow = pickNumber(bucket.lowPrice, bucket.directLowPrice);
      tcgMid = pickNumber(bucket.midPrice, bucket.marketPrice);
    }
  }

  const baseEur = pickNumber(cmTrend, cmAvg30, cmLow, tcgMarket ? tcgMarket * USD_TO_EUR : null) || 0;
  const updatedRaw = cm?.updated || tcg?.updated || null;

  return {
    cmTrend,
    cmLow,
    cmAvg30,
    tcgMarket,
    tcgLow,
    tcgMid,
    baseEur,
    updatedRaw,
    sourceLabel: cmTrend ? 'Cardmarket trendprijs (EUR)' : tcgMarket ? 'TCGplayer omgerekend naar EUR' : 'Geen recente verkoopprijs bekend',
  };
}

function getCardEraInfo(card, setDetail) {
  const release = setDetail?.releaseDate || '';
  const year = release ? parseInt(release.slice(0, 4), 10) : null;
  const serieId = (setDetail?.serie?.id || '').toLowerCase();

  if ((year && year <= 2003) || ['base', 'neo', 'gym', 'ecard'].includes(serieId)) {
    return { key: 'vintage', label: 'Vintage (WOTC 1999–2003)', m8: 1.75, m9: 3.6, m10: 12.5, min8: 25, min9: 45, min10: 110 };
  }
  if ((year && year <= 2011) || ['ex', 'dp', 'pl', 'hgss', 'pop'].includes(serieId)) {
    return { key: 'classic', label: 'Classic Era (2004–2011)', m8: 1.45, m9: 2.75, m10: 7.5, min8: 18, min9: 34, min10: 75 };
  }
  if ((year && year <= 2019) || ['bw', 'xy', 'sm'].includes(serieId)) {
    return { key: 'mid', label: 'Mid-Era (2012–2019)', m8: 1.2, m9: 1.85, m10: 4.2, min8: 14, min9: 24, min10: 48 };
  }
  return { key: 'modern', label: 'Modern Era (2020+)', m8: 1.0, m9: 1.28, m10: 2.75, min8: 10, min9: 16, min10: 32 };
}

function estimatePsaValues(baseEur, card, setDetail, variant) {
  if (!baseEur || baseEur <= 0) {
    return { psa8: null, psa9: null, psa10: null, era: getCardEraInfo(card, setDetail) };
  }

  const era = getCardEraInfo(card, setDetail);
  const rarity = (card.rarity || '').toLowerCase();

  // Rarity & special stamp bonus multiplier
  let rarityBoost = 1.0;
  if (/secret|hyper|illustration|special|shiny|gold|rainbow|ultra|amazing|ace/i.test(rarity)) {
    rarityBoost = 1.15;
  } else if (/common|uncommon/i.test(rarity)) {
    rarityBoost = 0.85;
  }

  if (variant?.isFirstEd || variant?.isShadowless) {
    rarityBoost *= 1.3;
  }

  // Very high value raw cards scale slightly more conservatively at the top end
  const highEndDamping = baseEur > 400 ? 0.85 : baseEur > 150 ? 0.92 : 1.0;

  const psa8 = Math.max(era.min8, baseEur * era.m8 * (0.9 + rarityBoost * 0.1));
  const psa9 = Math.max(era.min9, psa8 * 1.18, baseEur * era.m9 * rarityBoost * highEndDamping);
  const psa10 = Math.max(era.min10, psa9 * 1.45, baseEur * era.m10 * rarityBoost * highEndDamping);

  return { psa8, psa9, psa10, era };
}

/* --------------------------------------------------------------------------
   Render Card Result & Valuation Controls
   -------------------------------------------------------------------------- */
function bindResultControls() {
  $('variant-select').addEventListener('change', (e) => {
    state.selectedVariantIdx = parseInt(e.target.value, 10) || 0;
    updateValuationDisplay();
  });

  $('condition-select').addEventListener('change', () => {
    updateValuationDisplay();
  });

  ['pg-centering', 'pg-corners', 'pg-edges', 'pg-surface'].forEach((id) => {
    $(id).addEventListener('input', updatePreGradingScore);
  });

  $('btn-save-collection').addEventListener('click', saveCurrentCardToCollection);

  $('btn-open-set-checklist').addEventListener('click', () => {
    if (state.currentCard?.set?.id) {
      openSetDetail(state.currentCard.set.id);
    }
  });
}

function renderCardResult() {
  const card = state.currentCard;
  const setDetail = state.currentSet;
  if (!card) return;

  const highImg = card.image ? `${card.image}/high.webp` : PLACEHOLDER_CARD_SVG;
  const imgEl = $('res-card-img');
  imgEl.src = highImg;
  imgEl.onerror = () => {
    imgEl.onerror = null;
    imgEl.src = card.image ? `${card.image}/high.png` : PLACEHOLDER_CARD_SVG;
  };

  const era = getCardEraInfo(card, setDetail);
  const officialTotal = setDetail?.cardCount?.official || card.set?.cardCount?.official || '?';

  // Badges
  const badges = [];
  if (card.rarity) badges.push(`<span class="meta-badge rarity">★ ${escapeHtml(card.rarity)}</span>`);
  badges.push(`<span class="meta-badge">#${escapeHtml(card.localId || '?')} / ${escapeHtml(officialTotal)}</span>`);
  badges.push(`<span class="meta-badge era">${escapeHtml(era.label)}</span>`);
  $('res-badges').innerHTML = badges.join('');

  $('res-card-name').textContent = card.name || 'Onbekende kaart';
  const subParts = [
    card.set?.name,
    card.hp ? `${card.hp} HP` : null,
    card.illustrator ? `Illus. ${card.illustrator}` : null,
  ].filter(Boolean);
  $('res-card-subline').textContent = subParts.join(' · ');

  // Populate variant dropdown
  const varSelect = $('variant-select');
  varSelect.innerHTML = state.currentVariants
    .map((v, i) => {
      const pricePreview = v.metrics.baseEur > 0 ? ` — ${formatEur(v.metrics.baseEur)}` : '';
      return `<option value="${i}">${escapeHtml(v.label)}${pricePreview}</option>`;
    })
    .join('');
  varSelect.value = String(state.selectedVariantIdx);

  // Set & Serie section
  const setName = setDetail?.name || card.set?.name || 'Onbekende set';
  const serieName = setDetail?.serie?.name || 'Pokémon TCG';
  const totalCards = setDetail?.cardCount?.total || card.set?.cardCount?.total || officialTotal;
  const releaseStr = setDetail?.releaseDate ? formatDateNl(setDetail.releaseDate) : 'Onbekend';

  $('res-serie-name').textContent = `Serie: ${serieName}`;
  $('res-set-name').textContent = setName;
  $('res-set-details').textContent = `Uitgebracht: ${releaseStr} · ${officialTotal} officiële kaarten (${totalCards} totaal incl. secret rares)`;

  const logoEl = $('res-set-logo');
  const logoBase = setDetail?.logo || card.set?.logo;
  if (logoBase) {
    logoEl.src = `${logoBase}.webp`;
    logoEl.classList.remove('hidden');
    logoEl.onerror = () => {
      logoEl.onerror = null;
      logoEl.src = `${logoBase}.png`;
    };
  } else {
    logoEl.classList.add('hidden');
  }

  $('link-buy-boosters').href = `https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=${encodeURIComponent(setName)}`;

  updateSetProgressBanner(card.set?.id, Number(totalCards) || 0);
  updateSaveButtonState();
  updateValuationDisplay();
  updatePreGradingScore();
}

function updateValuationDisplay() {
  const card = state.currentCard;
  if (!card) return;

  const variant = state.currentVariants[state.selectedVariantIdx] || state.currentVariants[0];
  const m = variant.metrics;
  const condSelect = $('condition-select');
  const condMultiplier = parseFloat(condSelect.value) || 1.0;
  const condLabel = condSelect.options[condSelect.selectedIndex]?.dataset?.label || 'Near Mint';

  const adjustedRaw = m.baseEur > 0 ? m.baseEur * condMultiplier : 0;

  $('res-raw-adjusted').textContent = adjustedRaw > 0 ? formatEur(adjustedRaw) : 'Geen data';
  $('res-raw-adjusted-sub').textContent = adjustedRaw > 0 ? `${condLabel} · ${m.sourceLabel}` : 'Bekijk marktplaats-links hieronder';

  $('res-cm-trend').textContent = m.cmTrend ? formatEur(m.cmTrend) : '—';
  $('res-cm-range').textContent =
    m.cmLow || m.cmAvg30
      ? `Laag: ${m.cmLow ? formatEur(m.cmLow) : '—'} · 30d: ${m.cmAvg30 ? formatEur(m.cmAvg30) : '—'}`
      : 'Niet op Cardmarket';

  $('res-tcg-market').textContent = m.tcgMarket ? formatUsd(m.tcgMarket) : '—';
  $('res-tcg-range').textContent =
    m.tcgLow || m.tcgMid
      ? `Laag: ${m.tcgLow ? formatUsd(m.tcgLow) : '—'} · Mid: ${m.tcgMid ? formatUsd(m.tcgMid) : '—'}`
      : 'Niet op TCGplayer';

  if (m.updatedRaw) {
    $('res-price-updated').textContent = `Bijgewerkt: ${formatDateNl(m.updatedRaw.slice(0, 10))}`;
  } else {
    $('res-price-updated').textContent = 'Live via TCGdex';
  }

  // PSA Estimates
  const psa = estimatePsaValues(m.baseEur, card, state.currentSet, variant);
  $('res-psa-8').textContent = psa.psa8 ? formatEur(psa.psa8) : '—';
  $('res-psa-9').textContent = psa.psa9 ? formatEur(psa.psa9) : '—';
  $('res-psa-10').textContent = psa.psa10 ? formatEur(psa.psa10) : '—';

  // Grading Advice
  const adviceEl = $('res-grading-advice');
  if (!m.baseEur || m.baseEur <= 0) {
    adviceEl.className = 'grading-advice';
    adviceEl.innerHTML = `<strong>ℹ️ Geen automatische prijs beschikbaar:</strong> Controleer recente verkopen via PriceCharting of eBay hieronder om te zien of PSA-grading loont.`;
  } else {
    const netGain9 = psa.psa9 - adjustedRaw - PSA_GRADING_COST_EUR;
    const netGain10 = psa.psa10 - adjustedRaw - PSA_GRADING_COST_EUR;

    if (condMultiplier < 0.7) {
      adviceEl.className = 'grading-advice maybe';
      adviceEl.innerHTML = `<strong>⚠️ Let op de staat (${escapeHtml(condLabel)}):</strong> Door zichtbare slijtage scoort deze kaart waarschijnlijk geen PSA 9 of 10. Alleen voor zeer zeldzame vintage kaarten loont PSA-grading in lagere conditie.`;
    } else if (netGain9 >= 20 || netGain10 >= 75) {
      adviceEl.className = 'grading-advice good';
      adviceEl.innerHTML = `<strong>✅ PSA-grading is interessant!</strong> Bij een PSA 10 is de geschatte netto winst ca. <strong>${formatEur(netGain10)}</strong> (na ~€${PSA_GRADING_COST_EUR} grading-kosten)${
        netGain9 > 0 ? `, en zelfs een PSA 9 levert nog ca. ${formatEur(netGain9)} extra op.` : '.'
      }`;
    } else if (netGain10 >= 18) {
      adviceEl.className = 'grading-advice maybe';
      adviceEl.innerHTML = `<strong>🟡 Alleen graden bij kans op PSA 10:</strong> Een PSA 10 levert ca. <strong>${formatEur(netGain10)}</strong> extra op na ~€${PSA_GRADING_COST_EUR} kosten, maar een PSA 9 dekt de kosten waarschijnlijk net niet. Check de centering &amp; hoeken kritisch!`;
    } else {
      adviceEl.className = 'grading-advice skip';
      adviceEl.innerHTML = `<strong>🔴 Financieel liever raw houden:</strong> De PSA-kosten (~€${PSA_GRADING_COST_EUR} per kaart) zijn hoger dan de verwachte meerwaarde. Natuurlijk wel leuk als je deze kaart puur voor je eigen verzameling wilt beschermen!`;
    }
  }

  // External verification links
  const cardQuery = `${card.name} ${card.localId || ''} ${card.set?.name || ''}`.trim();
  const ebayPsa10Query = `pokemon ${card.name} ${card.localId || ''} PSA 10`.trim();
  const cmQuery = `${card.name} ${card.localId || ''}`.trim();

  $('res-external-links').innerHTML = `
    <a class="ext-link" target="_blank" rel="noopener noreferrer" href="https://www.pricecharting.com/search-products?type=prices&q=${encodeURIComponent(cardQuery)}">
      📈 PriceCharting (PSA 7-10)
    </a>
    <a class="ext-link" target="_blank" rel="noopener noreferrer" href="https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(ebayPsa10Query)}&LH_Sold=1&LH_Complete=1">
      🔨 eBay Verkocht (PSA 10)
    </a>
    <a class="ext-link" target="_blank" rel="noopener noreferrer" href="https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=${encodeURIComponent(cmQuery)}">
      🇪🇺 Cardmarket EU
    </a>
    <a class="ext-link" target="_blank" rel="noopener noreferrer" href="https://www.psacard.com/auctionprices/search?q=${encodeURIComponent(`${card.name} ${card.localId || ''}`.trim())}">
      🏛️ PSA Auction Prices
    </a>
  `;
}

function updatePreGradingScore() {
  const c = parseInt($('pg-centering').value, 10);
  const co = parseInt($('pg-corners').value, 10);
  const e = parseInt($('pg-edges').value, 10);
  const s = parseInt($('pg-surface').value, 10);

  $('pg-centering-val').textContent = c;
  $('pg-corners-val').textContent = co;
  $('pg-edges-val').textContent = e;
  $('pg-surface-val').textContent = s;

  // PSA tends to cap final grade near the lowest subgrade (+0.5 / +1 max)
  const minSub = Math.min(c, co, e, s);
  const avg = (c + co + e + s) / 4;
  let estGrade = Math.min(minSub + 1, Math.round(avg));
  if (c === 10 && co === 10 && e === 10 && s === 10) estGrade = 10;
  else if (minSub <= 6) estGrade = minSub;
  else if (estGrade === 10 && minSub < 9) estGrade = 9;

  const gradeDesc =
    estGrade === 10
      ? 'Gem Mint — sterke kandidaat voor een PSA 10!'
      : estGrade === 9
      ? 'Mint — realistische kans op PSA 9 (kleine kans op 10 als zwakste punt meevalt).'
      : estGrade === 8
      ? 'NM-MT — waarschijnlijke score rond PSA 8.'
      : `Geschat rond PSA ${estGrade} — duidelijke slijtagepunten aanwezig.`;

  $('pregrade-result').innerHTML = `<strong>Verwachte PSA-score: PSA ${estGrade}</strong> — ${gradeDesc}`;
}

function updateSetProgressBanner(setId, totalCards) {
  if (!setId) return;
  const ownedUnique = new Set(state.collection.filter((c) => c.setId === setId).map((c) => c.cardId)).size;
  const pct = totalCards > 0 ? Math.min(100, (ownedUnique / totalCards) * 100) : 0;

  $('res-set-progress-badge').textContent = `${ownedUnique} / ${totalCards || '?'} verzameld`;
  $('res-set-progress-fill').style.width = `${pct.toFixed(1)}%`;
}

function updateSaveButtonState() {
  const btn = $('btn-save-collection');
  if (!state.currentCard) return;
  const alreadyOwned = state.collection.some((item) => item.cardId === state.currentCard.id);
  if (alreadyOwned) {
    btn.classList.add('saved');
    btn.textContent = '✓ In verzameling (+ nog een exemplaar)';
  } else {
    btn.classList.remove('saved');
    btn.textContent = '⭐ Opslaan in mijn verzameling';
  }
}

/* --------------------------------------------------------------------------
   Collection Management
   -------------------------------------------------------------------------- */
function bindCollectionControls() {
  $('collection-filter').addEventListener('input', renderCollection);

  $('btn-export-collection').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.collection, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pokevaluator-verzameling-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Verzameling geëxporteerd als JSON.');
  });

  $('import-collection-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('Ongeldig formaat');
      state.collection = parsed;
      saveCollectionToStorage();
      renderCollection();
      showToast(`${parsed.length} kaarten geïmporteerd!`);
    } catch (err) {
      showToast('Kon JSON-bestand niet importeren.');
    }
    e.target.value = '';
  });
}

function saveCurrentCardToCollection() {
  const card = state.currentCard;
  if (!card) return;

  const variant = state.currentVariants[state.selectedVariantIdx] || state.currentVariants[0];
  const condSelect = $('condition-select');
  const condMultiplier = parseFloat(condSelect.value) || 1.0;
  const condLabel = condSelect.options[condSelect.selectedIndex]?.dataset?.label || 'Near Mint (NM)';

  const rawValueEur = variant.metrics.baseEur > 0 ? variant.metrics.baseEur * condMultiplier : 0;
  const psa = estimatePsaValues(variant.metrics.baseEur, card, state.currentSet, variant);

  const entry = {
    uid: `${card.id}_${Date.now()}`,
    cardId: card.id,
    name: card.name,
    localId: card.localId || '?',
    setId: card.set?.id || 'unknown',
    setName: state.currentSet?.name || card.set?.name || 'Onbekende set',
    setTotal: state.currentSet?.cardCount?.total || card.set?.cardCount?.total || 0,
    serieName: state.currentSet?.serie?.name || '',
    rarity: card.rarity || '',
    variantLabel: variant.label,
    conditionLabel: condLabel,
    rawEur: rawValueEur,
    psa9Eur: psa.psa9 || 0,
    psa10Eur: psa.psa10 || 0,
    cardImage: card.image ? `${card.image}/low.webp` : PLACEHOLDER_CARD_SVG,
    userPhoto: state.uploadedPhotoThumb || null,
    addedAt: new Date().toISOString(),
  };

  state.collection.unshift(entry);
  saveCollectionToStorage();
  updateSaveButtonState();
  updateSetProgressBanner(entry.setId, entry.setTotal);
  renderCollection();
  showToast(`${card.name} opgeslagen in je verzameling!`);
}

function removeCollectionEntry(uid) {
  state.collection = state.collection.filter((item) => item.uid !== uid);
  saveCollectionToStorage();
  renderCollection();
  updateSaveButtonState();
  if (state.currentCard) {
    const total = state.currentSet?.cardCount?.total || state.currentCard.set?.cardCount?.total || 0;
    updateSetProgressBanner(state.currentCard.set?.id, total);
  }
  showToast('Kaart verwijderd uit verzameling.');
}

function renderCollection() {
  const count = state.collection.length;
  $('nav-collection-count').textContent = count;
  $('stat-total-cards').textContent = count;

  const totalRaw = state.collection.reduce((sum, c) => sum + (Number(c.rawEur) || 0), 0);
  const totalPsa10 = state.collection.reduce((sum, c) => sum + (Number(c.psa10Eur) || 0), 0);

  // Group by set for "Verder sparen" progress
  const setsMap = new Map();
  state.collection.forEach((item) => {
    if (!item.setId) return;
    if (!setsMap.has(item.setId)) {
      setsMap.set(item.setId, {
        setId: item.setId,
        setName: item.setName,
        serieName: item.serieName,
        total: item.setTotal || 0,
        uniqueIds: new Set(),
      });
    }
    setsMap.get(item.setId).uniqueIds.add(item.cardId);
  });

  $('stat-total-raw').textContent = formatEur(totalRaw);
  $('stat-total-psa10').textContent = formatEur(totalPsa10);
  $('stat-total-sets').textContent = setsMap.size;

  // Render active sets progress
  const setsProgressWrap = $('collection-sets-progress');
  const setsGrid = $('collection-sets-grid');
  if (setsMap.size > 0) {
    setsProgressWrap.classList.remove('hidden');
    setsGrid.innerHTML = Array.from(setsMap.values())
      .map((s) => {
        const owned = s.uniqueIds.size;
        const pct = s.total > 0 ? Math.min(100, (owned / s.total) * 100) : 0;
        return `
          <div class="mini-set-card" data-open-set="${escapeAttr(s.setId)}">
            <div class="mini-set-top">
              <strong>${escapeHtml(s.setName)}</strong>
              <span>${owned} / ${s.total || '?'}</span>
            </div>
            <div class="progress-bar-wrap">
              <div class="progress-bar-fill" style="width:${pct.toFixed(1)}%"></div>
            </div>
            <div class="muted small" style="margin-top:0.4rem;">
              ${s.serieName ? `${escapeHtml(s.serieName)} · ` : ''}${pct.toFixed(1)}% compleet — klik om verder te sparen →
            </div>
          </div>
        `;
      })
      .join('');

    setsGrid.querySelectorAll('[data-open-set]').forEach((el) => {
      el.addEventListener('click', () => openSetDetail(el.dataset.openSet));
    });
  } else {
    setsProgressWrap.classList.add('hidden');
  }

  // Filter saved cards
  const filterQ = ($('collection-filter')?.value || '').trim().toLowerCase();
  const filtered = state.collection.filter((c) => {
    if (!filterQ) return true;
    return (
      (c.name || '').toLowerCase().includes(filterQ) ||
      (c.setName || '').toLowerCase().includes(filterQ) ||
      (c.localId || '').toLowerCase().includes(filterQ)
    );
  });

  const emptyEl = $('collection-empty');
  const grid = $('collection-grid');

  if (filtered.length === 0) {
    emptyEl.classList.remove('hidden');
    grid.innerHTML = '';
    return;
  }

  emptyEl.classList.add('hidden');
  grid.innerHTML = filtered
    .map((c) => {
      const thumb = c.userPhoto || c.cardImage || PLACEHOLDER_CARD_SVG;
      return `
        <article class="saved-card">
          <div class="saved-card-top">
            <img class="saved-card-img" src="${escapeAttr(thumb)}" alt="${escapeAttr(c.name)}" data-inspect-card="${escapeAttr(c.cardId)}" onerror="this.onerror=null;this.src='${PLACEHOLDER_CARD_SVG}'" />
            <div class="saved-card-info">
              <h3 title="${escapeAttr(c.name)}">${escapeHtml(c.name)}</h3>
              <div class="saved-card-sub">${escapeHtml(c.setName)} · #${escapeHtml(c.localId)}</div>
              <div class="saved-card-sub">${escapeHtml(c.conditionLabel)} · ${escapeHtml(c.variantLabel)}</div>
              <div class="saved-card-prices">
                <span class="raw">Raw: ${c.rawEur > 0 ? formatEur(c.rawEur) : '—'}</span>
                <span class="psa">PSA 10: ${c.psa10Eur > 0 ? formatEur(c.psa10Eur) : '—'}</span>
              </div>
            </div>
          </div>
          <div class="saved-card-footer">
            <button type="button" class="btn-ghost btn-xs" data-inspect-card="${escapeAttr(c.cardId)}">🔍 Bekijk waarde</button>
            <button type="button" class="btn-ghost btn-xs" data-open-set="${escapeAttr(c.setId)}">📦 Set</button>
            <button type="button" class="btn-ghost btn-xs" data-remove-uid="${escapeAttr(c.uid)}" title="Verwijder">🗑️</button>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-inspect-card]').forEach((el) => {
    el.addEventListener('click', () => {
      switchTab('scanner');
      selectCardById(el.dataset.inspectCard);
    });
  });

  grid.querySelectorAll('[data-open-set]').forEach((el) => {
    el.addEventListener('click', () => openSetDetail(el.dataset.openSet));
  });

  grid.querySelectorAll('[data-remove-uid]').forEach((el) => {
    el.addEventListener('click', () => removeCollectionEntry(el.dataset.removeUid));
  });
}

/* --------------------------------------------------------------------------
   Series & Sets Explorer ("Verder Sparen")
   -------------------------------------------------------------------------- */
function bindSetsControls() {
  $('sets-search-input').addEventListener('input', renderSetsDirectory);
  $('sets-serie-filter').addEventListener('change', renderSetsDirectory);

  $('btn-back-to-sets').addEventListener('click', () => {
    $('set-detail-view').classList.add('hidden');
    $('sets-directory-view').classList.remove('hidden');
    $('btn-back-to-sets').classList.add('hidden');
    if (!state.allSets) loadAllSets();
  });

  $('set-cards-search').addEventListener('input', renderSetChecklistCards);

  document.querySelectorAll('[data-set-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-set-filter]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeSetFilter = btn.dataset.setFilter;
      renderSetChecklistCards();
    });
  });
}

async function loadAllSets() {
  $('sets-loading').classList.remove('hidden');
  try {
    const res = await fetch(`${API_BASE}/sets`);
    if (!res.ok) throw new Error('Kon sets niet ophalen');
    const data = await res.json();

    // Filter out digital TCG Pocket sets and reverse so newest sets appear first
    const physicalSets = (Array.isArray(data) ? data : [])
      .filter((s) => !(s.logo && s.logo.includes('/tcgp/')) && !/^[AB]\d/i.test(s.id))
      .reverse();

    state.allSets = physicalSets;

    // Populate era/prefix quick filter
    const prefixes = new Map([
      ['me', 'Mega Evolution'],
      ['sv', 'Scarlet & Violet'],
      ['swsh', 'Sword & Shield'],
      ['sm', 'Sun & Moon'],
      ['xy', 'XY'],
      ['bw', 'Black & White'],
      ['hgss', 'HeartGold & SoulSilver'],
      ['pl', 'Platinum'],
      ['dp', 'Diamond & Pearl'],
      ['ex', 'EX Serie'],
      ['ecard', 'e-Card'],
      ['neo', 'Neo Serie'],
      ['gym', 'Gym Serie'],
      ['base', 'Base / Vintage WOTC'],
    ]);

    const select = $('sets-serie-filter');
    select.innerHTML = `<option value="">Alle series / tijdperken</option>`;
    prefixes.forEach((label, key) => {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = label;
      select.appendChild(opt);
    });

    renderSetsDirectory();
  } catch (err) {
    console.error(err);
    $('sets-list-grid').innerHTML = `<div class="muted">Kon de sets niet laden. Probeer opnieuw.</div>`;
  } finally {
    $('sets-loading').classList.add('hidden');
  }
}

function renderSetsDirectory() {
  if (!state.allSets) return;
  const q = ($('sets-search-input').value || '').trim().toLowerCase();
  const seriePrefix = $('sets-serie-filter').value;

  const filtered = state.allSets.filter((s) => {
    if (q && !(s.name || '').toLowerCase().includes(q) && !(s.id || '').toLowerCase().includes(q)) {
      return false;
    }
    if (seriePrefix && !String(s.id || '').toLowerCase().startsWith(seriePrefix)) {
      return false;
    }
    return true;
  });

  const grid = $('sets-list-grid');
  grid.innerHTML = filtered
    .slice(0, 120)
    .map((s) => {
      const ownedCount = new Set(state.collection.filter((c) => c.setId === s.id).map((c) => c.cardId)).size;
      const total = s.cardCount?.total || s.cardCount?.official || '?';
      const logoHtml = s.logo
        ? `<img class="set-dir-logo" src="${escapeAttr(s.logo)}.webp" alt="${escapeAttr(s.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><div class="set-dir-fallback" style="display:none">${escapeHtml(s.name)}</div>`
        : `<div class="set-dir-fallback">${escapeHtml(s.name)}</div>`;

      return `
        <div class="set-dir-card" data-open-set="${escapeAttr(s.id)}">
          ${logoHtml}
          <h3>${escapeHtml(s.name)}</h3>
          <div class="set-dir-meta">${escapeHtml(s.id.toUpperCase())} · ${total} kaarten${ownedCount > 0 ? ` · <strong style="color:#6ee7b7">${ownedCount} in bezit</strong>` : ''}</div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-open-set]').forEach((el) => {
    el.addEventListener('click', () => openSetDetail(el.dataset.openSet));
  });
}

async function openSetDetail(setId) {
  switchTab('sets');
  $('sets-directory-view').classList.add('hidden');
  $('set-detail-view').classList.remove('hidden');
  $('btn-back-to-sets').classList.remove('hidden');
  $('set-detail-loading').classList.remove('hidden');
  $('set-cards-grid').innerHTML = '';

  try {
    const setDetail = await fetchSetDetails(setId);
    state.activeSetDetail = setDetail;

    $('detail-set-serie').textContent = `Serie: ${setDetail.serie?.name || 'Pokémon TCG'}`;
    $('detail-set-name').textContent = setDetail.name;
    const total = setDetail.cardCount?.total || setDetail.cards?.length || 0;
    const official = setDetail.cardCount?.official || total;
    const releaseStr = setDetail.releaseDate ? formatDateNl(setDetail.releaseDate) : 'Onbekend';
    $('detail-set-info').textContent = `Code: ${setDetail.id.toUpperCase()} · Uitgebracht: ${releaseStr} · ${official} officieel (${total} totaal)`;

    const logoEl = $('detail-set-logo');
    if (setDetail.logo) {
      logoEl.src = `${setDetail.logo}.webp`;
      logoEl.classList.remove('hidden');
      logoEl.onerror = () => {
        logoEl.onerror = null;
        logoEl.src = `${setDetail.logo}.png`;
      };
    } else {
      logoEl.classList.add('hidden');
    }

    $('set-cards-search').value = '';
    updateSetDetailProgress();
    renderSetChecklistCards();
  } catch (err) {
    console.error(err);
    showToast('Kon setdetails niet ophalen.');
  } finally {
    $('set-detail-loading').classList.add('hidden');
  }
}

function updateSetDetailProgress() {
  const setDetail = state.activeSetDetail;
  if (!setDetail) return;
  const total = setDetail.cards?.length || setDetail.cardCount?.total || 0;
  const ownedIds = new Set(state.collection.filter((c) => c.setId === setDetail.id).map((c) => c.cardId));
  const pct = total > 0 ? Math.min(100, (ownedIds.size / total) * 100) : 0;

  $('detail-set-progress-fill').style.width = `${pct.toFixed(1)}%`;
  $('detail-set-progress-text').textContent = `${ownedIds.size} van ${total} kaarten in je verzameling (${pct.toFixed(1)}%)`;
}

function renderSetChecklistCards() {
  const setDetail = state.activeSetDetail;
  if (!setDetail || !Array.isArray(setDetail.cards)) return;

  const ownedIds = new Set(state.collection.filter((c) => c.setId === setDetail.id).map((c) => c.cardId));
  const q = ($('set-cards-search').value || '').trim().toLowerCase();

  const filtered = setDetail.cards.filter((c) => {
    const isOwned = ownedIds.has(c.id);
    if (state.activeSetFilter === 'owned' && !isOwned) return false;
    if (state.activeSetFilter === 'missing' && isOwned) return false;
    if (q && !(c.name || '').toLowerCase().includes(q) && !(c.localId || '').toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  const grid = $('set-cards-grid');
  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty-inline" style="grid-column:1/-1;">Geen kaarten in deze selectie.</div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((c) => {
      const owned = ownedIds.has(c.id);
      const imgUrl = c.image ? `${c.image}/low.webp` : PLACEHOLDER_CARD_SVG;
      return `
        <div class="checklist-card ${owned ? 'owned' : ''}">
          <img src="${escapeAttr(imgUrl)}" alt="${escapeAttr(c.name)}" loading="lazy" data-check-value="${escapeAttr(c.id)}" onerror="this.onerror=null;this.src='${PLACEHOLDER_CARD_SVG}'" />
          <div class="checklist-title" title="${escapeAttr(c.name)}">${escapeHtml(c.name)}</div>
          <div class="checklist-num">#${escapeHtml(c.localId)}</div>
          <div class="checklist-actions">
            <button type="button" class="${owned ? 'btn-primary saved' : 'btn-secondary'}" data-toggle-owned="${escapeAttr(c.id)}">
              ${owned ? '✓ In bezit' : '+ Heb ik'}
            </button>
            <button type="button" class="btn-ghost" data-check-value="${escapeAttr(c.id)}" title="Bekijk waarde & PSA">💶</button>
          </div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-check-value]').forEach((el) => {
    el.addEventListener('click', () => {
      switchTab('scanner');
      selectCardById(el.dataset.checkValue);
    });
  });

  grid.querySelectorAll('[data-toggle-owned]').forEach((btn) => {
    btn.addEventListener('click', () => quickToggleChecklistCard(btn.dataset.toggleOwned));
  });
}

async function quickToggleChecklistCard(cardId) {
  const existingIdx = state.collection.findIndex((c) => c.cardId === cardId);
  if (existingIdx !== -1) {
    state.collection.splice(existingIdx, 1);
    saveCollectionToStorage();
    updateSetDetailProgress();
    renderSetChecklistCards();
    renderCollection();
    showToast('Kaart afgevinkt uit verzameling.');
    return;
  }

  // Fetch card details so we save real value + PSA estimate right away
  const setDetail = state.activeSetDetail;
  const brief = setDetail?.cards?.find((c) => c.id === cardId);
  try {
    const card = await fetchCardDetails(cardId);
    const variants = extractCardVariants(card);
    const firstVar = variants[0];
    const psa = estimatePsaValues(firstVar.metrics.baseEur, card, setDetail, firstVar);

    state.collection.unshift({
      uid: `${card.id}_${Date.now()}`,
      cardId: card.id,
      name: card.name,
      localId: card.localId || brief?.localId || '?',
      setId: setDetail.id,
      setName: setDetail.name,
      setTotal: setDetail.cardCount?.total || setDetail.cards?.length || 0,
      serieName: setDetail.serie?.name || '',
      rarity: card.rarity || '',
      variantLabel: firstVar.label,
      conditionLabel: 'Near Mint (NM)',
      rawEur: firstVar.metrics.baseEur || 0,
      psa9Eur: psa.psa9 || 0,
      psa10Eur: psa.psa10 || 0,
      cardImage: card.image ? `${card.image}/low.webp` : PLACEHOLDER_CARD_SVG,
      userPhoto: null,
      addedAt: new Date().toISOString(),
    });
    saveCollectionToStorage();
    updateSetDetailProgress();
    renderSetChecklistCards();
    renderCollection();
    showToast(`${card.name} toegevoegd aan je verzameling!`);
  } catch (err) {
    showToast('Kon kaart niet toevoegen.');
  }
}

/* --------------------------------------------------------------------------
   Settings (Optional Gemini Vision Key)
   -------------------------------------------------------------------------- */
function bindSettingsControls() {
  $('btn-save-gemini-key').addEventListener('click', () => {
    const val = $('gemini-key-input').value.trim();
    state.geminiKey = val;
    localStorage.setItem(STORAGE_GEMINI_KEY, val);
    updateAiModeUI();
    showToast(val ? 'Gemini AI Vision geactiveerd!' : 'Sleutel leeggemaakt — lokale OCR actief.');
  });

  $('btn-clear-gemini-key').addEventListener('click', () => {
    state.geminiKey = '';
    $('gemini-key-input').value = '';
    localStorage.removeItem(STORAGE_GEMINI_KEY);
    updateAiModeUI();
    showToast('Gemini sleutel verwijderd.');
  });
}

function updateAiModeUI() {
  const hasKey = Boolean(state.geminiKey);
  const pill = $('recognition-mode-pill');
  const dot = $('ai-status-dot');

  pill.classList.toggle('ai-on', hasKey);
  dot.classList.toggle('active', hasKey);

  $('recognition-mode-text').textContent = hasKey
    ? 'Gemini AI Vision actief (foto + conditieherkenning)'
    : 'Snelle OCR-scan actief (klik voor gratis AI Vision)';

  $('gemini-key-status').textContent = hasKey
    ? '✅ Actief — foto’s worden direct met Gemini Vision herkend'
    : 'Geen sleutel ingesteld (lokale OCR wordt gebruikt)';
}

/* --------------------------------------------------------------------------
   Utilities
   -------------------------------------------------------------------------- */
function applyConditionLabel(aiLabel) {
  if (!aiLabel) return;
  const select = $('condition-select');
  const normalized = aiLabel.toLowerCase();
  for (let i = 0; i < select.options.length; i++) {
    const lbl = (select.options[i].dataset.label || '').toLowerCase();
    if (lbl === normalized || normalized.includes(lbl.split(' ')[0])) {
      select.selectedIndex = i;
      break;
    }
  }
}

function pickNumber(...values) {
  for (const v of values) {
    if (typeof v === 'number' && !Number.isNaN(v) && v > 0) return v;
  }
  return null;
}

function formatEur(val) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR' }).format(val);
}

function formatUsd(val) {
  if (typeof val !== 'number' || Number.isNaN(val)) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(val);
}

function formatDateNl(isoDate) {
  try {
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime())) return isoDate;
    return d.toLocaleDateString('nl-NL', { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return isoDate;
  }
}

function capitalize(str) {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
  return escapeHtml(str);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function resizeImageDataUrl(dataUrl, maxDimension = 1024, quality = 0.85) {
  const img = await loadImage(dataUrl);
  let { width, height } = img;
  if (width > maxDimension || height > maxDimension) {
    const ratio = Math.min(maxDimension / width, maxDimension / height);
    width = Math.round(width * ratio);
    height = Math.round(height * ratio);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(img, 0, 0, width, height);
  return canvas.toDataURL('image/jpeg', quality);
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
}
