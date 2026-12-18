/**
 * Servidor de Web Push em Segundo Plano (FCM) — Rio Grande Conectado
 *
 * Roda 100% GRÁTIS no plano Free do Render + plano Spark do Firebase (sem cartão).
 * Entrega notificações mesmo com o app/navegador do usuário completamente fechado.
 *
 * Variável de ambiente obrigatória no Render:
 *   FIREBASE_SERVICE_ACCOUNT  -> conteúdo JSON completo da chave de Conta de Serviço
 *                                (Console Firebase -> Configurações -> Contas de serviço -> Gerar nova chave privada)
 *
 * Variável opcional:
 *   SITE_URL                  -> default: https://riograndelimpo.app
 */

const http = require("http");
const admin = require("firebase-admin");

const PORT = Number(process.env.PORT) || 10000;
const HOST = "0.0.0.0";
const SITE_BASE_URL = (process.env.SITE_URL || "https://riograndelimpo.app").replace(/\/+$/, "");
const IBGE_RIO_GRANDE = 4315602;

console.log(`[RG Push Server] Iniciando (Node ${process.version}, PORT=${PORT})...`);

let db = null;
let messaging = null;
let firebaseReady = false;
let firebaseError = null;

// ── Inicialização resiliente do Firebase Admin SDK ───────────────────────
function initFirebaseAdmin() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw || !raw.trim()) {
    firebaseError = "Variável FIREBASE_SERVICE_ACCOUNT não configurada no Render (Environment).";
    console.error("[ERRO]", firebaseError);
    return false;
  }

  let cred = null;
  const trimmed = raw.trim();
  const attempts = [
    () => JSON.parse(trimmed),
    () => JSON.parse(Buffer.from(trimmed, "base64").toString("utf8")),
    // Corrige caso o paste tenha inserido quebras de linha reais dentro de strings JSON
    () => JSON.parse(trimmed.replace(/\r?\n/g, "\\n"))
  ];

  let lastErr = null;
  for (const parseFn of attempts) {
    try {
      cred = parseFn();
      if (cred && typeof cred === "object") break;
    } catch (e) {
      lastErr = e;
    }
  }

  if (!cred || !cred.private_key || !cred.client_email) {
    firebaseError = `FIREBASE_SERVICE_ACCOUNT inválido: ${lastErr ? lastErr.message : "faltam campos private_key/client_email"}`;
    console.error("[ERRO]", firebaseError);
    return false;
  }

  // Garante que quebras de linha escapadas na private_key sejam reais
  if (typeof cred.private_key === "string") {
    cred.private_key = cred.private_key.replace(/\\n/g, "\n");
  }

  try {
    admin.initializeApp({
      credential: admin.credential.cert(cred)
    });
    db = admin.firestore();
    messaging = admin.messaging();
    firebaseReady = true;
    firebaseError = null;
    console.log(`[RG Push Server] Firebase Admin conectado ao projeto: ${cred.project_id || "ok"}`);
    return true;
  } catch (e) {
    firebaseError = `Falha ao inicializar Firebase Admin: ${e.message}`;
    console.error("[ERRO]", firebaseError);
    return false;
  }
}

const WEEKDAY_MAP = {
  "domingo": 0,
  "segunda-feira": 1, "segunda": 1,
  "terça-feira": 2, "terca-feira": 2, "terça": 2, "terca": 2,
  "quarta-feira": 3, "quarta": 3,
  "quinta-feira": 4, "quinta": 4,
  "sexta-feira": 5, "sexta": 5,
  "sábado": 6, "sabado": 6
};

