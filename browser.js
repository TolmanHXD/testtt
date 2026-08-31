"use strict";
// ---------------------------------------------------------------------------
// SuperCode Railway - navigateur heberge (browser.js)
//
// Lance le Chromium du conteneur (paquet apt "chromium", voir Dockerfile)
// via puppeteer-core, ouvre chatgpt.com et y injecte client.js : le pont
// devient 100% heberge, plus besoin d'un onglet ouvert sur la machine de
// l'utilisateur.
//
// Communication : fonctions natives exposees dans la page (exposeFunction),
// insensibles a la CSP de chatgpt.com et sans aller-retour HTTP. client.js
// utilise ce canal quand il est present, sinon le fetch HTTP classique
// (pont console manuel).
//
// Session ChatGPT : definir CHATGPT_SESSION_TOKEN (cookie
// __Secure-next-auth.session-token recupere depuis un navigateur connecte)
// et/ou monter un volume sur /data pour garder le profil Chromium entre
// les redemarrages du conteneur.
// ---------------------------------------------------------------------------

const fs = require("fs");
const path = require("path");

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
].filter(Boolean);

const CHATGPT_URL = process.env.CHATGPT_URL || "https://chatgpt.com";

// Etat expose au serveur (affiche par /bridge/status et /health).
const state = {
  enabled: false,    // navigateur heberge demande (HOSTED_BROWSER != 0)
  running: false,    // Chromium lance et page ChatGPT ouverte
  chromium: null,    // chemin du binaire utilise
  pageUrl: "",
  needsLogin: false, // page de login ChatGPT detectee
  injections: 0,     // injections de client.js effectuees
  lastError: "",
  startedAt: 0,
};

let puppeteer = null;
let browser = null;
let page = null;
let options = null; // { port, token, takePrompt, submitAnswer }
let surveillanceTimer = null;
let ticking = false;
let relaunchCount = 0; // echecs consecutifs (anti crash-loop)
let lastFailAt = 0;

function log(message) {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}] [browser] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Timeout des operations CDP : un renderer gele (RAM, Cloudflare, OOM) ne
// doit JAMAIS bloquer la surveillance ni /bridge/screen pendant des
// minutes (protocolTimeout puppeteer par defaut : 180s).
const PAGE_OP_TIMEOUT_MS = 20000;
const PROTOCOL_TIMEOUT_MS = 30000;
const RELAUNCH_MAX = 5;
const RELAUNCH_BACKOFF_MS = 60000;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timeout ${label} (${ms}ms)`)), ms)
    ),
  ]);
}

function findChromium() {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
      /* binaire absent : candidat suivant */
    }
  }
  return null;
}

// Profil Chromium : volume persistant si dispo, sinon /tmp (session perdue
// a chaque redemarrage de conteneur).
function profileDir() {
  const preferred = process.env.BROWSER_PROFILE_DIR || "/data/supercode-profile";
  try {
    fs.mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch (error) {
    return "/tmp/supercode-profile";
  }
}

function clientSource() {
  return fs.readFileSync(path.join(__dirname, "client.js"), "utf-8");
}

// Configure la page avant l'injection de client.js : URL du serveur et
// token (le client detecte lui-meme les fonctions natives puppeteer
// __supercodePoll/__supercodeAnswer, re-exposees a chaque navigation).
function bootstrapSource() {
  const serverUrl = `http://localhost:${options.port}`;
  return (
    "window.SUPERCODE_SERVER = " + JSON.stringify(serverUrl) + ";\n" +
    "window.SUPERCODE_TOKEN = " + JSON.stringify(options.token || "") + ";"
  );
}

async function injectClient() {
  if (!page || page.isClosed()) return;
  await withTimeout(
    page.evaluate(bootstrapSource() + "\n" + clientSource()),
    PAGE_OP_TIMEOUT_MS,
    "injection client"
  );
  state.injections++;
}

