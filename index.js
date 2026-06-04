const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const express = require('express');
const qrcode = require('qrcode');

const app = express();
app.use(express.json());

// CORS
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

let sock;
let qrCodeDataUrl = '';
let isConnected = false;
let connectedSince = null;

const SESSION_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

// Lee el webhook de variable de entorno O usa el hardcodeado como fallback
const APPS_SCRIPT_WEBHOOK = process.env.WEBHOOK_URL || "https://script.google.com/macros/s/AKfycbxeobIArpeWkM1W3m52du12XR2lshal6GPgru3jIoSoZSgyhB_2zBZPvWeF8wJQX4s63w/exec";

console.log("🔗 Webhook configurado:", APPS_SCRIPT_WEBHOOK);

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`Usando WA v${version.join('.')}, isLatest: ${isLatest}`);

    sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        browser: ["Piloto Digital", "Chrome", "1.0.0"],
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log("Nuevo QR generado...");
            qrCodeDataUrl = await qrcode.toDataURL(qr);
            isConnected = false;
            connectedSince = null;
        }

        if (connection === 'close') {
            isConnected = false;
            connectedSince = null;

            // FIX: Correcta detección de logout vs desconexión temporal
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`Conexión cerrada. Código: ${statusCode}. Reconectando: ${shouldReconnect}`);

            if (shouldReconnect) {
                // Esperar un poco más si hubo un error de servidor (restart loop prevention)
                const delay = (statusCode === 503 || statusCode === 500) ? 10000 : 3000;
                setTimeout(connectToWhatsApp, delay);
            } else {
                console.log("⚠️ Sesión cerrada (loggedOut). Se necesita escanear QR de nuevo.");
                // Limpiar sesión vieja para que genere QR fresco
                try {
                    const fs = require('fs');
                    if (fs.existsSync('auth_info_baileys')) {
                        fs.rmSync('auth_info_baileys', { recursive: true, force: true });
                        console.log("🗑️ Sesión anterior eliminada. Reiniciando para generar QR...");
                    }
                } catch(e) {
                    console.error("Error limpiando sesión:", e.message);
                }
                setTimeout(connectToWhatsApp, 5000);
            }
        } else if (connection === 'open') {
            qrCodeDataUrl = '';
            isConnected = true;
            connectedSince = Date.now();
            console.log("✅ WhatsApp conectado correctamente!");
        }
    });

    // === ESCUCHAR MENSAJES ENTRANTES ===
    sock.ev.on('messages.upsert', async (m) => {
        try {
            const msg = m.messages[0];
            if (!msg.message || msg.key.fromMe || msg.key.remoteJid.includes('@g.us')) return;

            // Extraer texto de cualquier tipo de mensaje
            const text = msg.message.conversation
                || msg.message.extendedTextMessage?.text
                || msg.message.buttonsResponseMessage?.selectedButtonId
                || msg.message.listResponseMessage?.singleSelectReply?.selectedRowId
                || '';
            if (!text) return;

            const senderNumber = msg.key.remoteJid.split('@')[0];
            console.log(`📩 Mensaje de ${senderNumber}: ${text}`);

            const payload = JSON.stringify({ 
                numero: senderNumber, 
                mensaje: text,
                botNumero: sock.user?.id?.split(':')[0] || ""
            });

            console.log(`📤 Enviando a webhook: ${APPS_SCRIPT_WEBHOOK}`);
            console.log(`📦 Payload: ${payload}`);

            // Llamar al webhook de Google Apps Script
            // Google redirige (302) de /macros/s/.../exec a otro host, así que
            // debemos seguir los redirects manualmente con https nativo.
            try {
                const https = require('https');

                function postWithRedirects(url, body, attempt) {
                    if (attempt > 5) {
                        console.error("❌ Demasiados redirects para webhook");
                        return;
                    }
                    const urlObj = new URL(url);
                    const options = {
                        hostname: urlObj.hostname,
                        path: urlObj.pathname + urlObj.search,
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(body)
                        }
                    };

                    const req = https.request(options, (res) => {
                        // Si Google redirige (302/301), seguimos el redirect
                        if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location) {
                            console.log(`🔄 Redirect ${res.statusCode} -> ${res.headers.location}`);
                            postWithRedirects(res.headers.location, body, attempt + 1);
                        } else {
                            let data = '';
                            res.on('data', chunk => data += chunk);
                            res.on('end', () => {
                                console.log(`✅ Webhook respondió (${res.statusCode}): ${data.substring(0, 200)}`);
                            });
                        }
                    });

                    req.on('error', (e) => {
                        console.error("❌ Error webhook:", e.message);
                    });

                    req.write(body);
                    req.end();
                }

                postWithRedirects(APPS_SCRIPT_WEBHOOK, payload, 0);

            } catch(err) {
                console.error("❌ Error enviando webhook:", err.message);
            }

        } catch (err) {
            console.error("❌ Error procesando mensaje:", err);
        }
    });
}

connectToWhatsApp();

// === RUTAS ===
app.get('/', (req, res) => {
    if (qrCodeDataUrl) {
        res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Piloto Digital - QR</title>
        <style>body{font-family:Arial,sans-serif;background:#0a0a0f;color:white;text-align:center;padding:40px}
        h2{color:#6c5ce7}img{border:3px solid #00cec9;padding:15px;border-radius:15px;width:280px}</style></head>
        <body><h2>⚡ Piloto Digital</h2><p>Escanea con WhatsApp → Dispositivos vinculados</p>
        <img src="${qrCodeDataUrl}"/><p style="color:#888;font-size:13px">Si el QR no funciona, recarga (F5)</p></body></html>`);
    } else {
        res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Piloto Digital</title>
        <style>body{font-family:Arial,sans-serif;background:#0a0a0f;color:white;text-align:center;padding:80px}
        h1{color:#00cec9}</style></head>
        <body><h1>✅ Motor Conectado</h1><p>El bot está enlazado y listo para enviar y recibir mensajes.</p></body></html>`);
    }
});

app.get('/ping', (req, res) => {
    res.json({ status: 'alive', connected: isConnected, ts: Date.now() });
});

app.get('/status', (req, res) => {
    let sessionAgeMs = null;
    let sessionRemainingMs = null;

    if (isConnected && connectedSince) {
        sessionAgeMs = Date.now() - connectedSince;
        sessionRemainingMs = Math.max(0, SESSION_DURATION_MS - sessionAgeMs);
    }

    res.json({
        connected: isConnected,
        hasQr: !!qrCodeDataUrl,
        connectedSince: connectedSince,
        sessionAgeMs: sessionAgeMs,
        sessionRemainingMs: sessionRemainingMs
    });
});

app.get('/qr', (req, res) => {
    if (qrCodeDataUrl) {
        res.json({ qr: qrCodeDataUrl, status: 'pending_scan' });
    } else if (isConnected) {
        res.json({ qr: null, status: 'connected' });
    } else {
        res.json({ qr: null, status: 'waiting_qr' });
    }
});

app.post('/enviar', async (req, res) => {
    try {
        const { numero, mensaje } = req.body;
        if (!numero || !mensaje) return res.status(400).json({ error: "Falta número o mensaje" });
        let numLimpio = numero.replace(/\D/g, '');
        const idJid = numLimpio + "@s.whatsapp.net";
        await sock.sendMessage(idJid, { text: mensaje });
        console.log(`✉️ Enviado a ${numLimpio}`);
        res.json({ status: "Enviado con éxito" });
    } catch (error) {
        console.error("Error al enviar:", error.message);
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Piloto Digital activo en puerto ${PORT}`));
