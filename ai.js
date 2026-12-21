const { GoogleGenAI } = require('@google/genai');

let cachedClient = null;

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error(
      'Clé API Gemini manquante. Ajoutez GEMINI_API_KEY dans Settings > Secrets.'
    );
    err.status = 503;
    throw err;
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' }
      }
    });
  }
  return cachedClient;
}

function formatAiError(err) {
  const msg = String(err?.message || 'Erreur API Gemini');
  if (err?.status === 503 || msg.includes('GEMINI_API_KEY')) {
    return 'Clé API Gemini non configurée. Vérifiez Settings > Secrets.';
  }
  if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || err?.status === 403) {
    return 'Clé API Gemini invalide ou non autorisée. Vérifiez Settings > Secrets.';
  }
  if (msg.includes('RESOURCE_EXHAUSTED') || err?.status === 429) {
    return 'Quota Gemini atteint temporairement. Réessayez dans un instant.';
  }
  return msg;
}

async function askGemini(prompt, { imageBuffer, mimeType, quotedText } = {}) {
  const ai = getAiClient();
  const cleanPrompt = String(prompt || '').trim();
  const cleanQuoted = String(quotedText || '').trim();

  if (!cleanPrompt && !imageBuffer) {
    const err = new Error('Veuillez écrire une question ou un texte à analyser.');
    err.status = 400;
    throw err;
  }

  const finalText = cleanQuoted
    ? `Contexte cité :\n"${cleanQuoted}"\n\nDemande :\n${cleanPrompt || 'Explique ou réponds à ce message.'}`
    : cleanPrompt || 'Décris cette image de façon claire et concise.';

  let input;
  if (imageBuffer && Buffer.isBuffer(imageBuffer)) {
    input = [
      {
        type: 'image',
        mime_type: mimeType || 'image/jpeg',
        data: imageBuffer.toString('base64')
      },
      {
        type: 'text',
        text: finalText
      }
    ];
  } else {
    input = finalText;
  }

  try {
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      input,
      system_instruction:
        'Tu es l’assistant intelligent intégré à D×S Multi Bot (WhatsApp). Réponds toujours en français clair, utile et concis (adapté à la lecture sur WhatsApp). Évite les longs blocs inutiles.',
      generation_config: {
        thinking_level: 'low'
      },
      store: false
    });

    const text = (interaction.output_text || '').trim();
    if (!text) {
      throw new Error('Aucune réponse texte reçue du modèle.');
    }
    return text;
  } catch (err) {
    const friendly = new Error(formatAiError(err));
    friendly.status = err?.status && Number.isInteger(err.status) ? err.status : 500;
    throw friendly;
  }
}

module.exports = { askGemini };
