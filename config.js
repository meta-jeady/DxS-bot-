require('dotenv').config();

const PREFIX = process.env.PREFIX || '.';

const COMMANDS = [
  // Général
  { name: 'menu', aliases: ['help', 'aide'], category: 'general', usage: `${PREFIX}menu`, desc: 'Affiche le menu complet et les statistiques du bot', scope: 'all' },
  { name: 'ai', aliases: ['ask', 'ia'], category: 'general', usage: `${PREFIX}ai <question>`, desc: 'Assistant IA gratuit (texte ou image citée) via Gemini', scope: 'all' },
  { name: 'pair', aliases: ['connect'], category: 'general', usage: `${PREFIX}pair <indicatif+numéro>`, desc: 'Génère un code d’association pour n’importe quel numéro WhatsApp mondial', scope: 'all' },
  { name: 'ping', aliases: ['speed'], category: 'general', usage: `${PREFIX}ping`, desc: 'Vérifie la réactivité et la latence réelle du bot', scope: 'all' },
  { name: 'info', aliases: ['alive', 'bot'], category: 'general', usage: `${PREFIX}info`, desc: 'Informations du bot, sessions actives et état du chat', scope: 'all' },
  { name: 'uptime', aliases: [], category: 'general', usage: `${PREFIX}uptime`, desc: 'Affiche la durée de fonctionnement du serveur', scope: 'all' },
  { name: 'owner', aliases: ['dev', 'creator'], category: 'general', usage: `${PREFIX}owner`, desc: 'Envoie la fiche contact (vCard) du propriétaire', scope: 'all' },
  { name: 'channel', aliases: ['support', 'chaine'], category: 'general', usage: `${PREFIX}channel`, desc: 'Envoie le lien de la chaîne officielle et du panel', scope: 'all' },

  // Groupe
  { name: 'tagall', aliases: ['all', 'mention'], category: 'group', usage: `${PREFIX}tagall [message]`, desc: 'Mentionne visiblement tous les membres du groupe', scope: 'group' },
  { name: 'hidetag', aliases: ['ht'], category: 'group', usage: `${PREFIX}hidetag [message]`, desc: 'Mentionne tous les membres de façon discrète', scope: 'admin' },
  { name: 'groupinfo', aliases: ['ginfo'], category: 'group', usage: `${PREFIX}groupinfo`, desc: 'Affiche le nom, le nombre de membres et les admins du groupe', scope: 'group' },
  { name: 'admins', aliases: ['listadmin'], category: 'group', usage: `${PREFIX}admins`, desc: 'Liste et mentionne tous les administrateurs du groupe', scope: 'group' },
  { name: 'kick', aliases: ['remove'], category: 'group', usage: `${PREFIX}kick @membre`, desc: 'Retire un membre mentionné ou cité du groupe', scope: 'admin' },
  { name: 'add', aliases: [], category: 'group', usage: `${PREFIX}add <indicatif+numéro>`, desc: 'Ajoute un numéro international directement au groupe', scope: 'admin' },
  { name: 'promote', aliases: [], category: 'group', usage: `${PREFIX}promote @membre`, desc: 'Nomme un membre administrateur du groupe', scope: 'admin' },
  { name: 'demote', aliases: [], category: 'group', usage: `${PREFIX}demote @membre`, desc: 'Retire les droits d’administrateur d’un membre', scope: 'admin' },
  { name: 'open', aliases: ['unmute'], category: 'group', usage: `${PREFIX}open`, desc: 'Ouvre le groupe à tous les membres', scope: 'admin' },
  { name: 'close', aliases: ['mute'], category: 'group', usage: `${PREFIX}close`, desc: 'Réserve l’envoi de messages aux administrateurs', scope: 'admin' },
  { name: 'invite', aliases: ['link'], category: 'group', usage: `${PREFIX}invite`, desc: 'Récupère le lien d’invitation du groupe', scope: 'admin' },
  { name: 'revoke', aliases: ['resetlink'], category: 'group', usage: `${PREFIX}revoke`, desc: 'Réinitialise le lien d’invitation du groupe', scope: 'admin' },
  { name: 'setname', aliases: [], category: 'group', usage: `${PREFIX}setname Nouveau nom`, desc: 'Modifie le nom du groupe', scope: 'admin' },
  { name: 'setdesc', aliases: [], category: 'group', usage: `${PREFIX}setdesc Description`, desc: 'Modifie la description du groupe', scope: 'admin' },
  { name: 'warn', aliases: [], category: 'group', usage: `${PREFIX}warn @membre [raison]`, desc: 'Ajoute un avertissement (expulsion au 3e)', scope: 'admin' },
  { name: 'resetwarn', aliases: [], category: 'group', usage: `${PREFIX}resetwarn @membre`, desc: 'Réinitialise les avertissements d’un membre', scope: 'admin' },
  { name: 'del', aliases: ['delete'], category: 'group', usage: `${PREFIX}del (en réponse)`, desc: 'Supprime le message cité dans le groupe', scope: 'admin' },

  // Protections
  { name: 'antilink', aliases: [], category: 'protection', usage: `${PREFIX}antilink on/off`, desc: 'Supprime les liens non autorisés (3 avertissements = kick)', scope: 'admin' },
  { name: 'welcome', aliases: [], category: 'protection', usage: `${PREFIX}welcome on/off`, desc: 'Active ou désactive les messages de bienvenue/départ avec photo de profil', scope: 'admin' },
  { name: 'antivv', aliases: [], category: 'protection', usage: `${PREFIX}antivv on/off`, desc: 'Récupération automatique des médias vue unique', scope: 'owner' },
  { name: 'mode', aliases: [], category: 'protection', usage: `${PREFIX}mode public/private`, desc: 'Limite ou ouvre les commandes du bot aux autres utilisateurs', scope: 'owner' },
  { name: 'auth', aliases: ['allow', 'autoriser'], category: 'protection', usage: `${PREFIX}auth [@user / +numéro]`, desc: 'Autorise un numéro WhatsApp (tous pays) ou le groupe actuel à utiliser le bot', scope: 'owner' },
  { name: 'unauth', aliases: ['disallow', 'retirer'], category: 'protection', usage: `${PREFIX}unauth [@user / +numéro]`, desc: 'Retire l’autorisation d’un numéro ou du groupe actuel', scope: 'owner' },
  { name: 'authlist', aliases: ['listauth'], category: 'protection', usage: `${PREFIX}authlist`, desc: 'Affiche la liste des numéros et groupes autorisés', scope: 'owner' },

  // Médias & Utilitaires
  { name: 'vv', aliases: ['viewonce'], category: 'media', usage: `${PREFIX}vv (en réponse)`, desc: 'Récupère une image, vidéo ou audio envoyé en vue unique', scope: 'all' },
  { name: 'img', aliases: ['imagine', 'regenimg'], category: 'media', usage: `${PREFIX}img <description>`, desc: 'Génération / régénération d’image IA (nécessite une clé Gemini payante)', scope: 'all' },
  { name: 's', aliases: ['sticker'], category: 'media', usage: `${PREFIX}s (image/vidéo)`, desc: 'Convertit une image ou courte vidéo en sticker WhatsApp', scope: 'all' },
  { name: 'toimg', aliases: [], category: 'media', usage: `${PREFIX}toimg (en réponse)`, desc: 'Convertit un sticker en image standard', scope: 'all' },
  { name: 'pp', aliases: ['avatar', 'getpp'], category: 'media', usage: `${PREFIX}pp [@membre]`, desc: 'Récupère la photo de profil d’un membre ou de soi-même', scope: 'all' },
  { name: 'calc', aliases: ['math'], category: 'media', usage: `${PREFIX}calc 12 * (4 + 2)`, desc: 'Calcule une expression arithmétique de manière sécurisée', scope: 'all' },
  { name: 'say', aliases: ['echo'], category: 'media', usage: `${PREFIX}say Texte`, desc: 'Renvoie proprement le texte indiqué', scope: 'all' }
];