// ── Envio em lote via FCM (com limpeza automática de tokens inválidos) ───
async function sendPushToSubscriptions(docs, { title, body, action = "home", tag = "rgc-push", urgent = false }) {
  if (!firebaseReady || !messaging) return { sent: 0, failed: 0 };

  const tokenOwnerMap = new Map();
  const tokens = [];

  for (const d of docs) {
    const s = d.data() || {};
    if (s.pushEnabled === false) continue;
    const list = Array.isArray(s.fcmTokens) ? s.fcmTokens : (s.fcmToken ? [s.fcmToken] : []);
    for (const tok of list) {
      if (typeof tok === "string" && tok.length > 20 && !tokenOwnerMap.has(tok)) {
        tokenOwnerMap.set(tok, d.ref);
        tokens.push(tok);
      }
    }
  }

  if (tokens.length === 0) return { sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  const invalidByDoc = new Map();

  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const res = await messaging.sendEachForMulticast({
      tokens: batch,
      data: {
        title: String(title || "Rio Grande Conectado"),
        body: String(body || ""),
        action: String(action || "home"),
        tag: String(tag || `rgc-${Date.now()}`),
        url: `${SITE_BASE_URL}/index.html?action=${encodeURIComponent(action || "home")}`,
        urgent: urgent ? "true" : "false"
      },
      webpush: {
        headers: {
          Urgency: urgent ? "high" : "normal",
          TTL: "86400"
        }
      }
    });

    sent += res.successCount;
    failed += res.failureCount;

    res.responses.forEach((r, idx) => {
      if (!r.success && r.error) {
        const code = r.error.code || "";
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          const badTok = batch[idx];
          const ref = tokenOwnerMap.get(badTok);
          if (ref) {
            if (!invalidByDoc.has(ref.path)) invalidByDoc.set(ref.path, { ref, bad: [] });
            invalidByDoc.get(ref.path).bad.push(badTok);
          }
        }
      }
    });
  }

  for (const { ref, bad } of invalidByDoc.values()) {
    try {
      await ref.update({
        fcmTokens: admin.firestore.FieldValue.arrayRemove(...bad)
      });
    } catch (e) { /* ok */ }
  }

  console.log(`[PUSH] "${title}" -> enviados=${sent}, falhas=${failed}`);
  return { sent, failed };
}

async function claimDedup(key, ttlMs) {
  const safeKey = String(key).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
  const ref = db.collection("push_dedup").doc(safeKey);
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && (now - (snap.data().sentAt || 0)) < ttlMs) {
      return false;
    }
    tx.set(ref, { sentAt: now }, { merge: true });
    return true;
  });
}

// ── Handlers de eventos ──────────────────────────────────────────────────
async function processAdminNotificationDoc(docSnap) {
  const n = docSnap.data();
  if (!n || !n.createdAt) return;
  if ((Date.now() - n.createdAt) > 6 * 3600000) return;

  if (!(await claimDedup(`admin_notif_${docSnap.id}`, 30 * 86400000))) return;

  const subsSnap = await db.collection("alert_subscriptions").get();
  const target = n.targetBairro || "todos";
  const matched = subsSnap.docs.filter((d) => {
    if (target === "todos") return true;
    return (d.data().bairro || "") === target;
  });

  await sendPushToSubscriptions(matched, {
    title: n.title || "Rio Grande Conectado",
    body: n.body || "",
    action: n.action || "home",
    tag: `admin-notif-${docSnap.id}`,
    urgent: true
  });
}

async function processAdminAlertDoc(docSnap) {
  const a = docSnap.data();
  if (!a || a.active === false || !a.createdAt) return;
  if ((Date.now() - a.createdAt) > 6 * 3600000) return;

  if (!(await claimDedup(`admin_alerta_${docSnap.id}`, 30 * 86400000))) return;

  const subsSnap = await db.collection("alert_subscriptions").get();
  const matched = subsSnap.docs.filter((d) => d.data().climaEnabled !== false);

  await sendPushToSubscriptions(matched, {
    title: `Alerta Climático (${a.severidade || "Aviso"})`,
    body: a.mensagem || a.tipo || "Novo alerta climático emitido para Rio Grande.",
    action: "home",
    tag: `alerta-${docSnap.id}`,
    urgent: a.severidade === "Alto"
  });
}

