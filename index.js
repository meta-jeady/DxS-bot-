require('dotenv').config();
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const config = require('./config');
const { askGemini } = require('./ai');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const SESSIONS_DIR = path.resolve(__dirname, config.SESSIONS_DIR);
const LOGO_PATH = path.resolve(__dirname, config.LOGO_PATH);
const STARTED_AT = Date.now();

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const sessions = new Map();
const warnings = new Map();
const pairingLocks = new Set();

const AUTH_FILE = path.resolve(__dirname, 'authorized.json');
const authorizedUsers = new Set();
const authorizedGroups = new Set();

function loadAuthorized() {
  try {
    if (!fs.existsSync(AUTH_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (Array.isArray(raw?.users)) {
      raw.users.forEach((n) => {
        const clean = getNumber(n);
        if (clean) authorizedUsers.add(clean);
      });
    }
    if (Array.isArray(raw?.groups)) {
      raw.groups.forEach((g) => {
        if (String(g).endsWith('@g.us')) authorizedGroups.add(String(g));
      });
    }
  } catch {}
}

function saveAuthorized() {
  try {
    fs.writeFileSync(
      AUTH_FILE,
      JSON.stringify(
        {
          users: Array.from(authorizedUsers),
          groups: Array.from(authorizedGroups)
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {}
}

loadAuthorized();

function getNumber(jid) {
  if (!jid) return '';
  const base = String(jid).split(':')[0].split('@')[0].trim();
  let digits = base.replace(/\D/g, '');
  // Convert international "00" dialing prefix (e.g. 00336... -> 336...)
  if (!base.startsWith('+') && digits.startsWith('00') && digits.length >= 8) {
    digits = digits.slice(2);
  }
  return digits;
}

function isValidNumber(num) {
  return /^\d{6,15}$/.test(String(num || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}j`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}

function formatPairingCode(code) {
  const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

function formatDateFr() {
  const now = new Date();
  const date = now.toLocaleDateString('fr-FR', {
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  });
  const time = now.toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit'
  });
  return { date, time };
}

function getLogoBuffer() {
  try {
    if (fs.existsSync(LOGO_PATH)) {
      return fs.readFileSync(LOGO_PATH);
    }
  } catch {}
  return null;
}

function getMessageText(m) {
  if (!m) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.documentMessage?.caption) return m.documentMessage.caption;
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  if (m.viewOnceMessage?.message) return getMessageText(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2?.message) return getMessageText(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension?.message) return getMessageText(m.viewOnceMessageV2Extension.message);
  return '';
}

function isGroupJid(jid) {
  return String(jid || '').endsWith('@g.us');
}

function getMentionedOrQuotedJid(msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  if (ctx?.mentionedJid?.length) return ctx.mentionedJid[0];
  if (ctx?.participant) return ctx.participant;
  return null;
}

function getSessionPath(num) {
  if (!isValidNumber(num)) throw new Error('Numéro invalide');
  const resolved = path.resolve(SESSIONS_DIR, num);
  if (!resolved.startsWith(SESSIONS_DIR + path.sep)) {
    throw new Error('Chemin de session invalide');
  }
  return resolved;
}

// Safe arithmetic expression parser (supports + - * / % parentheses and decimals, no eval)
function evaluateMath(expr) {
  const tokens = [];
  const clean = String(expr || '').replace(/×/g, '*').replace(/÷/g, '/').replace(/,/g, '.').trim();
  if (!clean || clean.length > 80 || /[^0-9+\-*/%().\s]/.test(clean)) {
    throw new Error('Expression invalide');
  }

  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ('+-*/%()'.includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    let numStr = '';
    while (i < clean.length && /[0-9.]/.test(clean[i])) {
      numStr += clean[i++];
    }
    if (!numStr || Number.isNaN(Number(numStr))) {
      throw new Error('Nombre invalide');
    }
    tokens.push(Number(numStr));
  }

  let pos = 0;
  function peek() {
    return tokens[pos];
  }
  function consume() {
    return tokens[pos++];
  }

  function parseExpression() {
    let left = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseTerm() {
    let left = parseFactor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = consume();
      const right = parseFactor();
      if ((op === '/' || op === '%') && right === 0) {
        throw new Error('Division par zéro impossible');
      }
      if (op === '*') left *= right;
      else if (op === '/') left /= right;
      else left %= right;
    }
    return left;
  }

  function parseFactor() {
    const t = peek();
    if (t === '+') {
      consume();
      return parseFactor();
    }
    if (t === '-') {
      consume();
      return -parseFactor();
    }
    if (t === '(') {
      consume();
      const val = parseExpression();
      if (consume() !== ')') throw new Error('Parenthèse fermante manquante');
      return val;
    }
    if (typeof t === 'number') {
      consume();
      return t;
    }
    throw new Error('Syntaxe invalide');
  }

  const result = parseExpression();
  if (pos !== tokens.length || !Number.isFinite(result)) {
    throw new Error('Expression invalide');
  }
  return Math.round(result * 1e10) / 1e10;
}

function buildMenu(session, isGroup) {
  const p = config.PREFIX;
  const activeCount = Array.from(sessions.values()).filter((s) => s.connected).length;
  const lines = [
    `╭━━━〔 *${config.BOT_NAME} ${config.VERSION}* 〕━━━╮`,
    `┃ 👑 *Propriétaire* : ${config.OWNER_NAME} (+${config.OWNER_NUMBER})`,
    `┃ ⚙️ *Préfixe* : [ ${p} ]  •  *Mode* : ${session.mode.toUpperCase()}`,
    `┃ 📡 *Bots actifs* : ${activeCount}/${sessions.size}`,
    `┃ 💬 *Chat* : ${isGroup ? 'Groupe' : 'Privé'}`,
    `┃ ⏱️ *Uptime* : ${formatDuration(process.uptime())}`,
    `┃`,
    `┃ 🔒 Antilink : ${session.antilink ? 'ON' : 'OFF'}  •  👋 Bienvenue : ${session.welcome ? 'ON' : 'OFF'}`,
    `┃ 👁️ Anti-VV : ${session.antivv ? 'ON' : 'OFF'}`,
    `┣━━━〔 *GÉNÉRAL* 〕━━━`,
    `┃ • ${p}menu / ${p}help`,
    `┃ • ${p}ai <question> (texte ou image)`,
    `┃ • ${p}pair <numéro>`,
    `┃ • ${p}ping • ${p}info • ${p}uptime`,
    `┃ • ${p}owner • ${p}channel`,
    `┣━━━〔 *ADMINISTRATION GROUPE* 〕━━━`,
    `┃ • ${p}tagall [msg] • ${p}hidetag [msg]`,
    `┃ • ${p}groupinfo • ${p}admins`,
    `┃ • ${p}kick @user • ${p}add <numéro>`,
    `┃ • ${p}promote @user • ${p}demote @user`,
    `┃ • ${p}open • ${p}close • ${p}del`,
    `┃ • ${p}invite • ${p}revoke`,
    `┃ • ${p}setname <nom> • ${p}setdesc <txt>`,
    `┃ • ${p}warn @user • ${p}resetwarn @user`,
    `┣━━━〔 *PROTECTIONS* 〕━━━`,
    `┃ • ${p}antilink on/off`,
    `┃ • ${p}welcome on/off`,
    `┃ • ${p}antivv on/off`,
    `┃ • ${p}mode public/private`,
    `┃ • ${p}auth [@user/num] • ${p}unauth`,
    `┃ • ${p}authlist`,
    `┣━━━〔 *MÉDIAS & OUTILS* 〕━━━`,
    `┃ • ${p}vv (en réponse vue unique)`,
    `┃ • ${p}img <prompt> (clé payante requise)`,
    `┃ • ${p}s / ${p}sticker • ${p}toimg`,
    `┃ • ${p}pp [@user] • ${p}calc <expr>`,
    `┃ • ${p}say <texte>`,
    `╰━━━━━━━━━━━━━━━━━━━━━━━━╯`,
    `📢 ${config.CHANNEL_URL}`
  ];

  if (config.PANEL_URL) {
    lines.push(`🌐 ${config.PANEL_URL}`);
  }
  lines.push(config.SIGNATURE);
  return lines.join('\n');
}

async function fetchMediaWithFallback(sock, jid, fallbackGroupJid) {
  try {
    const ppUrl = await sock.profilePictureUrl(jid, 'image');
    if (ppUrl) return { url: ppUrl };
  } catch {}

  if (fallbackGroupJid) {
    try {
      const groupPpUrl = await sock.profilePictureUrl(fallbackGroupJid, 'image');
      if (groupPpUrl) return { url: groupPpUrl };
    } catch {}
  }

  const logo = getLogoBuffer();
  if (logo) return logo;
  return null;
}

let cachedWaVersion = null;
let cachedWaVersionAt = 0;

async function getWaVersion() {
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  if (cachedWaVersion && Date.now() - cachedWaVersionAt < SIX_HOURS) {
    return cachedWaVersion;
  }
  try {
    const { version } = await fetchLatestBaileysVersion();
    if (Array.isArray(version) && version.length === 3) {
      cachedWaVersion = version;
      cachedWaVersionAt = Date.now();
      return version;
    }
  } catch (err) {
    console.warn('fetchLatestBaileysVersion failed:', err.message);
  }
  return cachedWaVersion || undefined;
}

async function startSession(rawNumber) {
  const number = getNumber(rawNumber);
  if (!isValidNumber(number)) {
    throw new Error('Numéro invalide. Utilisez l’indicatif pays complet (ex : +237..., +225..., +33...).');
  }

  const existing = sessions.get(number);
  if (existing?.sock) {
    return existing.sock;
  }

  const sessionPath = getSessionPath(number);
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const waVersion = await getWaVersion();

  const sock = makeWASocket({
    ...(waVersion ? { version: waVersion } : {}),
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
    },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    defaultQueryTimeoutMs: 60000
  });

  const sessionData = {
    sock,
    number,
    owner: number,
    antilink: config.ANTILINK_DEFAULT,
    welcome: config.WELCOME_DEFAULT,
    antivv: config.ANTIVV_DEFAULT,
    mode: config.MODE,
    connected: false,
    readyForPairing: false,
    status: 'connecting',
    connectedAt: null,
    messagesHandled: 0,
    manualDisconnect: false
  };

  sessions.set(number, sessionData);

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const current = sessions.get(number);
    if (!current || current.sock !== sock) return;

    if (qr) {
      current.readyForPairing = true;
    }

    if (connection === 'connecting') {
      current.status = 'connecting';
    }

    if (connection === 'open') {
      current.connected = true;
      current.readyForPairing = false;
      current.status = 'online';
      current.connectedAt = Date.now();
      console.log(`✅ Session connectée: +${number}`);
    }

    if (connection === 'close') {
      current.connected = false;
      current.readyForPairing = false;
      current.status = 'offline';
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const isRegistered = Boolean(state.creds?.registered);
      const shouldReconnect =
        !current.manualDisconnect &&
        statusCode !== DisconnectReason.loggedOut &&
        (isRegistered || statusCode === DisconnectReason.restartRequired);

      sessions.delete(number);

      if (shouldReconnect) {
        console.log(`🔄 Reconnexion de +${number} dans 3s (code ${statusCode || 'inconnu'})...`);
        setTimeout(() => {
          startSession(number).catch((err) => {
            console.error(`Erreur reconnexion +${number}:`, err.message);
          });
        }, 3000);
      } else {
        if (statusCode === DisconnectReason.loggedOut || !isRegistered) {
          try {
            fs.rmSync(sessionPath, { recursive: true, force: true });
          } catch {}
        }
        console.log(`🚪 Session fermée (+${number}, code ${statusCode || 'inconnu'})`);
      }
    }
  });

  // ========== WELCOME / BYE-BYE AVEC PHOTO DE PROFIL ==========
  sock.ev.on('group-participants.update', async (update) => {
    try {
      const { id, participants, action } = update;
      const current = sessions.get(number);
      if (!current?.welcome || !id || !Array.isArray(participants)) return;

      const metadata = await sock.groupMetadata(id).catch(() => null);
      if (!metadata) return;

      const groupName = metadata.subject || 'Ce groupe';
      const groupDesc = metadata.desc
        ? String(metadata.desc).trim().replace(/\s+/g, ' ').slice(0, 120)
        : '';
      const totalMembers = metadata.participants?.length || 0;
      const botJidNum = getNumber(sock.user?.id || number);
      const { date, time } = formatDateFr();

      for (const participant of participants) {
        const pNum = getNumber(participant);
        if (!pNum || pNum === botJidNum) continue;

        if (action === 'add') {
          const welcomeLines = [
            `╭━━━〔 *BIENVENUE* 〕━━━╮`,
            `┃ Salut @${pNum}, bienvenue parmi nous !`,
            `┃`,
            `┃ Groupe : *${groupName}*`,
            `┃ Membre : *#${totalMembers}*`,
            `┃ Date : ${date} à ${time}`
          ];
          if (groupDesc) {
            welcomeLines.push(`┃ À propos : ${groupDesc}${String(metadata.desc).length > 120 ? '…' : ''}`);
          }
          welcomeLines.push(
            `┃`,
            `┃ Pense à lire les règles et à te présenter.`,
            `╰━━━━━━━━━━━━━━━━━━━╯`,
            `📢 ${config.CHANNEL_URL}`,
            config.SIGNATURE
          );

          const media = await fetchMediaWithFallback(sock, participant, id);
          if (media) {
            await sock.sendMessage(id, {
              image: media,
              caption: welcomeLines.join('\n'),
              mentions: [participant]
            });
          } else {
            await sock.sendMessage(id, {
              text: welcomeLines.join('\n'),
              mentions: [participant]
            });
          }
        }

        if (action === 'remove') {
          warnings.delete(`${id}_${pNum}`);
          const byeLines = [
            `╭━━━〔 *AU REVOIR* 〕━━━╮`,
            `┃ @${pNum} a quitté le groupe.`,
            `┃`,
            `┃ Groupe : *${groupName}*`,
            `┃ Membres restants : *${totalMembers}*`,
            `┃ Date : ${date} à ${time}`,
            `┃`,
            `┃ Merci pour ton passage et bonne continuation !`,
            `╰━━━━━━━━━━━━━━━━━━━╯`,
            config.SIGNATURE
          ];

          const media = await fetchMediaWithFallback(sock, participant, id);
          if (media) {
            await sock.sendMessage(id, {
              image: media,
              caption: byeLines.join('\n'),
              mentions: [participant]
            });
          } else {
            await sock.sendMessage(id, {
              text: byeLines.join('\n'),
              mentions: [participant]
            });
          }
        }
      }
    } catch (e) {
      console.log('Welcome/Bye Error:', e.message);
    }
  });

  // ========== MESSAGES & COMMANDES ==========
  sock.ev.on('messages.upsert', async (event) => {
    if (event.type !== 'notify') return;

    for (const msg of event.messages || []) {
      try {
        if (!msg?.message) continue;
        const current = sessions.get(number);
        if (!current) continue;

        const from = msg.key?.remoteJid;
        if (!from || from === 'status@broadcast') continue;

        const isGroup = isGroupJid(from);
        const sender = msg.key?.participant || from;
        const senderNum = getNumber(sender);
        const botNum = getNumber(sock.user?.id || number);
        const globalOwner = getNumber(config.OWNER_NUMBER);
        const localOwner = getNumber(config.OWNER_LOCAL_NUMBER);

        const isOwner = Boolean(
          msg.key?.fromMe ||
          senderNum === number ||
          senderNum === botNum ||
          senderNum === globalOwner ||
          (localOwner && senderNum === localOwner)
        );

        const text = getMessageText(msg.message).trim();
        const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        const quotedKey = msg.message?.extendedTextMessage?.contextInfo?.stanzaId
          ? {
              remoteJid: from,
              fromMe:
                getNumber(msg.message.extendedTextMessage.contextInfo.participant) === botNum,
              id: msg.message.extendedTextMessage.contextInfo.stanzaId,
              participant: msg.message.extendedTextMessage.contextInfo.participant
            }
          : null;

        // ========== ANTI-VV AUTOMATIQUE ==========
        const viewOnceRaw =
          msg.message?.viewOnceMessage ||
          msg.message?.viewOnceMessageV2 ||
          msg.message?.viewOnceMessageV2Extension;

        if (viewOnceRaw && current.antivv) {
          try {
            const inner = viewOnceRaw.message;
            if (inner) {
              const mType = Object.keys(inner)[0] || '';
              const buffer = await downloadMediaMessage(
                { message: inner },
                'buffer',
                {},
                {
                  logger: pino({ level: 'silent' }),
                  reuploadRequest: sock.updateMediaMessage
                }
              );

              if (buffer) {
                if (mType.includes('image')) {
                  await sock.sendMessage(from, {
                    image: buffer,
                    caption: `👁️ Vue unique récupérée de @${senderNum}`,
                    mentions: [sender]
                  });
                } else if (mType.includes('video')) {
                  await sock.sendMessage(from, {
                    video: buffer,
                    caption: `👁️ Vue unique récupérée de @${senderNum}`,
                    mentions: [sender]
                  });
                } else if (mType.includes('audio')) {
                  await sock.sendMessage(
                    from,
                    {
                      audio: buffer,
                      mimetype: 'audio/ogg; codecs=opus',
                      ptt: true
                    },
                    { quoted: msg }
                  );
                }
              }
            }
          } catch (e) {
            console.log('AntiVV error:', e.message);
          }
        }

        // Lazy group metadata loader (only fetched when needed)
        let cachedMeta = null;
        async function getMeta() {
          if (!isGroup) return null;
          if (!cachedMeta) {
            cachedMeta = await sock.groupMetadata(from).catch(() => null);
          }
          return cachedMeta;
        }

        async function getGroupRoles() {
          const meta = await getMeta();
          if (!meta) return { meta: null, isSenderAdmin: false, isBotAdmin: false };
          const senderPart = meta.participants.find((p) => getNumber(p.id) === senderNum);
          const botPart = meta.participants.find((p) => getNumber(p.id) === botNum);
          return {
            meta,
            isSenderAdmin: Boolean(senderPart?.admin),
            isBotAdmin: Boolean(botPart?.admin)
          };
        }

        // ========== ANTILINK ==========
        if (isGroup && current.antilink && !msg.key?.fromMe && text) {
          const linkRegex =
            /(https?:\/\/\S+|www\.\S+|chat\.whatsapp\.com\/\S+|wa\.me\/\S+|t\.me\/\S+)/i;

          if (linkRegex.test(text)) {
            const { isSenderAdmin, isBotAdmin } = await getGroupRoles();

            if (!isOwner && !isSenderAdmin) {
              const key = `${from}_${senderNum}`;
              const nextWarn = (warnings.get(key) || 0) + 1;
              warnings.set(key, nextWarn);

              if (isBotAdmin) {
                await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
              }

              if (nextWarn < 3) {
                await sock.sendMessage(from, {
                  text: `╭━━━〔 *ANTILINK* 〕━━━╮\n┃ @${senderNum}, les liens sont interdits ici.\n┃ Avertissement : *${nextWarn}/3*\n╰━━━━━━━━━━━━━━━━━━━╯`,
                  mentions: [sender]
                });
              } else {
                await sock.sendMessage(from, {
                  text: `⛔ @${senderNum} a atteint 3/3 avertissements (liens interdits).${
                    isBotAdmin ? ' Expulsion en cours.' : ''
                  }`,
                  mentions: [sender]
                });
                if (isBotAdmin) {
                  await sock.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                }
                warnings.delete(key);
              }
              continue;
            }
          }
        }

        if (!text.startsWith(config.PREFIX)) continue;

        const rawParts = text.slice(config.PREFIX.length).trim().split(/\s+/);
        const command = (rawParts.shift() || '').toLowerCase();
        const args = rawParts.join(' ');
        if (!command) continue;

        const isAuthorized =
          authorizedUsers.has(senderNum) || (isGroup && authorizedGroups.has(from));

        if (current.mode === 'private' && !isOwner && !isAuthorized) continue;

        current.messagesHandled += 1;

        const reply = (content) =>
          sock.sendMessage(from, typeof content === 'string' ? { text: content } : content, {
            quoted: msg
          });

        // Helper for admin/group commands
        async function requireGroupAdmin({ needBotAdmin = false } = {}) {
          if (!isGroup) {
            await reply('❌ Cette commande fonctionne uniquement dans un groupe.');
            return null;
          }
          const roles = await getGroupRoles();
          if (!roles.meta) {
            await reply('❌ Impossible de lire les informations du groupe.');
            return null;
          }
          if (!isOwner && !roles.isSenderAdmin) {
            await reply('❌ Commande réservée aux administrateurs du groupe.');
            return null;
          }
          if (needBotAdmin && !roles.isBotAdmin) {
            await reply('❌ Je dois être administrateur du groupe pour effectuer cette action.');
            return null;
          }
          return roles;
        }

        // ========== GÉNÉRAL ==========
        if (command === 'menu' || command === 'help' || command === 'aide') {
          const menu = buildMenu(current, isGroup);
          const logo = getLogoBuffer();
          if (logo) {
            await reply({ image: logo, caption: menu });
          } else {
            await reply(menu);
          }
          continue;
        }

        if (command === 'ai' || command === 'ask' || command === 'ia') {
          const quotedText = quoted ? getMessageText(quoted) : '';
          let imageBuffer = null;
          let mimeType = 'image/jpeg';

          if (quoted?.imageMessage || msg.message?.imageMessage) {
            try {
              const targetMsg = quoted?.imageMessage ? { message: quoted } : msg;
              mimeType = (quoted?.imageMessage || msg.message?.imageMessage)?.mimetype || 'image/jpeg';
              imageBuffer = await downloadMediaMessage(
                targetMsg,
                'buffer',
                {},
                {
                  logger: pino({ level: 'silent' }),
                  reuploadRequest: sock.updateMediaMessage
                }
              );
            } catch {}
          }

          if (!args && !quotedText && !imageBuffer) {
            await reply(
              `❌ Utilisation : *${config.PREFIX}ai Ta question*\nTu peux aussi répondre à un texte ou à une image avec *${config.PREFIX}ai*.`
            );
            continue;
          }

          await reply('⏳ Réflexion en cours...');
          try {
            const answer = await askGemini(args, { imageBuffer, mimeType, quotedText });
            await reply(`╭━━━〔 *D×S AI* 〕━━━╮\n${answer}\n╰━━━━━━━━━━━━━━━━━━╯\n${config.SIGNATURE}`);
          } catch (e) {
            await reply(`❌ ${e.message}`);
          }
          continue;
        }

        if (command === 'pair' || command === 'connect') {
          const targetNum = getNumber(args);
          if (!isValidNumber(targetNum)) {
            await reply(
              `❌ Utilisation : *${config.PREFIX}pair 2376XXXXXXXX*\nIndique le numéro complet avec indicatif pays (sans + ni espaces).`
            );
            continue;
          }

          await reply(`⏳ Génération du code d’association pour *+${targetNum}*...`);
          try {
            const result = await pairNumber(targetNum);
            await reply(
              `╭━━━〔 *CODE D'ASSOCIATION* 〕━━━╮\n` +
                `┃ Numéro : *+${result.number}*\n` +
                `┃ Code : *${result.code}*\n` +
                `┃\n` +
                `┃ 1. Ouvre WhatsApp\n` +
                `┃ 2. Appareils connectés → Connecter\n` +
                `┃ 3. Associer avec un numéro\n` +
                `┃ 4. Saisis ce code rapidement\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━╯\n${config.SIGNATURE}`
            );
          } catch (e) {
            await reply(`❌ Erreur d’association : ${e.message}`);
          }
          continue;
        }

        if (command === 'ping' || command === 'speed') {
          const start = Date.now();
          await reply(`🏓 Pong — *${Date.now() - start} ms*\n⏱️ Uptime : ${formatDuration(process.uptime())}`);
          continue;
        }

        if (command === 'uptime') {
          await reply(`⏱️ Serveur actif depuis *${formatDuration(process.uptime())}*.`);
          continue;
        }

        if (command === 'info' || command === 'alive' || command === 'bot') {
          const meta = isGroup ? await getMeta() : null;
          const activeCount = Array.from(sessions.values()).filter((s) => s.connected).length;
          const lines = [
            `*${config.BOT_NAME} ${config.VERSION}*`,
            `• Propriétaire : ${config.OWNER_NAME} (+${config.OWNER_NUMBER})`,
            `• Bots connectés : ${activeCount}/${sessions.size}`,
            `• Mode : ${current.mode}`,
            `• Antilink : ${current.antilink ? 'ON' : 'OFF'} | Bienvenue : ${current.welcome ? 'ON' : 'OFF'} | Anti-VV : ${current.antivv ? 'ON' : 'OFF'}`,
            `• Messages traités : ${current.messagesHandled}`,
            `• Uptime : ${formatDuration(process.uptime())}`
          ];
          if (meta) {
            lines.push(`• Groupe : ${meta.subject} (${meta.participants.length} membres)`);
          }
          await reply(lines.join('\n'));
          continue;
        }

        if (command === 'owner' || command === 'dev' || command === 'creator') {
          await reply({
            contacts: {
              displayName: config.OWNER_NAME,
              contacts: [
                {
                  vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:${config.OWNER_NAME}\nORG:${config.BOT_NAME}\nTEL;type=CELL;type=VOICE;waid=${config.OWNER_NUMBER}:+${config.OWNER_NUMBER}\nEND:VCARD`
                }
              ]
            }
          });
          continue;
        }

        if (command === 'channel' || command === 'support' || command === 'chaine') {
          const lines = [
            `*Liens officiels ${config.BOT_NAME}*`,
            `📢 Chaîne WhatsApp : ${config.CHANNEL_URL}`,
            `💻 GitHub : ${config.GITHUB_URL}`
          ];
          if (config.PANEL_URL) lines.push(`🌐 Panel : ${config.PANEL_URL}`);
          await reply(lines.join('\n'));
          continue;
        }

        // ========== GROUPE ==========
        if (command === 'tagall' || command === 'all' || command === 'mention') {
          if (!isGroup) {
            await reply('❌ Cette commande fonctionne uniquement dans un groupe.');
            continue;
          }
          const meta = await getMeta();
          if (!meta) {
            await reply('❌ Impossible de récupérer la liste des membres.');
            continue;
          }
          const mentions = meta.participants.map((p) => p.id);
          let txt = args ? `*${args}*\n\n` : `*Appel général — ${meta.subject}*\n\n`;
          txt += meta.participants.map((p) => `• @${getNumber(p.id)}`).join('\n');
          await sock.sendMessage(from, { text: txt, mentions }, { quoted: msg });
          continue;
        }

        if (command === 'hidetag' || command === 'ht') {
          const roles = await requireGroupAdmin();
          if (!roles) continue;
          const mentions = roles.meta.participants.map((p) => p.id);
          await sock.sendMessage(from, { text: args || 'Message aux membres', mentions });
          continue;
        }

        if (command === 'groupinfo' || command === 'ginfo') {
          if (!isGroup) {
            await reply('❌ Cette commande fonctionne uniquement dans un groupe.');
            continue;
          }
          const meta = await getMeta();
          if (!meta) {
            await reply('❌ Impossible de lire les infos du groupe.');
            continue;
          }
          const admins = meta.participants.filter((p) => p.admin);
          const created = meta.creation
            ? new Date(meta.creation * 1000).toLocaleDateString('fr-FR')
            : 'Inconnue';
          const lines = [
            `*${meta.subject}*`,
            `• Membres : ${meta.participants.length}`,
            `• Admins : ${admins.length}`,
            `• Créé le : ${created}`,
            `• Restreint aux admins : ${meta.announce ? 'Oui' : 'Non'}`
          ];
          if (meta.desc) {
            lines.push(`\n*Description :*\n${String(meta.desc).slice(0, 400)}`);
          }
          await reply(lines.join('\n'));
          continue;
        }

        if (command === 'admins' || command === 'listadmin') {
          if (!isGroup) {
            await reply('❌ Cette commande fonctionne uniquement dans un groupe.');
            continue;
          }
          const meta = await getMeta();
          if (!meta) continue;
          const admins = meta.participants.filter((p) => p.admin);
          const txt =
            `*Administrateurs (${admins.length})*\n\n` +
            admins
              .map(
                (a) =>
                  `• @${getNumber(a.id)}${a.admin === 'superadmin' ? ' (Fondateur)' : ''}`
              )
              .join('\n');
          await sock.sendMessage(
            from,
            { text: txt, mentions: admins.map((a) => a.id) },
            { quoted: msg }
          );
          continue;
        }

        if (command === 'kick' || command === 'remove') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          const target = getMentionedOrQuotedJid(msg);
          if (!target) {
            await reply(`❌ Mentionne ou réponds au membre à retirer. Ex : *${config.PREFIX}kick @membre*`);
            continue;
          }
          await sock.groupParticipantsUpdate(from, [target], 'remove');
          await reply({
            text: `✅ @${getNumber(target)} a été retiré du groupe.`,
            mentions: [target]
          });
          continue;
        }

        if (command === 'add') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          const targetNum = getNumber(args);
          if (!isValidNumber(targetNum)) {
            await reply(`❌ Utilisation : *${config.PREFIX}add 2376XXXXXXXX*`);
            continue;
          }
          const jid = `${targetNum}@s.whatsapp.net`;
          await sock.groupParticipantsUpdate(from, [jid], 'add');
          await reply(`✅ Tentative d’ajout de *+${targetNum}* effectuée.`);
          continue;
        }

        if (command === 'promote' || command === 'demote') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          const target = getMentionedOrQuotedJid(msg);
          if (!target) {
            await reply(`❌ Mentionne ou réponds à un membre. Ex : *${config.PREFIX}${command} @membre*`);
            continue;
          }
          await sock.groupParticipantsUpdate(from, [target], command);
          await reply({
            text:
              command === 'promote'
                ? `✅ @${getNumber(target)} est maintenant administrateur.`
                : `✅ @${getNumber(target)} n’est plus administrateur.`,
            mentions: [target]
          });
          continue;
        }

        if (command === 'open' || command === 'unmute') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          await sock.groupSettingUpdate(from, 'not_announcement');
          await reply('🔓 Le groupe est maintenant *ouvert* à tous les membres.');
          continue;
        }

        if (command === 'close' || command === 'mute') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          await sock.groupSettingUpdate(from, 'announcement');
          await reply('🔒 Le groupe est maintenant *fermé* (admins uniquement).');
          continue;
        }

        if (command === 'setname') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          if (!args) {
            await reply(`❌ Utilisation : *${config.PREFIX}setname Nouveau nom*`);
            continue;
          }
          await sock.groupUpdateSubject(from, args.slice(0, 100));
          await reply(`✅ Nom du groupe mis à jour : *${args.slice(0, 100)}*`);
          continue;
        }

        if (command === 'setdesc') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          if (!args) {
            await reply(`❌ Utilisation : *${config.PREFIX}setdesc Nouvelle description*`);
            continue;
          }
          await sock.groupUpdateDescription(from, args);
          await reply('✅ Description du groupe mise à jour.');
          continue;
        }

        if (command === 'invite' || command === 'link') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          const code = await sock.groupInviteCode(from);
          await reply(
            `*Lien d’invitation — ${roles.meta.subject}*\nhttps://chat.whatsapp.com/${code}`
          );
          continue;
        }

        if (command === 'revoke' || command === 'resetlink') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          const code = await sock.groupRevokeInvite(from);
          await reply(
            `✅ Lien réinitialisé.\nNouveau lien : https://chat.whatsapp.com/${code}`
          );
          continue;
        }

        if (command === 'warn') {
          const roles = await requireGroupAdmin();
          if (!roles) continue;
          const target = getMentionedOrQuotedJid(msg);
          if (!target) {
            await reply(`❌ Mentionne ou réponds au membre à avertir. Ex : *${config.PREFIX}warn @membre raison*`);
            continue;
          }
          const targetNum = getNumber(target);
          const key = `${from}_${targetNum}`;
          const count = (warnings.get(key) || 0) + 1;
          const reason = args.replace(/@\d+/g, '').trim() || 'Non précisée';

          if (count < 3) {
            warnings.set(key, count);
            await reply({
              text: `⚠️ *Avertissement ${count}/3* pour @${targetNum}\nRaison : ${reason}`,
              mentions: [target]
            });
          } else {
            warnings.delete(key);
            await reply({
              text: `⛔ @${targetNum} a atteint 3/3 avertissements (${reason}).${
                roles.isBotAdmin ? ' Expulsion en cours.' : ''
              }`,
              mentions: [target]
            });
            if (roles.isBotAdmin) {
              await sock.groupParticipantsUpdate(from, [target], 'remove').catch(() => {});
            }
          }
          continue;
        }

        if (command === 'resetwarn') {
          const roles = await requireGroupAdmin();
          if (!roles) continue;
          const target = getMentionedOrQuotedJid(msg);
          if (!target) {
            await reply(`❌ Mentionne ou réponds à un membre.`);
            continue;
          }
          warnings.delete(`${from}_${getNumber(target)}`);
          await reply({
            text: `✅ Avertissements réinitialisés pour @${getNumber(target)}.`,
            mentions: [target]
          });
          continue;
        }

        if (command === 'del' || command === 'delete') {
          const roles = await requireGroupAdmin({ needBotAdmin: true });
          if (!roles) continue;
          if (!quotedKey) {
            await reply('❌ Réponds au message à supprimer.');
            continue;
          }
          await sock.sendMessage(from, { delete: quotedKey });
          continue;
        }

        // ========== PROTECTIONS ==========
        if (command === 'antilink') {
          const roles = await requireGroupAdmin();
          if (!roles) continue;
          if (args !== 'on' && args !== 'off') {
            await reply(`Statut actuel : *${current.antilink ? 'ON' : 'OFF'}*\nUsage : *${config.PREFIX}antilink on/off*`);
            continue;
          }
          current.antilink = args === 'on';
          await reply(`✅ Antilink : *${current.antilink ? 'ON' : 'OFF'}*`);
          continue;
        }

        if (command === 'welcome') {
          const roles = await requireGroupAdmin();
          if (!roles) continue;
          if (args !== 'on' && args !== 'off') {
            await reply(`Statut actuel : *${current.welcome ? 'ON' : 'OFF'}*\nUsage : *${config.PREFIX}welcome on/off*`);
            continue;
          }
          current.welcome = args === 'on';
          await reply(`✅ Bienvenue / Au revoir : *${current.welcome ? 'ON' : 'OFF'}*`);
          continue;
        }

        if (command === 'antivv') {
          if (!isOwner) {
            await reply('❌ Commande réservée au propriétaire du bot.');
            continue;
          }
          if (args !== 'on' && args !== 'off') {
            await reply(`Statut actuel : *${current.antivv ? 'ON' : 'OFF'}*\nUsage : *${config.PREFIX}antivv on/off*`);
            continue;
          }
          current.antivv = args === 'on';
          await reply(`✅ Anti-VV automatique : *${current.antivv ? 'ON' : 'OFF'}*`);
          continue;
        }

        if (command === 'mode') {
          if (!isOwner) {
            await reply('❌ Commande réservée au propriétaire du bot.');
            continue;
          }
          if (args !== 'public' && args !== 'private') {
            await reply(`Mode actuel : *${current.mode}*\nUsage : *${config.PREFIX}mode public/private*`);
            continue;
          }
          current.mode = args;
          await reply(`✅ Mode du bot : *${current.mode.toUpperCase()}*`);
          continue;
        }

        if (command === 'auth' || command === 'allow' || command === 'autoriser') {
          if (!isOwner) {
            await reply(
              `❌ Seul le propriétaire (*${config.OWNER_NAME}*) peut autoriser un WhatsApp.\nPour lier ton propre numéro au bot, utilise *${config.PREFIX}pair 2376XXXXXXXX*.`
            );
            continue;
          }

          const mentionedOrQuoted = getMentionedOrQuotedJid(msg);
          const argNum = getNumber(args);

          if (mentionedOrQuoted) {
            const tNum = getNumber(mentionedOrQuoted);
            authorizedUsers.add(tNum);
            saveAuthorized();
            await reply({
              text: `✅ @${tNum} est maintenant *autorisé* à utiliser le bot (même en mode privé).`,
              mentions: [mentionedOrQuoted]
            });
          } else if (isValidNumber(argNum)) {
            authorizedUsers.add(argNum);
            saveAuthorized();
            await reply(
              `✅ Le numéro *+${argNum}* est maintenant *autorisé* à utiliser le bot (même en mode privé).`
            );
          } else if (isGroup) {
            authorizedGroups.add(from);
            saveAuthorized();
            await reply('✅ Ce groupe est maintenant *autorisé* à utiliser le bot (même en mode privé).');
          } else {
            authorizedUsers.add(senderNum);
            saveAuthorized();
            await reply(`✅ Ton numéro *+${senderNum}* est enregistré comme *autorisé*.`);
          }
          continue;
        }

        if (command === 'unauth' || command === 'disallow' || command === 'retirer') {
          if (!isOwner) {
            await reply(`❌ Commande réservée au propriétaire (*${config.OWNER_NAME}*).`);
            continue;
          }

          const mentionedOrQuoted = getMentionedOrQuotedJid(msg);
          const argNum = getNumber(args);

          if (mentionedOrQuoted) {
            const tNum = getNumber(mentionedOrQuoted);
            authorizedUsers.delete(tNum);
            saveAuthorized();
            await reply({
              text: `✅ Autorisation retirée pour @${tNum}.`,
              mentions: [mentionedOrQuoted]
            });
          } else if (isValidNumber(argNum)) {
            authorizedUsers.delete(argNum);
            saveAuthorized();
            await reply(`✅ Autorisation retirée pour *+${argNum}*.`);
          } else if (isGroup) {
            authorizedGroups.delete(from);
            saveAuthorized();
            await reply('✅ Autorisation retirée pour ce groupe.');
          } else {
            await reply(
              `❌ Utilisation : *${config.PREFIX}unauth @membre* ou *${config.PREFIX}unauth 2376XXXXXXXX*`
            );
          }
          continue;
        }

        if (command === 'authlist' || command === 'listauth') {
          if (!isOwner) {
            await reply(`❌ Commande réservée au propriétaire (*${config.OWNER_NAME}*).`);
            continue;
          }
          const users = Array.from(authorizedUsers);
          const groups = Array.from(authorizedGroups);
          const lines = [`*Liste des autorisations (${users.length + groups.length})*`];
          if (users.length) {
            lines.push(`\n*Numéros autorisés :*`);
            users.forEach((u) => lines.push(`• +${u}`));
          }
          if (groups.length) {
            lines.push(`\n*Groupes autorisés :* ${groups.length}`);
          }
          if (!users.length && !groups.length) {
            lines.push('\nAucun numéro ou groupe ajouté pour le moment.');
          }
          await reply(lines.join('\n'));
          continue;
        }

        // ========== MÉDIAS & UTILITAIRES ==========
        if (command === 'img' || command === 'imagine' || command === 'regenimg') {
          await reply(
            `ℹ️ La génération et régénération d’images par IA nécessite une clé API Gemini payante.\n\nActivez la facturation sur votre clé dans *Settings > Secrets* puis redemandez l’activation pour débloquer *${config.PREFIX}img*.\n\nEn attendant, *${config.PREFIX}ai* reste disponible pour le texte et l’analyse d’images.`
          );
          continue;
        }

        if (command === 'vv' || command === 'viewonce') {
          if (!quoted) {
            await reply(`❌ Réponds à un message *vue unique* avec *${config.PREFIX}vv*`);
            continue;
          }
          try {
            let qInner =
              quoted.viewOnceMessage?.message ||
              quoted.viewOnceMessageV2?.message ||
              quoted.viewOnceMessageV2Extension?.message ||
              quoted;

            if (qInner.imageMessage?.viewOnce) qInner = { imageMessage: qInner.imageMessage };
            if (qInner.videoMessage?.viewOnce) qInner = { videoMessage: qInner.videoMessage };
            if (qInner.audioMessage?.viewOnce) qInner = { audioMessage: qInner.audioMessage };

            const buffer = await downloadMediaMessage(
              { message: qInner },
              'buffer',
              {},
              {
                logger: pino({ level: 'silent' }),
                reuploadRequest: sock.updateMediaMessage
              }
            );

            if (!buffer) {
              await reply('❌ Impossible de récupérer ce média.');
              continue;
            }

            const mType = Object.keys(qInner)[0] || '';
            if (mType.includes('image')) {
              await reply({ image: buffer, caption: '✅ Vue unique récupérée.' });
            } else if (mType.includes('video')) {
              await reply({ video: buffer, caption: '✅ Vue unique récupérée.' });
            } else if (mType.includes('audio')) {
              await reply({ audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true });
            } else {
              await reply({ image: buffer });
            }
          } catch (e) {
            await reply(`❌ Erreur .vv : ${e.message}`);
          }
          continue;
        }

        if (command === 's' || command === 'sticker') {
          const q = quoted || msg.message;
          const mtype = Object.keys(q)[0] || '';
          if (mtype !== 'imageMessage' && mtype !== 'videoMessage') {
            await reply(`❌ Envoie ou réponds à une image/vidéo avec *${config.PREFIX}s*`);
            continue;
          }
          const buffer = await downloadMediaMessage(
            { message: q },
            'buffer',
            {},
            {
              logger: pino({ level: 'silent' }),
              reuploadRequest: sock.updateMediaMessage
            }
          );
          await reply({ sticker: buffer });
          continue;
        }

        if (command === 'toimg') {
          if (!quoted?.stickerMessage) {
            await reply(`❌ Réponds à un sticker avec *${config.PREFIX}toimg*`);
            continue;
          }
          const buffer = await downloadMediaMessage(
            { message: quoted },
            'buffer',
            {},
            {
              logger: pino({ level: 'silent' }),
              reuploadRequest: sock.updateMediaMessage
            }
          );
          await reply({ image: buffer, caption: '✅ Sticker converti en image.' });
          continue;
        }

        if (command === 'pp' || command === 'avatar' || command === 'getpp') {
          const target = getMentionedOrQuotedJid(msg) || sender;
          try {
            const url = await sock.profilePictureUrl(target, 'image');
            await reply({
              image: { url },
              caption: `Photo de profil de @${getNumber(target)}`,
              mentions: [target]
            });
          } catch {
            await reply('❌ Photo de profil indisponible (privée ou absente).');
          }
          continue;
        }

        if (command === 'calc' || command === 'math') {
          if (!args) {
            await reply(`❌ Utilisation : *${config.PREFIX}calc 15 * (4 + 2)*`);
            continue;
          }
          try {
            const res = evaluateMath(args);
            await reply(`🧮 ${args} = *${res}*`);
          } catch (e) {
            await reply(`❌ ${e.message}`);
          }
          continue;
        }

        if (command === 'say' || command === 'echo') {
          if (!args) {
            await reply(`❌ Utilisation : *${config.PREFIX}say Ton message*`);
            continue;
          }
          await reply(args);
          continue;
        }
      } catch (e) {
        console.error('Message error:', e.message);
      }
    }
  });

  return sock;
}

function waitForSocketReady(sock, sessionData, timeoutMs = 15000) {
  if (sessionData?.readyForPairing) {
    return Promise.resolve('qr');
  }
  if (sessionData?.connected) {
    return Promise.resolve('open');
  }

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      sock.ev.off('connection.update', onUpdate);
    };

    const onUpdate = (update) => {
      if (settled) return;
      if (update.qr) {
        settled = true;
        cleanup();
        resolve('qr');
      } else if (update.connection === 'open') {
        settled = true;
        cleanup();
        resolve('open');
      } else if (update.connection === 'close') {
        settled = true;
        cleanup();
        const statusCode = new Boom(update.lastDisconnect?.error)?.output?.statusCode;
        reject(
          new Error(
            `Connexion WhatsApp fermée (code ${statusCode || 'inconnu'}). Vérifiez le numéro avec son indicatif pays et réessayez.`
          )
        );
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Délai dépassé lors de la connexion aux serveurs WhatsApp. Réessayez.'));
    }, timeoutMs);

    sock.ev.on('connection.update', onUpdate);
  });
}

async function pairNumber(rawNumber) {
  const num = getNumber(rawNumber);
  if (!isValidNumber(num)) {
    throw new Error('Numéro invalide. Utilisez l’indicatif pays complet (ex : +237..., +225..., +33..., +1...)');
  }
  if (pairingLocks.has(num)) {
    throw new Error('Une demande est déjà en cours pour ce numéro');
  }

  pairingLocks.add(num);
  try {
    let existing = sessions.get(num);
    if (existing?.connected || existing?.sock?.authState?.creds?.registered) {
      throw new Error('Ce numéro est déjà associé et actif');
    }

    let sock = existing?.sock;
    if (!sock) {
      sock = await startSession(num);
      existing = sessions.get(num);
    }

    const readyState = await waitForSocketReady(sock, existing, 15000);
    if (readyState === 'open' || sock.authState?.creds?.registered) {
      throw new Error('Ce numéro est déjà associé et actif');
    }

    await sleep(300);
    const rawCode = await sock.requestPairingCode(num);
    return {
      number: num,
      rawCode,
      code: formatPairingCode(rawCode)
    };
  } finally {
    pairingLocks.delete(num);
  }
}

function getStoredSessionCount() {
  try {
    if (!fs.existsSync(SESSIONS_DIR)) return 0;
    return fs.readdirSync(SESSIONS_DIR).filter((n) => isValidNumber(n)).length;
  } catch {
    return 0;
  }
}

// ========== API ROUTES ==========
app.get('/api/status', (req, res) => {
  const bots = Array.from(sessions.values()).map((s) => ({
    number: s.number,
    connected: s.connected,
    status: s.status,
    connectedAt: s.connectedAt,
    antilink: s.antilink,
    welcome: s.welcome,
    antivv: s.antivv,
    mode: s.mode,
    messagesHandled: s.messagesHandled
  }));

  res.json({
    total: bots.length,
    connected: bots.filter((b) => b.connected).length,
    stored: getStoredSessionCount(),
    uptime: process.uptime(),
    startedAt: STARTED_AT,
    botName: config.BOT_NAME,
    ownerName: config.OWNER_NAME,
    ownerNumber: config.OWNER_NUMBER,
    version: config.VERSION,
    prefix: config.PREFIX,
    channelUrl: config.CHANNEL_URL,
    githubUrl: config.GITHUB_URL,
    commandCount: config.COMMANDS.length,
    authorizedCount: authorizedUsers.size + authorizedGroups.size,
    bots
  });
});

app.get('/api/commands', (req, res) => {
  res.json({
    prefix: config.PREFIX,
    commands: config.COMMANDS
  });
});

app.post('/api/pair', async (req, res) => {
  try {
    const result = await pairNumber(req.body?.number);
    res.json(result);
  } catch (e) {
    const status = e.message.includes('invalide') ? 400 : e.message.includes('déjà') ? 409 : 500;
    res.status(status).json({ error: e.message });
  }
});

app.post('/api/settings', (req, res) => {
  const num = getNumber(req.body?.number);
  if (!isValidNumber(num)) {
    return res.status(400).json({ error: 'Numéro invalide' });
  }
  const session = sessions.get(num);
  if (!session) {
    return res.status(404).json({ error: 'Session introuvable' });
  }

  if (typeof req.body.antilink === 'boolean') session.antilink = req.body.antilink;
  if (typeof req.body.welcome === 'boolean') session.welcome = req.body.welcome;
  if (typeof req.body.antivv === 'boolean') session.antivv = req.body.antivv;
  if (req.body.mode === 'public' || req.body.mode === 'private') session.mode = req.body.mode;

  res.json({
    number: session.number,
    antilink: session.antilink,
    welcome: session.welcome,
    antivv: session.antivv,
    mode: session.mode
  });
});

app.post('/api/disconnect', async (req, res) => {
  const num = getNumber(req.body?.number);
  if (!isValidNumber(num)) {
    return res.status(400).json({ error: 'Numéro invalide' });
  }
  const session = sessions.get(num);
  if (!session) {
    return res.status(404).json({ error: 'Session introuvable' });
  }

  session.manualDisconnect = true;
  try {
    await session.sock.logout();
  } catch {
    try {
      session.sock.end();
    } catch {}
  }
  sessions.delete(num);

  try {
    fs.rmSync(getSessionPath(num), { recursive: true, force: true });
  } catch {}

  res.json({ ok: true, number: num });
});

app.post('/api/ai', async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({ error: 'Veuillez écrire une question.' });
    }
    if (prompt.length > 2000) {
      return res.status(400).json({ error: 'Message trop long (2000 caractères max).' });
    }
    const reply = await askGemini(prompt);
    res.json({ reply });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Erreur API Gemini' });
  }
});

app.get('/health', (req, res) => {
  res.json({ ok: true });
});

app.listen(config.PORT, config.HOST, () => {
  console.log(`🚀 ${config.BOT_NAME} ${config.VERSION} actif sur http://${config.HOST}:${config.PORT}`);
});

// Reconnexion automatique des sessions existantes
if (fs.existsSync(SESSIONS_DIR)) {
  fs.readdirSync(SESSIONS_DIR).forEach((entry) => {
    if (isValidNumber(entry)) {
      startSession(entry).catch((err) => {
        console.error(`Échec reconnexion +${entry}:`, err.message);
      });
    }
  });
}
