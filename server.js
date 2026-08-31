"use strict";
// ---------------------------------------------------------------------------
// SuperCode Railway - serveur API OpenAI-compatible + relais long-poll.
//
// Architecture :
//   zcode/client --HTTP--> ce serveur (Railway) --WebSocket--> script JS
//   (colle dans la console d'un onglet Chromium ouvert sur chatgpt.com)
//   Le script JS pilote le DOM de ChatGPT (saisie, envoi, lecture reponse).
//
// Le serveur heberge aussi une page /bridge qui sert le script client et
// permet de le coller automatiquement (bookmarklet-like) : on ouvre
// https://<app>.up.railway.app/bridge dans l'onglet ChatGPT logge, on colle
// le script dans la console, et le pont s'etablit.
// ---------------------------------------------------------------------------

const http = require("http");
const crypto = require("crypto");
const logic = require("./logic");
const browser = require("./browser");

const PORT = process.env.PORT || 3000;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || "";
const MODEL_NAME = process.env.MODEL_NAME || "supercode";

// ------------------------------------------------------------- Etat pont
// Un seul pont actif a la fois (une conversation ChatGPT pilotee).
// "Connecte" = dernier contact (/bridge/poll ou /bridge/answer) recent.
const BRIDGE_STALE_MS = 40000;
let lastBridgeSeen = 0;

function bridgeConnected() {
  return Date.now() - lastBridgeSeen < BRIDGE_STALE_MS;
}

function log(tag, message) {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}] [${tag}] ${message}`);
}

// ------------------------------------------------- Pont WebSocket (sortant)
// Le serveur n'ecoute PAS de WebSocket entrant : Railway ne route que HTTP.
// Astuce : le script client etablit un WebSocket vers un serveur de relais
// public ? Non - plus simple et sans dependance : LONG-POLLING inverse.
//
// En fait le plus fiable sans dependance externe : le client interroge en
// boucle (polling) /bridge/poll et POSTe ses reponses sur /bridge/answer.
// Zero WebSocket, zero dependance npm, traverse tous les proxies.
// (Un WebSocket sortant marcherait aussi via un upgrade HTTP, mais le
// polling est plus robuste face aux timeouts Railway et au mode veille.)

const pollQueue = []; // prompts en attente d'etre recus par le client
let pollWaiters = []; // reponses long-poll en attente d'un prompt

function enqueuePrompt(prompt) {
  const waiter = pollWaiters.shift();
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.res.writeHead(200, { "Content-Type": "application/json" });
    waiter.res.end(JSON.stringify({ prompt }));
    return;
  }
  const native = nativeWaiters.shift();
  if (native) {
    clearTimeout(native.timer);
    native.resolve(prompt);
    return;
  }
  pollQueue.push(prompt);
}

function sendToBridge(prompt, timeoutMs) {
  return new Promise((resolve, reject) => {
    // Le client poll : on met le prompt en file, il sera servi au
    // prochain /bridge/poll.
    const entry = { resolve, reject };
    const timer = setTimeout(() => {
      const index = answerWaiters.indexOf(entry);
      if (index >= 0) answerWaiters.splice(index, 1);
      reject(new Error(`Le pont navigateur n'a pas repondu en ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    entry.timer = timer;
    answerWaiters.push(entry);
    enqueuePrompt(prompt);
  });
}

const answerWaiters = []; // {resolve, reject, timer}

function resolveAnswer(payload) {
  const entry = answerWaiters.shift();
  if (!entry) return false;
  clearTimeout(entry.timer);
  entry.resolve(payload);
  return true;
}

// --------------------------------------- Canal natif (navigateur heberge)
// Le Chromium heberge (browser.js) ne passe pas par HTTP : puppeteer expose
// des fonctions natives dans la page, insensibles a la CSP de chatgpt.com.
// Meme file (pollQueue), waiters dedies - un seul pont actif a la fois.
const nativeWaiters = []; // {resolve, timer}