async function processReportStatusChange(reportId, after) {
  if (!after || !after.userId || after.userId === "anonimo") return;
  const status = after.status || "Em Andamento";
  if (status === "Em Andamento") return;

  if (!(await claimDedup(`report_${reportId}_${status}`, 30 * 86400000))) return;

  const subDoc = await db.collection("alert_subscriptions").doc(after.userId).get();
  if (!subDoc.exists || subDoc.data().protocoloEnabled === false) return;

  const dt = new Date(after.timestamp || Date.now());
  const ymd = `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}`;
  const proto = `RG-${ymd}-${String(reportId).slice(0, 4).toUpperCase()}`;

  await sendPushToSubscriptions([subDoc], {
    title: `Protocolo ${proto} atualizado`,
    body: `Seu registro (${after.address || "Rio Grande"}) mudou para "${status}".`,
    action: "protocolo",
    tag: `proto-${reportId}-${status}`
  });
}

function getSaoPauloNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false
  }).formatToParts(new Date());
  const map = {};
  parts.forEach((p) => { map[p.type] = p.value; });
  const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    dayOfWeek: wdMap[map.weekday] ?? 0,
    hour: parseInt(map.hour, 10),
    minute: parseInt(map.minute, 10)
  };
}

function parseTurnoStartMinutes(turnoStr) {
  const s = String(turnoStr || "").toLowerCase();
  const m = s.match(/(\d{1,2})h(\d{2})?/);
  if (m) return parseInt(m[1], 10) * 60 + (m[2] ? parseInt(m[2], 10) : 0);
  if (s.includes("tarde")) return 13 * 60 + 30;
  if (s.includes("noite")) return 19 * 60;
  return 7 * 60 + 30;
}