// Cookie de session ChatGPT (NextAuth) : permet de demarrer connecte sans
// interaction humaine dans le Chromium headless.
async function setSessionCookie(token) {
  const cookie = {
    name: "__Secure-next-auth.session-token",
    value: token,
    domain: "chatgpt.com",
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
  const context = browser.defaultBrowserContext();
  if (context && typeof context.setCookie === "function") {
    await context.setCookie(cookie);
  } else if (page && typeof page.setCookie === "function") {
    await page.setCookie(cookie); // puppeteer < 20.2
  } else {
    throw new Error("API cookies indisponible dans cette version de puppeteer-core.");
  }
}

async function openChatGpt() {
  page = (await browser.pages())[0] || (await browser.newPage());
  await page.setViewport({ width: 1280, height: 900 });
  // UA realiste : le UA headless par defaut ("HeadlessChrome") est un
  // signal de detection evident pour Cloudflare / ChatGPT.
  await page.setUserAgent(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/131.0.0.0 Safari/537.36"
  );
  // Crash du renderer (OOM...) : on marque la page morte, la surveillance
  // la rouvrira au prochain tick.
  page.on("error", (error) => {
    log("Renderer crash : " + (error.message || error));
    page = null;
    state.running = false;
  });

  const sessionToken = process.env.CHATGPT_SESSION_TOKEN || "";
  if (sessionToken) {
    try {
      await setSessionCookie(sessionToken);
      log("Cookie de session ChatGPT injecte.");
    } catch (error) {
      log("Injection du cookie echouee : " + (error.message || error));
    }
  }

  // Canal natif : le client poll et poste ses reponses via ces fonctions.
  // (Re-exposition sur une page deja configuree : on ignore l'erreur.)
  try {
    await page.exposeFunction("__supercodePoll", async () => {
      const prompt = await options.takePrompt(20000);
      return { prompt: prompt || null };
    });
    await page.exposeFunction("__supercodeAnswer", async (payload) => {
      options.submitAnswer(payload || {});
      return { ok: true };
    });
  } catch (error) {
    log("Fonctions natives deja exposes sur cette page : " + (error.message || error));
  }

  // Reinjecte la config a chaque navigation (le script client, lui, est
  // re-injecte par la boucle de surveillance).
  await page.evaluateOnNewDocument(bootstrapSource());

  log("Ouverture de " + CHATGPT_URL + " ...");
  await withTimeout(
    page.goto(CHATGPT_URL, { waitUntil: "domcontentloaded", timeout: 60000 }),
    PAGE_OP_TIMEOUT_MS + 10000,
    "goto chatgpt"
  );
  await sleep(3000); // laisse l'application SPA s'initialiser
  await injectClient();
  if (!page) throw new Error("Renderer mort pendant l'ouverture de ChatGPT.");
  state.pageUrl = page.url();
  log("Page ChatGPT ouverte : " + state.pageUrl);
}

async function launchAndOpen() {
  // Verrous residuels d'un arret brutal du conteneur : Chromium refuserait
  // de demarrer sur un profil "deja en cours d'utilisation".
  const profile = profileDir();
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.unlinkSync(path.join(profile, lock)); } catch (error) { /* absent */ }
  }
  browser = await puppeteer.launch({
    executablePath: state.chromium,
    headless: true,
    // protocolTimeout court : un renderer gele est detecte en 30s au lieu
    // de 180s (defaut), puis le navigateur est tue et relance proprement.
    protocolTimeout: PROTOCOL_TIMEOUT_MS,
    // Flags conteneur : pas de sandbox (on tourne en root), /dev/shm limite
    // par Docker, RAM reduite, et discretie face aux detections.
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-blink-features=AutomationControlled",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-notifications",
      "--disable-translate",
      "--mute-audio",
      "--renderer-process-limit=2",
      "--window-size=1280,900",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
    userDataDir: profileDir(),
  });
  browser.on("disconnected", () => {
    log("Chromium s'est deconnecte.");
    browser = null;
    page = null;
    state.running = false;
  });
  await openChatGpt();
  state.running = true;
  state.startedAt = Date.now();
  state.lastError = "";
  log("Pont heberge actif (Chromium : " + state.chromium + ").");
}

// Tue le navigateur courant (renderer gele, OOM, zombie) pour forcer un
// relancement propre au prochain tick de surveillance.
async function killBrowser(reason) {
  log("Arret de Chromium : " + reason);
  state.running = false;
  state.lastError = reason;
  const dying = browser;
  browser = null;
  page = null;
  if (dying) {
    try {
      await withTimeout(dying.close(), 5000, "close");
    } catch (error) {
      try { dying.process().kill("SIGKILL"); } catch (killError) { /* deja mort */ }
    }
  }
}