function takePromptNative(timeoutMs) {
  lastBridgeSeen = Date.now(); // le pont heberge compte comme "connecte"
  return new Promise((resolve) => {
    if (pollQueue.length) {
      resolve(pollQueue.shift());
      return;
    }
    const waiter = {
      resolve,
      timer: setTimeout(() => {
        const index = nativeWaiters.indexOf(waiter);
        if (index >= 0) nativeWaiters.splice(index, 1);
        resolve(null); // long-poll expire
      }, Math.min(timeoutMs || 20000, 25000)),
    };
    nativeWaiters.push(waiter);
  });
}

function submitAnswerNative(payload) {
  lastBridgeSeen = Date.now();
  return resolveAnswer(payload);
}

// ------------------------------------------------------------- HTTP utils
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function sendJson(res, payload, status = 200) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

// Ecriture protegee : le client HTTP a pu deconnecter (ECONNRESET) pendant
// que la reponse etait en preparation - on ignore silencieusement.
function safeWrite(res, chunk) {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.write(chunk);
  } catch (error) {
    /* socket morte : rien a faire */
  }
}

function safeEnd(res) {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.end();
  } catch (error) {
    /* socket morte : rien a faire */
  }
}

function completionId() {
  return `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
}

// ------------------------------------------------------- Page /bridge (UI)
function bridgePage() {
  const tokenParam = BRIDGE_TOKEN ? "?token=" + encodeURIComponent(BRIDGE_TOKEN) : "";
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>SuperCode Bridge</title>
<style>
  body { font-family: Consolas, monospace; background: #1e1e2e; color: #cdd6f4;
         max-width: 720px; margin: 60px auto; padding: 0 20px; }
  h1 { font-size: 20px; color: #89b4fa; }
  .box { background: #313244; border-radius: 8px; padding: 16px; margin: 16px 0; }
  .ok { color: #a6e3a1; } .ko { color: #f38ba8; } .warn { color: #f9e2af; }
  code { color: #fab387; }
  button { background: #89b4fa; color: #1e1e2e; border: 0; border-radius: 6px;
           padding: 10px 18px; font-weight: bold; cursor: pointer; }
  #log { white-space: pre-wrap; font-size: 12px; max-height: 300px;
         overflow-y: auto; }
</style>
</head>
<body>
<h1>SuperCode Bridge</h1>
<div class="box" id="status">Initialisation...</div>
<div class="box">
  <p>Ouvre <code>chatgpt.com</code> dans un onglet, connecte-toi, puis
  reviens sur cette page et clique sur <b>Demarrer le pont</b> : le script
  sera injecte dans l'onglet ChatGPT via <code>window.open</code> + bookmarklet.</p>
  <button id="start">Demarrer le pont</button>
</div>
<div class="box"><div id="log"></div></div>
<script>
  const TOKEN = ${JSON.stringify(BRIDGE_TOKEN)};
  const BASE = location.origin;
  const logEl = document.getElementById("log");
  const statusEl = document.getElementById("status");
  function logLine(line) {
    logEl.textContent += new Date().toLocaleTimeString() + "  " + line + "\\n";
    logEl.scrollTop = logEl.scrollHeight;
  }
  // Le script client est servi par /bridge/client.js ; on l'injecte dans un
  // onglet chatgpt.com via un bookmarklet impossible (CORS) -> a la place,
  // on ouvre la page client dans un popup et on copie le script.
  document.getElementById("start").addEventListener("click", async () => {
    statusEl.textContent = "Recuperation du script client...";
    const response = await fetch(BASE + "/bridge/client.js");
    const code = await response.text();
    logLine("Script client recupere (" + code.length + " caracteres).");
    logLine("Ouvre la console (F12) sur l'onglet ChatGPT et colle le script,");
    logLine("ou clique sur le bouton 2 ci-dessous pour l'ouvrir dans un onglet.");
    // Bouton 2 : ouvre une page qui affiche le script pret a copier.
    const win = window.open("", "_blank");
    if (win) {
      win.document.write(
        '<!DOCTYPE html><html><head><meta charset="utf-8">' +
        "<title>Script SuperCode a coller dans la console ChatGPT</title>" +
        "<style>body{font-family:monospace;background:#1e1e2e;color:#cdd6f4;" +
        "margin:40px;white-space:pre-wrap;word-break:break-all}</style></head>" +
        "<body>" +
        "<h2>1. Ouvre chatgpt.com dans un onglet et connecte-toi.</h2>" +
        "<h2>2. F12 (console) sur CET onglet, colle TOUT le script ci-dessous, Entree.</h2>" +
        "<textarea style='width:100%;height:70vh;background:#313244;color:#cdd6f4;" +
        "border:0;padding:12px;font-family:monospace' onclick='this.select()'>" +
        code.replace(/&/g, "&").replace(/</g, "<") +
        "</textarea></body></html>"
      );
      win.document.close();
    }
    statusEl.innerHTML = '<span class="warn">Script genere : colle-le dans la console de chatgpt.com</span>';
  });
  // Statut du pont en direct.
  setInterval(async () => {
    try {
      const response = await fetch(BASE + "/bridge/status");
      const data = await response.json();
      statusEl.innerHTML = data.connected
        ? '<span class="ok">Pont actif - dernier contact il y a ' +
          Math.round((Date.now() - data.lastSeen) / 1000) + 's</span>'
        : '<span class="ko">Pont inactif - colle le script dans la console ChatGPT</span>';
    } catch (error) {
      statusEl.innerHTML = '<span class="ko">Serveur injoignable</span>';
    }
  }, 5000);
</script>
</body>
</html>`;
}

