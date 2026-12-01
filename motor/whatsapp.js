// Conexión de cada bot con WhatsApp (por QR o por código), usando Baileys.
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import { DATOS, botPorId, guardar } from './store.js';

const mod = await import('@whiskeysockets/baileys');
const B = mod.useMultiFileAuthState ? mod : mod.default;
const makeWASocket = B.makeWASocket || (typeof B.default === 'function' ? B.default : mod.default);

const logger = pino({ level: 'silent' });
const sesiones = new Map();
const dormir = ms => new Promise(r => setTimeout(r, ms));
const dirSesion = id => path.join(DATOS, 'sesiones', id);

const limite = (promesa, ms) => Promise.race([promesa, dormir(ms).then(() => { throw new Error('tardó demasiado'); })]);

// Versión de WhatsApp Web: se pregunta a WhatsApp mismo. La que publica Baileys puede quedar vieja
// y entonces WhatsApp rechaza la conexión (error 405) sin mostrar el QR. Se recuerda la última buena.
const ARCHIVO_VERSION = path.join(DATOS, 'version-whatsapp.json');
let version = null, versionHasta = 0;
async function versionWhatsApp() {
  if (version && Date.now() < versionHasta) return version;
  const fuentes = [
    () => B.fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) }),
    () => { const v = JSON.parse(fs.readFileSync(ARCHIVO_VERSION, 'utf8')); return { version: v, isLatest: Array.isArray(v) && v.length === 3 }; },
    () => limite(B.fetchLatestBaileysVersion(), 10000)
  ];
  for (const [i, fuente] of fuentes.entries()) {
    try {
      const r = await fuente();
      if (!r?.isLatest) continue;
      version = r.version;
      versionHasta = Date.now() + (i === 0 ? 6 * 3600000 : 300000);
      if (i === 0) { try { fs.writeFileSync(ARCHIVO_VERSION, JSON.stringify(version)); } catch { /* solo es un recuerdo */ } }
      return version;
    } catch { /* prueba la siguiente */ }
  }
  return undefined; // usa la versión incluida
}

let alMensaje = async () => {};
export const alRecibir = fn => { alMensaje = fn; };

export function estado(botId) {
  const s = sesiones.get(botId);
  return { estado: s?.estado || 'desconectado', qr: s?.qr || null, codigo: s?.codigo || null, numero: s?.numero || botPorId(botId)?.numero || null, error: s?.error || null };
}
export const conectado = botId => sesiones.get(botId)?.estado === 'conectado';