module.exports = {
  PORT: Number(process.env.PORT || 3000),
  HOST: '0.0.0.0',
  BOT_NAME: process.env.BOT_NAME || 'D×S MULTI BOT',
  OWNER_NAME: process.env.OWNER_NAME || 'kcorp tech',
  OWNER_NUMBER: (() => {
    const raw = String(process.env.OWNER_NUMBER || '237687960259').replace(/\D/g, '');
    return raw.length === 9 && raw.startsWith('6') ? `237${raw}` : raw;
  })(),
  OWNER_LOCAL_NUMBER: '687960259',
  VERSION: 'V15',
  PREFIX,
  SIGNATURE: process.env.SIGNATURE || '> © D×S MULTI BOT • kcorp tech',
  CHANNEL_URL: process.env.CHANNEL_URL || 'https://whatsapp.com/channel/0029VbE0WHTKWEKo9iyxl43e',
  GITHUB_URL: 'https://github.com/kc04p',
  PANEL_URL: process.env.PANEL_URL || '',
  LOGO_PATH: process.env.LOGO_PATH || './logo.jpg',
  SESSIONS_DIR: process.env.SESSIONS_DIR || './sessions',
  WELCOME_DEFAULT: process.env.WELCOME_DEFAULT !== 'false',
  ANTILINK_DEFAULT: process.env.ANTILINK_DEFAULT !== 'false',
  ANTIVV_DEFAULT: process.env.ANTIVV_DEFAULT !== 'false',
  MODE: process.env.MODE === 'private' ? 'private' : 'public',
  COMMANDS
};