// ------------------------------------------------- Script client (servi)
function clientScript() {
  return CLIENT_SCRIPT_SOURCE;
}

// Le script client complet est defini dans client.js (module) et servi brut.
const CLIENT_SCRIPT_SOURCE = require("fs").readFileSync(
  require("path").join(__dirname, "client.js"),
  "utf-8"
);

// ------------------------------------------------------------- Handler
const server = http.createServer(async (req, res) => {
  // Un client HTTP qui deconnecte (ECONNRESET) ne doit JAMAIS faire crasher
  // le serveur : on absorbe les erreurs de socket des deux cotes.
  req.on("error", () => {});
  res.on("error", () => {});

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end();
    return;
  }

  // ---------------------------------------------------------- /health
  if (path === "/health") {
    sendJson(res, { ok: true, bridge: bridgeConnected(), hosted: browser.state });
    return;
  }

  // ------------------------------------------------------ /v1/models
  if (path === "/v1/models") {
    sendJson(res, {
      object: "list",
      data: [{ id: MODEL_NAME, object: "model", owned_by: "supercode" }],
    });
    return;
  }

  // --------------------------------------------------- /bridge (page)
  if (path === "/bridge" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(bridgePage());
    return;
  }

  // ------------------------------------------- /bridge/client.js (script)
  if (path === "/bridge/client.js" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(clientScript());
    return;
  }

  // ------------------------------------------- /bridge/status (statut)
  if (path === "/bridge/status" && req.method === "GET") {
    sendJson(res, {
      connected: bridgeConnected(),
      lastSeen: lastBridgeSeen,
      hosted: browser.state,
      memoryMB: Math.round(process.memoryUsage().rss / 1048576),
    });
    return;
  }

  // ---------------------------------------- /bridge/screen (capture)
  // Capture d'ecran du Chromium heberge : diagnostic a distance (page de
  // login, Cloudflare, captcha...). Ouvre l'URL dans un navigateur.
  if (path === "/bridge/screen" && req.method === "GET") {
    const png = await browser.screenshot();
    if (!png) {
      sendJson(res, { error: "navigateur heberge inactif" }, 503);
      return;
    }
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(png);
    return;
  }

  // --------------------------------------------- /bridge/poll (long-poll)
  if (path === "/bridge/poll" && req.method === "GET") {
    // Le script client demande le prochain prompt a envoyer a ChatGPT.
    if (BRIDGE_TOKEN && url.searchParams.get("token") !== BRIDGE_TOKEN) {
      sendJson(res, { error: "token invalide" }, 401);
      return;
    }
    lastBridgeSeen = Date.now(); // marque le pont comme actif
    if (pollQueue.length) {
      const prompt = pollQueue.shift();
      sendJson(res, { prompt });
      return;
    }
    // Long-poll : on garde la requete ouverte jusqu'a 25s (Railway timeout).
    const waiter = {
      res,
      timer: setTimeout(() => {
        const index = pollWaiters.indexOf(waiter);
        if (index >= 0) pollWaiters.splice(index, 1);
        sendJson(res, { prompt: null });
      }, 25000),
    };
    pollWaiters.push(waiter);
    // Client parti avant la fin du long-poll : on retire le waiter.
    req.on("close", () => {
      const index = pollWaiters.indexOf(waiter);
      if (index >= 0) {
        clearTimeout(waiter.timer);
        pollWaiters.splice(index, 1);
      }
    });
    return;
  }

  // ------------------------------------------- /bridge/answer (reponse)
  if (path === "/bridge/answer" && req.method === "POST") {
    if (BRIDGE_TOKEN && url.searchParams.get("token") !== BRIDGE_TOKEN) {
      sendJson(res, { error: "token invalide" }, 401);
      return;
    }
    lastBridgeSeen = Date.now();
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (error) {
      sendJson(res, { error: "JSON invalide" }, 400);
      return;
    }
    resolveAnswer(payload);
    sendJson(res, { ok: true });
    return;
  }

  // ------------------------------------------- /bridge/heartbeat
  if (path === "/bridge/heartbeat" && req.method === "GET") {
    lastBridgeSeen = Date.now();
    sendJson(res, { ok: true });
    return;
  }

  // ------------------------------------------- /v1/chat/completions
  if (path === "/v1/chat/completions" && req.method === "POST") {
    handleChatCompletion(req, res).catch((error) => {
      log("api", `Erreur : ${error.message}`);
      if (!res.headersSent) {
        sendJson(res, { error: { message: String(error.message) } }, 500);
      }
    });
    return;
  }

  sendJson(res, { error: { message: `Route inconnue : ${path}` } }, 404);
});

