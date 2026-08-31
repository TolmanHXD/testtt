// ===========================================================================
// SuperCode Bridge - script client
// ===========================================================================
// Deux modes d'utilisation :
//
// 1. NAVIGATEUR HEBERGE (Railway, automatique) : le serveur lance le
//    Chromium du conteneur (browser.js), ouvre chatgpt.com et injecte ce
//    script via puppeteer. Rien a faire, le pont demarre tout seul.
//
// 2. PONT CONSOLE (manuel) :
//    1. Ouvre https://chatgpt.com dans un onglet Chromium et connecte-toi.
//    2. F12 -> onglet Console -> colle TOUT ce script -> Entree.
//
// Le script boucle : il recupere les prompts du serveur, les tape dans la
// zone de saisie de ChatGPT, attend la reponse stable, extrait les
// <tool_call> et renvoie tout au serveur.
// ===========================================================================
(function () {
  "use strict";

  // Garde anti double-injection : le navigateur heberge re-injecte ce
  // script apres chaque navigation ; une seule boucle doit tourner.
  if (window.__SUPERCODE_BRIDGE_ACTIVE__) return;
  window.__SUPERCODE_BRIDGE_ACTIVE__ = true;

  // ------------------------------ Configuration ---------------------------
  // ADAPTE cette URL : celle de ton app Railway (https://xxx.up.railway.app)
  var SERVER = window.SUPERCODE_SERVER || "http://localhost:3000";
  var TOKEN = window.SUPERCODE_TOKEN || "";
  var POLL_TIMEOUT_MS = 25000;
  var ANSWER_STABILITY_MS = 1500;
  var ANSWER_TIMEOUT_MS = 180000;
  var TYPING_CHUNK_SIZE = 8000;

  // ------------------------------ Utilitaires -----------------------------
  function log(message) {
    try {
      console.log("%c[SuperCode]%c " + message, "color:#89b4fa;font-weight:bold", "");
    } catch (error) { /* noop */ }
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // ------------------------------ Extraction tool_call --------------------
  // Portage JS de extract_tool_call() de chatgpt_cmd.py (chemins Windows,
  // blocs de code, en-tete JSON + contenu brut).
  function decodeToolText(value) {
    return String(value)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }

  function rawDecodeJson(text) {
    if (text.charAt(0) !== "{" && text.charAt(0) !== "[") return null;
    var depth = 0, inString = false, escape = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) {
          try { return { value: JSON.parse(text.slice(0, i + 1)), end: i + 1 }; }
          catch (error) { return null; }
        }
      }
    }
    return null;
  }

  function extractToolCall(answer) {
    var start = answer.indexOf("<tool_call>");
    if (start < 0) return null;
    var end = answer.indexOf("</tool_call>", start + 11);
    if (end < 0) throw new Error("Balise de fermeture tool_call absente.");

    var rawPayload = answer.slice(start + 11, end).trim();

    // Format code : metadonnees JSON + bloc Markdown Python.
    var codeBlock = rawPayload.match(/```(?:[\w+-]+)?[ \t]*\r?\n([\s\S]*?)```/i);
    if (codeBlock) {
      var nameMatch = rawPayload.match(/"name"\s*:\s*"([^"}]+)"/);
      var pathMatch = rawPayload.match(/"path"\s*:\s*"([^"\n]+)"/);
      if (!nameMatch || !pathMatch) {
        throw new Error("Nom ou chemin absent du tool_call code.");
      }
      return [
        nameMatch[1],
        { path: pathMatch[1].replace(/\\/g, "/"), content: codeBlock[1] }
      ];
    }

    // En-tete JSON valide suivi du contenu brut.
    var decoded = rawDecodeJson(rawPayload);
    if (decoded && decoded.value && typeof decoded.value === "object") {
      var header = decoded.value;
      var trailing = rawPayload.slice(decoded.end).replace(/^[\r\n]+/, "");
      if (
        (header.name === "create_file" || header.name === "modify_file") &&
        header.arguments && typeof header.arguments === "object" &&
        !("content" in header.arguments) && trailing.trim()
      ) {
        header.arguments.content = trailing.replace(/[\r\n]+$/, "");
        return [header.name, header.arguments];
      }
    }

    // Normalise le path AVANT JSON.parse.
    rawPayload = rawPayload.replace(
      /("path"\s*:\s*")([^"]*)(")/g,
      function (_m, before, value, after) {
        return before + value.replace(/\\/g, "/") + after;
      }
    );
    var payload;
    try {
      payload = JSON.parse(rawPayload);
    } catch (firstError) {
      var repaired = rawPayload.replace(/\\(?!["\\\/bfnrtu])/g, "\\\\");
      try {
        payload = JSON.parse(repaired);
      } catch (error) {
        var nameMatch2 = rawPayload.match(/"name"\s*:\s*"([^"]+)"/);
        var pathMatch2 = rawPayload.match(/"path"\s*:\s*"(.+?)"\s*,\s*"content"/s);
        var contentMatch = rawPayload.match(/"content"\s*:\s*"(.*)"\s*}\s*}/s);
        if (!nameMatch2 || !pathMatch2) throw firstError;
        payload = {
          name: nameMatch2[1],
          arguments: { path: decodeToolText(pathMatch2[1]).replace(/\\/g, "/") }
        };
        if (contentMatch) {
          payload.arguments.content = decodeToolText(contentMatch[1]);
        }
      }
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("L'appel d'outil doit etre un objet JSON.");
    }
    if (typeof payload.name !== "string" || !payload.name) {
      throw new Error("Le nom de l'outil est absent.");
    }
    var args = payload.arguments || {};
    if (typeof args !== "object" || Array.isArray(args)) {
      throw new Error("Les arguments de l'outil doivent etre un objet JSON.");
    }
    return [payload.name, args];
  }

  // ------------------------------ DOM ChatGPT -----------------------------
  var COMPOSER_SELECTORS = [
    "[contenteditable='true'][role='textbox']",
    "[contenteditable='true']",
    "[role='textbox'][aria-label='Discuter avec ChatGPT']",
    "[role='textbox'][aria-label='Chat with ChatGPT']",
    "textarea[placeholder='Poser une question']:not(.wcDTda_fallbackTextarea)",
    "textarea[placeholder='Ask anything']:not(.wcDTda_fallbackTextarea)",
    "textarea:not(.wcDTda_fallbackTextarea)",
    "[role='textbox']:not(.wcDTda_fallbackTextarea)"
  ];

  function findComposer() {
    for (var s = 0; s < COMPOSER_SELECTORS.length; s++) {
      var nodes = document.querySelectorAll(COMPOSER_SELECTORS[s]);
      for (var i = nodes.length - 1; i >= 0; i--) {
        var node = nodes[i];
        if (isVisible(node) && node.getAttribute("contenteditable") === "true") {
          return node;
        }
      }
    }
    return null;
  }

  function isVisible(node) {
    var rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    var style = window.getComputedStyle(node);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  async function getMessageBox(timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 30000);
    while (Date.now() < deadline) {
      var box = findComposer();
      if (box) return box;
      await sleep(100);
    }
    throw new Error(
      "Zone de saisie editable introuvable. URL : " + location.href
    );
  }

  // Saisie ProseMirror : insertion par morceaux via execCommand pour
  // declencher les evenements d'input que React ecoute.
  async function fillMessageBox(box, message) {
    box.focus();
    var total = message.length;
    if (total > TYPING_CHUNK_SIZE) {
      log("Saisie de " + total + " caracteres en " +
          Math.ceil(total / TYPING_CHUNK_SIZE) + " morceaux (anti-crash).");
    }
    for (var start = 0; start < total; start += TYPING_CHUNK_SIZE) {
      var chunk = message.slice(start, start + TYPING_CHUNK_SIZE);
      if (start === 0) {
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, chunk);
      } else {
        document.execCommand("insertText", false, chunk);
      }
      await sleep(30);
    }
  }

  function composerIsEmpty(box) {
    return box.textContent.trim() === "" && !box.querySelector("img");
  }

  async function submitMessageBox(box, message, attempts) {
    attempts = attempts || 3;
    for (var attempt = 1; attempt <= attempts; attempt++) {
      var sendButton = findSendButton();
      if (sendButton) {
        sendButton.click();
      } else {
        // Fallback : Enter dans la zone de saisie.
        box.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", keyCode: 13, which: 13,
            bubbles: true, cancelable: true
          })
        );
      }
      await sleep(400);
      if (composerIsEmpty(box)) return true;
      // Le message n'est pas parti : re-saisir et re-essayer.
      await fillMessageBox(box, message);
    }
    throw new Error("Le message n'a pas pu etre envoye (composer non vide).");
  }

  function findSendButton() {
    var buttons = document.querySelectorAll("button[type='submit'], button");
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      var label = (button.getAttribute("aria-label") || "").toLowerCase();
      if (label.includes("envoyer") || label.includes("send") ||
          label.includes("soumettre")) {
        if (isVisible(button) && !button.disabled) return button;
      }
    }
    return null;
  }

  // ------------------------------ Lecture reponse -------------------------
  function assistantMessages() {
    // Bulles de reponse : articles du fil de discussion.
    return Array.from(document.querySelectorAll("article[data-testid^='conversation-turn'], article"));
  }

  function latestAssistantText() {
    var nodes = document.querySelectorAll(
      "[data-message-author-role='assistant']"
    );
    if (!nodes.length) return "";
    var last = nodes[nodes.length - 1];
    return (last.innerText || "").trim();
  }

  function assistantCount() {
    return document.querySelectorAll("[data-message-author-role='assistant']").length;
  }

  async function waitForAnswer(previousCount, previousText, timeoutMs, stabilityMs) {
    var deadline = Date.now() + (timeoutMs || ANSWER_TIMEOUT_MS);
    var latest = "";
    var lastChange = 0;
    while (Date.now() < deadline) {
      var current = latestAssistantText();
      if (current && current !== previousText) {
        if (current !== latest) {
          latest = current;
          lastChange = Date.now();
        }
        if (lastChange && Date.now() - lastChange >= (stabilityMs || ANSWER_STABILITY_MS)) {
          return latest;
        }
      }
      await sleep(50);
    }
    return latest || "[Reponse vide]";
  }

  // ------------------------------ Envoi + interception --------------------
  async function sendAndIntercept(prompt) {
    var previousCount = assistantCount();
    var previousText = latestAssistantText();
    var box = await getMessageBox(15000);
    await fillMessageBox(box, prompt);
    await submitMessageBox(box, prompt);
    var answer = await waitForAnswer(previousCount, previousText);
    var toolCall = null;
    try {
      toolCall = extractToolCall(answer);
    } catch (error) {
      log("Extraction tool_call echouee : " + error.message);
    }
    return { text: answer, tool_call: toolCall };
  }

  // ------------------------------ Boucle principale -----------------------
  // Canal natif (navigateur heberge) : fonctions exposees par puppeteer,
  // insensibles a la CSP de chatgpt.com. Sinon fetch HTTP (pont console).
  async function pollOnce() {
    if (window.__supercodePoll) return window.__supercodePoll();
    var url = SERVER + "/bridge/poll" + (TOKEN ? "?token=" + encodeURIComponent(TOKEN) : "");
    var response = await fetch(url, { method: "GET" });
    if (!response.ok) throw new Error("poll HTTP " + response.status);
    return response.json();
  }

  async function postAnswer(payload) {
    if (window.__supercodeAnswer) return window.__supercodeAnswer(payload);
    var url = SERVER + "/bridge/answer" + (TOKEN ? "?token=" + encodeURIComponent(TOKEN) : "");
    var response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error("answer HTTP " + response.status);
    return response.json();
  }

  async function mainLoop() {
    log("Pont demarre vers " + SERVER);
    while (true) {
      var data;
      try {
        data = await pollOnce();
      } catch (error) {
        log("Poll echoue (" + error.message + ") : nouvelle tentative dans 3s.");
        await sleep(3000);
        continue;
      }
      if (!data || !data.prompt) continue; // long-poll expire
      var prompt = data.prompt.prompt;
      var intercept = data.prompt.intercept;
      log("Prompt recu (" + prompt.length + " caracteres, intercept=" + intercept + ")");
      var result;
      try {
        result = await sendAndIntercept(prompt);
        log("Reponse recuperee (" + result.text.length + " caracteres" +
            (result.tool_call ? ", tool_call=" + result.tool_call[0] : "") + ")");
      } catch (error) {
        result = { text: "", tool_call: null, error: String(error.message) };
        log("Erreur pendant l'envoi : " + error.message);
      }
      try {
        await postAnswer(result);
      } catch (error) {
        log("Envoi de la reponse echoue : " + error.message);
      }
    }
  }

  // Redemarrage automatique si la boucle meurt (onglet SPA, veille...).
  mainLoop().catch(function (error) {
    log("Boucle principale interrompue : " + error.message + " - redemarrage dans 5s.");
    setTimeout(mainLoop, 5000);
  });

  log("Script SuperCode Bridge charge. Boucle de polling active.");
})();