let isRunningTick = false;
async function runTick() {
  if (!firebaseReady || !db) return { ok: false, error: firebaseError || "Firebase não inicializado" };
  if (isRunningTick) return { ok: true, skipped: true };
  isRunningTick = true;
  try {
    const recentCutoff = Date.now() - 6 * 3600000;
    const notifSnap = await db.collection("notificacoes_admin").where("createdAt", ">=", recentCutoff).get();
    for (const d of notifSnap.docs) await processAdminNotificationDoc(d);

    const alertaSnap = await db.collection("alertas").where("createdAt", ">=", recentCutoff).get();
    for (const d of alertaSnap.docs) await processAdminAlertDoc(d);

    const reportsSnap = await db.collection("reports").where("disposalConfirmedAt", ">=", recentCutoff).get();
    for (const d of reportsSnap.docs) await processReportStatusChange(d.id, d.data());

    const subsSnap = await db.collection("alert_subscriptions").get();
    const allSubs = subsSnap.docs;
    if (allSubs.length === 0) return { ok: true, subscribers: 0 };

    const nowSP = getSaoPauloNow();
    const nowMin = nowSP.hour * 60 + nowSP.minute;

    // Modo Enchente ativo
    try {
      const zSnap = await db.collection("config").doc("zonas_risco").get();
      const items = (zSnap.exists && Array.isArray(zSnap.data().items)) ? zSnap.data().items : [];
      if (items.length > 0 && items.every((z) => z.visible === true)) {
        if (await claimDedup(`flood_mode_${nowSP.dateKey}`, 4 * 3600000)) {
          const climaSubs = allSubs.filter((d) => d.data().climaEnabled !== false);
          await sendPushToSubscriptions(climaSubs, {
            title: "Modo Enchente ATIVADO em Rio Grande",
            body: "Todas as zonas de risco de alagamento foram ativadas no mapa. Confira sua região.",
            action: "mapa",
            tag: `flood-mode-${nowSP.dateKey}`,
            urgent: true
          });
        }
      }
    } catch (e) { console.warn("[TICK] zonas_risco:", e.message); }

    // Coleta Seletiva por bairro
    try {
      const coletaSnap = await db.collection("config").doc("coleta_seletiva").get();
      const items = (coletaSnap.exists && Array.isArray(coletaSnap.data().items)) ? coletaSnap.data().items : [];
      const tomorrowDow = (nowSP.dayOfWeek + 1) % 7;

      for (const item of items) {
        const dow = WEEKDAY_MAP[String(item.dia || "").trim().toLowerCase()];
        if (dow === undefined || !Array.isArray(item.bairros)) continue;
        const startMin = parseTurnoStartMinutes(item.turno);

        if (dow === tomorrowDow && nowSP.hour >= 19 && nowSP.hour <= 20) {
          for (const bairro of item.bairros) {
            const matched = allSubs.filter((d) => {
              const s = d.data();
              return s.coletaEnabled !== false
                && s.bairro === bairro
                && (s.coletaTiming === "noite_anterior" || s.coletaTiming === "ambos" || !s.coletaTiming);
            });
            if (matched.length === 0) continue;
            if (await claimDedup(`coleta_eve_${nowSP.dateKey}_${bairro}`, 20 * 3600000)) {
              const shortB = bairro.split("(")[0].trim();
              await sendPushToSubscriptions(matched, {
                title: "Coleta Seletiva amanhã no seu bairro",
                body: `${item.dia} (${item.turno}) em ${shortB}. Já deixe seus recicláveis separados.`,
                action: "coleta",
                tag: `coleta-eve-${nowSP.dateKey}`
              });
            }
          }
        }

        const diffMin = startMin - nowMin;
        if (dow === nowSP.dayOfWeek && diffMin >= 60 && diffMin <= 135) {
          for (const bairro of item.bairros) {
            const matched = allSubs.filter((d) => {
              const s = d.data();
              return s.coletaEnabled !== false
                && s.bairro === bairro
                && (s.coletaTiming === "2h_antes" || s.coletaTiming === "ambos" || !s.coletaTiming);
            });
            if (matched.length === 0) continue;
            if (await claimDedup(`coleta_2h_${nowSP.dateKey}_${bairro}`, 16 * 3600000)) {
              const shortB = bairro.split("(")[0].trim();
              await sendPushToSubscriptions(matched, {
                title: "Coleta Seletiva em breve!",
                body: `O caminhão passa em breve (${item.turno}) em ${shortB}. Disponha os recicláveis na frente de casa.`,
                action: "coleta",
                tag: `coleta-2h-${nowSP.dateKey}`
              });
            }
          }
        }
      }
    } catch (e) { console.warn("[TICK] coleta:", e.message); }

    const climaSubs = allSubs.filter((d) => d.data().climaEnabled !== false);
    if (climaSubs.length > 0) {
      // Nível da Lagoa (FURG CCMAR)
      try {
        const res = await fetch("https://api-medidas-porto-7bni.onrender.com/dados/sensor_1");
        if (res.ok) {
          const dados = await res.json();
          const sensor = dados && dados.dado ? dados.dado : null;
          const cota = sensor ? parseFloat(sensor.valor) : NaN;
          if (isFinite(cota) && cota >= 80) {
            if (await claimDedup(`lagoa_80_${nowSP.dateKey}`, 6 * 3600000)) {
              await sendPushToSubscriptions(climaSubs, {
                title: "Lagoa dos Patos acima da cota de inundação",
                body: `Cota atual em ${cota} cm (cota de inundação: 80 cm · FURG CCMAR). Confira o mapa de risco.`,
                action: "mapa",
                tag: `lagoa-80-${nowSP.dateKey}`,
                urgent: true
              });
            }
          } else if (isFinite(cota) && cota >= 60) {
            if (await claimDedup(`lagoa_60_${nowSP.dateKey}`, 8 * 3600000)) {
              await sendPushToSubscriptions(climaSubs, {
                title: "Nível da Lagoa dos Patos em atenção",
                body: `Cota atual em ${cota} cm (faixa de atenção: 60–80 cm · FURG CCMAR).`,
                action: "mapa",
                tag: `lagoa-60-${nowSP.dateKey}`
              });
            }
          }
        }
      } catch (e) { console.warn("[TICK] lagoa:", e.message); }

      // Avisos oficiais do INMET (IBGE 4315602)
      try {
        const res = await fetch("https://radarmeteorologico.com.br/api/v1/alertas?uf=RS");
        if (res.ok) {
          const data = await res.json();
          const ativos = (Array.isArray(data.alertas) ? data.alertas : []).filter((a) => {
            if (!a || a.futuro === true) return false;
            return Array.isArray(a.geocodes) && a.geocodes.some((c) => Number(c) === IBGE_RIO_GRANDE);
          });
          if (ativos.length > 0) {
            const p = ativos[0];
            const dedupId = `inmet_${p.id || p.evento || "aviso"}_${nowSP.dateKey}`;
            if (await claimDedup(dedupId, 12 * 3600000)) {
              await sendPushToSubscriptions(climaSubs, {
                title: `Aviso INMET (${p.severidade || "Vigente"})`,
                body: `${p.evento || "Aviso meteorológico"} vigente para Rio Grande / RS.`,
                action: "home",
                tag: dedupId,
                urgent: Number(p.nivel) >= 2
              });
            }
          }
        }
      } catch (e) { console.warn("[TICK] inmet:", e.message); }
    }

    return { ok: true, subscribers: allSubs.length };
  } finally {
    isRunningTick = false;
  }
}