// ------------------------------------------------- /v1/chat/completions
async function handleChatCompletion(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    sendJson(res, { error: { message: "JSON invalide" } }, 400);
    return;
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || !messages.length) {
    sendJson(res, {
      error: { message: "Le champ 'messages' doit etre une liste non vide." },
    }, 400);
    return;
  }

  const stream = Boolean(body.stream);
  const model = String(body.model || MODEL_NAME);
  const tools = Array.isArray(body.tools) ? body.tools : null;
  const requestId = completionId();
  const created = Math.floor(Date.now() / 1000);

  // Intercept = mode tools : le tool_call est retourne au client.
  const intercept = Boolean(tools && tools.length);

  let prompt;
  let diverged;
  try {
    [prompt, diverged] = logic.buildPrompt(messages);
  } catch (error) {
    sendJson(res, { error: { message: String(error.message) } }, 400);
    return;
  }

  // Dernier message utilisateur brut : sert au renvoi automatique quand
  // ChatGPT se bloque sur « Data analysis isn't available ».
  let lastUserMessage = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message && typeof message === "object" && message.role === "user") {
      const content = message.content;
      if (typeof content === "string" && content.trim()) {
        lastUserMessage = content.trim();
        break;
      }
      if (Array.isArray(content)) {
        const parts = content
          .filter((p) => p && typeof p === "object" && p.type === "text")
          .map((p) => String(p.text || ""));
        const joined = parts.filter((p) => p.trim()).join("\n").trim();
        if (joined) {
          lastUserMessage = joined;
          break;
        }
      }
    }
  }

  // Preambule de description des outils.
  if (intercept) {
    const preamble = logic.formatToolsPrompt(tools);
    const separator = "\n\n---\n\n";
    prompt = logic.enforcePromptLimit(
      preamble + separator + prompt,
      logic.MAX_PROMPT_CHARS,
      preamble.length + separator.length
    );
  } else {
    prompt = logic.enforcePromptLimit(prompt);
  }

  log("api", `Requete recue (${prompt.length} caracteres, stream=${stream ? "oui" : "non"}, mode=${intercept ? "tools" : "local"})`);

  // Noms d'outils valides du client.
  const validNames = new Set();
  if (intercept) {
    for (const tool of tools) {
      const fn = tool && typeof tool === "object" ? tool.function : null;
      if (fn && typeof fn === "object" && fn.name) {
        validNames.add(String(fn.name));
      }
    }
  }

  let text = "";
  let toolCall = null;
  let callId = "";

  try {
    let correction = 0;
    while (true) {
      const result = await sendToBridge(
        { prompt, intercept },
        logic.CONVERSATION_TIMEOUT_MS
      );
      if (result.error) {
        throw new Error(String(result.error));
      }
      text = result.text || "";
      toolCall = result.tool_call || null;

      // Correcteur anti-refus.
      if (toolCall === null && validNames.size &&
          logic.looksLikeRefusal(logic.cleanAnswer(text || ""))) {
        correction++;
        if (correction > 2) break;
        log("api", `Refus d'acces detecte : correction stricte (${correction}/2)`);
        prompt =
          "REFUS INTERDIT : ta reponse precedente pretend ne pas pouvoir " +
          "acceder au disque local. C'est FAUX. Tes outils (LS, Read, Glob, " +
          "Bash...) sont REELS et executes sur la machine de l'utilisateur " +
          "par le client ; leur resultat vrai te revient au message suivant. " +
          "Reponds MAINTENANT uniquement par le tool_call approprié pour la " +
          "demande precedente, sans aucune explication.";
        continue;
      }

      // Correcteur data-analysis.
      if (toolCall === null &&
          logic.looksLikeDataAnalysis(logic.cleanAnswer(text || ""))) {
        correction++;
        if (correction > 2) break;
        log("api", `Analyse de donnees refusee : renvoi du message avec interdiction (${correction}/2)`);
        prompt =
          "INSTRUCTION ABSOLUE - N'UTILISE PLUS L'ANALYSE DE DONNEES : ta " +
          "reponse precedente a declenche « Data analysis isn't available " +
          "right now », ce qui bloque toute la conversation. INTERDICTION " +
          "FORMELLE et DEFINITIVE d'utiliser l'analyse de donnees, le " +
          "Python tool interne, les notebooks, les blocs de code executables " +
          "ou tout autre outil d'analyse de ChatGPT : ils ne sont PAS " +
          "disponibles dans cette conversation et ne le seront jamais. Tu " +
          "as des outils EXTERNES REELS executes sur la machine de " +
          "l'utilisateur (Bash, Read, Write, Edit, LS, Glob...) : pour lire " +
          "un fichier, calculer, transformer ou verifier quoi que ce soit, " +
          "utilise EXCLUSIVEMENT ces outils via <tool_call>. Voici le " +
          "message a traiter a nouveau, sans aucune analyse de donnees :\n\n" +
          lastUserMessage;
        continue;
      }

      if (toolCall === null || !validNames.size) break;
      let [name, arguments_] = toolCall;
      if (validNames.has(name)) {
        if (String(name).toLowerCase() === "bash") {
          const adapted = logic.adaptBashArguments(arguments_);
          if (JSON.stringify(adapted) !== JSON.stringify(arguments_)) {
            log("api", "Commande PowerShell deleguee a powershell.exe (Bash est POSIX).");
            toolCall = [name, adapted];
          }
        }
        break;
      }
      const mapped = logic.mapToolCall(name, arguments_, validNames);
      if (mapped) {
        log("api", `Outil local "${name}" traduit en "${mapped[0]}".`);
        toolCall = mapped;
        break;
      }
      correction++;
      if (correction > 2) {
        toolCall = null;
        text = logic.cleanAnswer(text || "") ||
          `Impossible d'appeler un outil valide ("${name}" inconnu du client).`;
        break;
      }
      log("api", `Outil inconnu "${name}" : demande de correction a ChatGPT (${correction}/2)`);
      prompt =
        `ERREUR CLIENT : l'outil "${name}" n'existe pas (reponse : ` +
        `"Tool not found"). Outils reels du client : ` +
        `${[...validNames].sort().join(", ")}. Reemets ton appel d'outil ` +
        "avec un de ces noms EXACTS et ses parametres.";
    }

    if (toolCall !== null) {
      toolCall = logic.cleanClientFileContent(toolCall);
      const [name, arguments_] = toolCall;
      callId = `call_${crypto.randomBytes(12).toString("hex")}`;
      logic.recordToolCallAnswer(text, callId, name, arguments_);
    } else {
      text = logic.cleanAnswer(text || "");
      logic.recordTextAnswer(text);
    }
  } catch (error) {
    log("api", `Erreur : ${error.message}`);
    sendJson(res, { error: { message: String(error.message) } }, 500);
    return;
  }

  // ------------------------------------------------------- Reponse
  if (toolCall !== null) {
    const [name, arguments_] = toolCall;
    const argumentsJson = JSON.stringify(arguments_);
    const usage = logic.usageOf(prompt, argumentsJson);
    log("api", `Tool call servi : ${name}`);
    if (stream) {
      sendStreamToolCalls(res, requestId, created, model, callId, name, argumentsJson, text);
    } else {
      sendJson(res, {
        id: requestId,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: text,
              tool_calls: [
                {
                  id: callId,
                  type: "function",
                  function: { name, arguments: argumentsJson },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage,
      });
    }
    return;
  }

  const usage = logic.usageOf(prompt, text);
  log("api", `Reponse servie (${text.length} caracteres)`);
  if (stream) {
    sendStreamResponse(res, requestId, created, model, text);
  } else {
    sendJson(res, {
      id: requestId,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage,
    });
  }
}

// ------------------------------------------------------------- SSE utils
function startSse(res) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Access-Control-Allow-Origin": "*",
    Connection: "close",
  });
}