export async function iniciar(botId, opc = {}) {
  const previa = sesiones.get(botId);
  if (previa?.sock && previa.estado !== 'desconectado') return;
  const s = { estado: 'iniciando', quiere: true, opc, enviados: new Set(), intentos: previa?.intentos || 0, error: opc.reintento ? previa?.error : null };
  sesiones.set(botId, s);

  const vigente = () => sesiones.get(botId) === s && s.quiere;
  let state, saveCreds, version, sock;
  try {
    version = await versionWhatsApp();
    if (!vigente()) return;
    ({ state, saveCreds } = await B.useMultiFileAuthState(dirSesion(botId)));
  } catch (e) {
    s.estado = 'desconectado'; s.error = 'No se pudo preparar la conexión: ' + e.message;
    throw e;
  }
  if (!vigente()) return; // lo detuvieron o desvincularon mientras se preparaba
  sock = makeWASocket({
    auth: state, version, logger, browser: B.Browsers.ubuntu('Chrome'),
    printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false, generateHighQualityLinkPreview: false
  });
  s.sock = sock;
  // Si ya se desvinculó, la carpeta no existe: no guardar (y que un fallo al guardar no tumbe el motor).
  sock.ev.on('creds.update', () => {
    if (sesiones.get(botId) !== s || s.borrada) return;
    Promise.resolve(saveCreds()).catch(e => console.error('[whatsapp] guardar sesión', e.message));
  });

  sock.ev.on('connection.update', async u => {
    if (sesiones.get(botId) !== s) return;
    if (u.qr) {
      if (opc.modo === 'codigo' && opc.telefono) {
        if (!s.codigo) {
          try { s.codigo = await sock.requestPairingCode(String(opc.telefono).replace(/\D/g, '')); s.estado = 'codigo'; }
          catch { s.error = 'No se pudo generar el código. Revisa el número (con indicativo del país) e inténtalo de nuevo.'; }
        }
      } else {
        s.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
        s.estado = 'qr';
      }
    }
    if (u.connection === 'open') {
      s.estado = 'conectado'; s.qr = null; s.codigo = null; s.error = null; s.intentos = 0;
      s.numero = (sock.user?.id || '').split(':')[0].split('@')[0];
      const bot = botPorId(botId);
      if (bot) { bot.numero = s.numero; bot.activo = true; guardar(); }
      console.log(`[whatsapp] ${bot?.nombre || botId} conectado (${s.numero})`);
    }
    if (u.connection === 'close') {
      const codigo = u.lastDisconnect?.error?.output?.statusCode;
      s.estado = 'desconectado'; s.sock = null; s.qr = null; s.codigo = null;
      console.log(`[whatsapp] ${botPorId(botId)?.nombre || botId} cerrado (código ${codigo ?? '?'})`);
      if (codigo === 405) {
        versionHasta = 0;
        s.error = 'WhatsApp rechazó la conexión (405: versión desactualizada). Se reintenta solo en unos segundos.';
      }
      if (codigo === B.DisconnectReason.loggedOut) {
        s.borrada = true;
        s.error = 'WhatsApp cerró esta sesión. Pulsa Iniciar bot y escanea el QR otra vez.';
        fs.rmSync(dirSesion(botId), { recursive: true, force: true });
        const bot = botPorId(botId);
        if (bot) { bot.activo = false; bot.numero = null; guardar(); }
        s.quiere = false; s.numero = null;
      } else if (s.quiere) {
        s.intentos++;
        setTimeout(() => {
          if (sesiones.get(botId) === s && s.quiere) iniciar(botId, { ...opc, reintento: true }).catch(e => console.error('[whatsapp] reconexión', e.message));
        }, Math.min(30000, 2000 * s.intentos));
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) Promise.resolve(alMensaje(botId, m, s)).catch(e => console.error('[mensaje]', e));
  });
}

export function detener(botId) {
  const s = sesiones.get(botId);
  const bot = botPorId(botId);
  if (bot) { bot.activo = false; guardar(); }
  if (!s) return;
  s.quiere = false;
  try { s.sock?.end(undefined); } catch { /* ya estaba cerrado */ }
  s.estado = 'desconectado'; s.sock = null; s.qr = null; s.codigo = null;
}

export async function desvincular(botId) {
  const s = sesiones.get(botId);
  if (s) { s.quiere = false; s.borrada = true; }
  sesiones.delete(botId);
  // Avisa a WhatsApp, pero sin esperar para siempre: aunque no responda, se desvincula aquí.
  if (s?.sock && s.estado === 'conectado') { try { await limite(s.sock.logout(), 6000); } catch { /* sin conexión */ } }
  try { s?.sock?.end(undefined); } catch { /* ya estaba cerrado */ }
  fs.rmSync(dirSesion(botId), { recursive: true, force: true });
  const bot = botPorId(botId);
  if (bot) { bot.activo = false; bot.numero = null; guardar(); }
}

export async function enviar(botId, jid, contenido) {
  const s = sesiones.get(botId);
  if (!s?.sock || s.estado !== 'conectado') throw new Error('El bot no está conectado a WhatsApp');
  const r = await s.sock.sendMessage(jid, contenido);
  if (r?.key?.id) {
    if (s.enviados.size > 5000) s.enviados.clear();
    s.enviados.add(r.key.id);
  }
  return r;
}

// Muestra "escribiendo..." un momento para que el envío se vea humano.
export async function escribiendo(botId, jid, ms) {
  const sock = sesiones.get(botId)?.sock;
  if (!sock) return;
  try {
    await sock.sendPresenceUpdate('composing', jid);
    await dormir(ms);
    await sock.sendPresenceUpdate('paused', jid);
  } catch { /* la presencia es opcional */ }
}

export function descargar(botId, m) {
  const sock = sesiones.get(botId)?.sock;
  return B.downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock?.updateMediaMessage });
}