function startRealtimeWatchers() {
  if (!firebaseReady || !db) return;

  db.collection("notificacoes_admin").onSnapshot((snap) => {
    snap.docChanges().forEach((change) => {
      if (change.type === "added") {
        processAdminNotificationDoc(change.doc).catch((e) => console.error("[notificacoes_admin]", e));
      }
    });
  }, (err) => console.error("[watcher notificacoes_admin]", err));

  db.collection("alertas").onSnapshot((snap) => {
    snap.docChanges().forEach((change) => {
      if (change.type === "added") {
        processAdminAlertDoc(change.doc).catch((e) => console.error("[alertas]", e));
      }
    });
  }, (err) => console.error("[watcher alertas]", err));

  const prevReportStatuses = new Map();
  let reportsBooted = false;
  db.collection("reports").onSnapshot((snap) => {
    snap.docChanges().forEach((change) => {
      const id = change.doc.id;
      const d = change.doc.data() || {};
      const st = d.status || "Em Andamento";
      const old = prevReportStatuses.get(id);
      prevReportStatuses.set(id, st);
      if (reportsBooted && change.type === "modified" && old && old !== st) {
        processReportStatusChange(id, d).catch((e) => console.error("[reports]", e));
      }
    });
    reportsBooted = true;
  }, (err) => console.error("[watcher reports]", err));
}

// ── Servidor HTTP (abre porta imediatamente em 0.0.0.0 para o Render) ────
const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const pathname = (req.url || "/").split("?")[0];

  // Resposta instantânea para health check do Render
  if (pathname === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "rg-push-server", firebaseReady, error: firebaseError }));
    return;
  }

  if (pathname === "/health") {
    if (!firebaseReady || !db) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, service: "rg-push-server", firebaseReady: false, error: firebaseError, devices: 0 }));
      return;
    }
    try {
      const subsSnap = await db.collection("alert_subscriptions").get();
      let devices = 0;
      subsSnap.forEach((d) => {
        const s = d.data() || {};
        const toks = Array.isArray(s.fcmTokens) ? s.fcmTokens.filter(Boolean) : (s.fcmToken ? [s.fcmToken] : []);
        devices += toks.length;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "rg-push-server", firebaseReady: true, devices, uptimeSec: Math.round(process.uptime()) }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, firebaseReady: true, error: e.message }));
    }
    return;
  }

  if (pathname === "/tick") {
    try {
      const result = await runTick();
      res.writeHead(result.ok === false ? 500 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "Not found" }));
});

// Abre a porta imediatamente (evita timeout no Render) e só depois conecta no Firebase
server.listen(PORT, HOST, () => {
  console.log(`[RG Push Server] Online em http://${HOST}:${PORT}`);
  if (initFirebaseAdmin()) {
    startRealtimeWatchers();
    runTick().catch((e) => console.error("[boot tick]", e));
    setInterval(() => runTick().catch((e) => console.error("[interval tick]", e)), 15 * 60 * 1000);
  }
});