function writeStreamChunk(res, requestId, created, model, delta, finishReason) {
  const payload = {
    id: requestId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
  };
  safeWrite(res, `data: ${JSON.stringify(payload)}\n\n`);
}

function sendStreamResponse(res, requestId, created, model, answer) {
  startSse(res);
  writeStreamChunk(res, requestId, created, model, { role: "assistant" });
  for (const chunk of logic.splitStreamChunks(answer)) {
    writeStreamChunk(res, requestId, created, model, { content: chunk });
  }
  writeStreamChunk(res, requestId, created, model, {}, "stop");
  safeWrite(res, "data: [DONE]\n\n");
  safeEnd(res);
}

function sendStreamToolCalls(res, requestId, created, model, callId, name, argumentsJson, content) {
  startSse(res);
  const firstDelta = {
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id: callId,
        type: "function",
        function: { name, arguments: "" },
      },
    ],
  };
  if (content) firstDelta.content = content;
  writeStreamChunk(res, requestId, created, model, firstDelta);
  for (const chunk of logic.splitStreamChunks(argumentsJson, 60)) {
    writeStreamChunk(res, requestId, created, model, {
      tool_calls: [{ index: 0, function: { arguments: chunk } }],
    });
  }
  writeStreamChunk(res, requestId, created, model, {}, "tool_calls");
  safeWrite(res, "data: [DONE]\n\n");
  safeEnd(res);
}