// Surveillance continue : relance Chromium s'il meurt, rouvre l'onglet s'il
// est ferme, re-injecte le client apres un rechargement de page, detecte la
// page de login ChatGPT, et TUE le navigateur si le renderer est gele.
async function surveillanceTick() {
  if (!state.enabled || ticking) return;
  ticking = true;
  try {
    // Backoff anti crash-loop : apres RELAUNCH_MAX echecs consecutifs, on
    // attend RELAUNCH_BACKOFF_MS avant de retenter.
    if (
      relaunchCount >= RELAUNCH_MAX &&
      Date.now() - lastFailAt < RELAUNCH_BACKOFF_MS
    ) {
      return;
    }
    if (!browser || !browser.connected) {
      log("Chromium inactif : lancement...");
      await launchAndOpen();
    } else if (!page || page.isClosed()) {
      log("Onglet ferme : reouverture de ChatGPT.");
      await openChatGpt();
    } else {
      state.pageUrl = page.url();
      state.needsLogin = /auth0?\.openai\.com|\/auth\/|\/login/i.test(state.pageUrl);
      if (state.needsLogin) {
        log("Page de login ChatGPT detectee : session absente/expiree " +
            "(definir CHATGPT_SESSION_TOKEN ou monter un volume /data).");
      }
      const active = await withTimeout(
        page.evaluate(() => Boolean(window.__SUPERCODE_BRIDGE_ACTIVE__)),
        15000,
        "ping pont"
      );
      if (!active) {
        log("Pont absent de la page (navigation ?) : re-injection du client.");
        await injectClient();
      }
    }
    relaunchCount = 0; // cycle complet sans erreur
  } catch (error) {
    state.running = false;
    state.lastError = String(error.message || error);
    log("Surveillance : " + state.lastError);
    // Renderer gele ou protocolTimeout : le navigateur est un zombie, on
    // le tue pour le relancer proprement au prochain tick.
    if (/timeout|protocol|Target closed|Session closed/i.test(state.lastError)) {
      relaunchCount++;
      lastFailAt = Date.now();
      await killBrowser("renderer gele (" + state.lastError + ")");
    }
  } finally {
    ticking = false;
  }
}

// Point d'entree appele par server.js apres listen(). Options :
//   port         : port du serveur (pour l'URL de secours en fetch HTTP)
//   token        : BRIDGE_TOKEN (transmis au client)
//   takePrompt   : (timeoutMs) => Promise<prompt|null>  - long-poll canal
//   submitAnswer : (payload) => boolean                 - reponse du client
//
// HOSTED_BROWSER : "auto" (defaut, lance si un binaire Chromium existe -
// desactive en dev local), "1" (force, logue une erreur sinon), "0" (off).
async function start(startOptions) {
  options = startOptions || {};
  const mode = String(process.env.HOSTED_BROWSER || "auto").toLowerCase();
  if (mode === "0" || mode === "false" || mode === "off" || mode === "no") {
    return false;
  }

  const chromium = findChromium();
  if (!chromium) {
    if (mode === "auto") return false; // dev local : pont console manuel
    state.enabled = true;
    state.lastError = "Aucun binaire Chromium trouve (verifier CHROMIUM_PATH).";
    log(state.lastError);
    return false;
  }
  state.chromium = chromium;

  try {
    puppeteer = require("puppeteer-core");
  } catch (error) {
    state.lastError = "puppeteer-core non installe (npm install).";
    log(state.lastError);
    return false;
  }

  state.enabled = true;
  await surveillanceTick(); // premiere tentative immediate
  if (!surveillanceTimer) {
    surveillanceTimer = setInterval(() => {
      surveillanceTick().catch(() => {});
    }, 15000);
  }
  return state.running;
}

async function stop() {
  state.enabled = false;
  state.running = false;
  if (surveillanceTimer) {
    clearInterval(surveillanceTimer);
    surveillanceTimer = null;
  }
  if (browser) {
    try {
      await browser.close();
    } catch (error) {
      /* processus deja mort */
    }
    browser = null;
    page = null;
  }
}

// Capture d'ecran du navigateur heberge (diagnostic a distance : login,
// Cloudflare, captcha...). Servie par /bridge/screen.
async function screenshot() {
  if (!page || page.isClosed()) return null;
  try {
    return await withTimeout(page.screenshot({ type: "png" }), 15000, "screenshot");
  } catch (error) {
    log("Capture echouee : " + (error.message || error));
    return null;
  }
}

module.exports = { state, start, stop, screenshot };