// ------------------------------------------- Securite anti-crash (Railway)
// Filet de securite final : une erreur isolee ne doit jamais tuer le
// serveur heberge (Railway le redemarrerait avec un cycle de downtime).
process.on("uncaughtException", (error) => {
  log("server", `Exception non interceptee (ignoree) : ${error.message}`);
});
process.on("unhandledRejection", (reason) => {
  log("server", `Promesse rejetee non geree (ignoree) : ${String(reason)}`);
});

// ------------------------------------------------------------- Demarrage
server.listen(PORT, () => {
  log("server", `SuperCode Railway demarre sur le port ${PORT}`);
  log("server", `Page du pont : http://localhost:${PORT}/bridge`);
  if (!BRIDGE_TOKEN) {
    log("server", "ATTENTION : BRIDGE_TOKEN non defini - pont ouvert a tous.");
  }
  // Navigateur heberge : lance le Chromium du conteneur et ouvre ChatGPT.
  // HOSTED_BROWSER=auto (defaut) : ignore silencieusement si aucun binaire
  // Chromium (dev locale) ; =1 : obligatoire (Dockerfile) ; =0 : desactive.
  browser
    .start({
      port: PORT,
      token: BRIDGE_TOKEN,
      takePrompt: takePromptNative,
      submitAnswer: submitAnswerNative,
    })
    .then((running) => {
      if (running) {
        log("server", "Pont heberge actif : Chromium + ChatGPT dans le conteneur.");
      }
    })
    .catch((error) => {
      log("server", "Navigateur heberge : " + (error.message || error));
    });
});

process.on("SIGTERM", () => {
  browser.stop().finally(() => {
    server.close(() => process.exit(0));
  });
});
