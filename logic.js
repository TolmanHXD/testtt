"use strict";
// ---------------------------------------------------------------------------
// SuperCode Railway - logique pure (portage JS de chatgpt_cmd_api.py)
// Aucune dependance : utilisable par server.js et par les tests.
// ---------------------------------------------------------------------------

// ------------------------------------------------------------- Constantes
const MAX_PROMPT_CHARS = 26000;
const SYSTEM_BUDGET = 6000;
const TOOL_RESULT_BUDGET = 1500;
const OLD_MESSAGE_BUDGET = 2500;
const FRESH_TOOL_RESULT_BUDGET = 10000;
const CONVERSATION_TIMEOUT_MS = 900000;

const ROLE_LABELS = {
  system: "systeme",
  user: "utilisateur",
  assistant: "assistant",
  tool: "resultat d'outil",
  function: "resultat de fonction",
};

// Empreinte de la derniere conversation servie : liste de signatures
// (role, contenu, tool_calls, tool_call_id, name). Permet de detecter une
// continuation et de n'envoyer a ChatGPT que le message nouveau.
const LAST_SERVED = { messages: [] };

// ------------------------------------------------- Normalisation OpenAI
function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (part && typeof part === "object" && part.type === "text") {
        parts.push(String(part.text ?? ""));
      } else if (typeof part === "string") {
        parts.push(part);
      }
    }
    return parts.filter(Boolean).join("\n");
  }
  if (content === null || content === undefined) return "";
  return String(content);
}

function normalizeToolCalls(toolCalls) {
  const normalized = [];
  for (const call of toolCalls || []) {
    if (!call || typeof call !== "object") continue;
    const fn = call.function || {};
    let args = fn.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch (error) {
        args = { _raw: args };
      }
    }
    normalized.push([
      String(call.id || ""),
      String(fn.name || ""),
      args && typeof args === "object" && !Array.isArray(args) ? args : {},
    ]);
  }
  return normalized;
}

function messageSignature(message) {
  return [
    String(message.role || "user"),
    extractText(message.content ?? ""),
    normalizeToolCalls(message.tool_calls),
    String(message.tool_call_id || ""),
    String(message.name || ""),
  ];
}

function signaturesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function findToolName(messages, toolCallId) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    for (const [callId, name] of normalizeToolCalls(message.tool_calls)) {
      if (callId === toolCallId) return name;
    }
  }
  return "outil";
}

// ------------------------------------------------------- Troncature prompt
function truncateText(text, maxChars, label = "contenu") {
  text = String(text ?? "");
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - 60);
  const head = Math.floor((keep * 2) / 3);
  const tail = keep - head;
  const omitted = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n[... ${omitted} caracteres de ${label} omis ...]\n` +
    text.slice(text.length - tail)
  );
}

function enforcePromptLimit(prompt, maxChars = MAX_PROMPT_CHARS, protectedHead = 0) {
  if (prompt.length <= maxChars) return prompt;
  if (maxChars - protectedHead < 1000) protectedHead = 0;
  const keep = maxChars - protectedHead - 80;
  const omitted = prompt.length - protectedHead - keep;
  const head = prompt.slice(0, protectedHead);
  const tail = keep > 0 ? prompt.slice(prompt.length - keep) : "";
  return head + `\n[... ${omitted} caracteres omis ...]\n` + tail;
}

// ------------------------------------------------- Construction du prompt
function formatHistory(signatures) {
  const lines = [
    "NOUVELLE TACHE - L'historique ci-dessous remplace la conversation " +
      "precedente. Ignore tout ce qui a ete dit avant cette instruction et " +
      "reponds uniquement au dernier message de l'historique.",
    "",
  ];
  const total = signatures.length;
  signatures.forEach((signature, index) => {
    const [role, content, toolCalls, _toolCallId, name] = signature;
    const isLast = index === total - 1;
    if (toolCalls && toolCalls.length) {
      const calls = toolCalls
        .map(([_id, callName, args]) => `${callName}(${JSON.stringify(args)})`)
        .join(", ");
      lines.push(`[assistant]\nAppel d'outils : ${calls}\n`);
    } else if (role === "tool") {
      const budget = isLast ? MAX_PROMPT_CHARS : TOOL_RESULT_BUDGET;
      const body = truncateText(content, budget, "resultat");
      lines.push(`[resultat de ${name || "outil"}]\n${body}\n`);
    } else if (role === "system") {
      const budget = isLast ? MAX_PROMPT_CHARS : SYSTEM_BUDGET;
      lines.push(`[systeme]\n${truncateText(content, budget, "systeme")}\n`);
    } else {
      const budget = isLast ? MAX_PROMPT_CHARS : OLD_MESSAGE_BUDGET;
      const label = ROLE_LABELS[role] || role;
      lines.push(`[${label}]\n${truncateText(content, budget)}\n`);
    }
  });
  return enforcePromptLimit(lines.join("\n").trim());
}

function formatToolResult(toolName, content) {
  return (
    `Resultat local de ${toolName} :\n${content}\n\n` +
    "Réponds maintenant à l'utilisateur avec une confirmation courte et naturelle. " +
    "Si une autre opération est nécessaire, émets plutôt un nouvel appel d'outil."
  );
}

function buildPrompt(messages) {
  const signatures = messages
    .filter((message) => message && typeof message === "object")
    .map(messageSignature);
  if (!signatures.length) {
    throw new Error("La requete ne contient aucun message.");
  }

  const previous = LAST_SERVED.messages;
  if (
    signatures.length === previous.length + 1 &&
    signatures.slice(0, -1).every((sig, i) => signaturesEqual(sig, previous[i])) &&
    signatures[signatures.length - 1][0] !== "assistant"
  ) {
    const [role, content, _calls, toolCallId, _name] =
      signatures[signatures.length - 1];
    LAST_SERVED.messages = signatures;
    if (role === "tool") {
      const toolName = findToolName(messages, toolCallId);
      const formatted = formatToolResult(toolName, content);
      const budget = FRESH_TOOL_RESULT_BUDGET + 500;
      return [truncateText(formatted, budget, "resultat"), false];
    }
    if (role === "user") {
      return [truncateText(content, MAX_PROMPT_CHARS), false];
    }
    const label = ROLE_LABELS[role] || role;
    return [truncateText(`[${label}]\n${content}`, OLD_MESSAGE_BUDGET), false];
  }

  LAST_SERVED.messages = signatures;
  return [formatHistory(signatures), true];
}

function recordTextAnswer(answer) {
  LAST_SERVED.messages.push(["assistant", answer, [], "", ""]);
}

function recordToolCallAnswer(content, callId, name, arguments_) {
  LAST_SERVED.messages.push([
    "assistant",
    content || "",
    [[callId, name, arguments_]],
    "",
    "",
  ]);
}

// ------------------------------------------- Mapping outils local -> client
// REGLE ABSOLUE : correspondance EXACTE (insensible a la casse) uniquement.
const LOCAL_TOOL_TARGETS = {
  create_file: ["Write", "write_to_file", "apply_diff", "insert_content"],
  modify_file: ["Write", "Edit", "replace_in_file", "apply_diff"],
  write_file: ["Write", "write_to_file"],
  read_file: ["Read"],
  read_directory: ["LS", "Glob", "list_files"],
  create_directory: ["Bash", "execute_command"],
  delete_file: ["Bash", "execute_command"],
  powershell: ["Bash", "execute_command"],
  search: ["Grep", "search_files"],
  workspace_info: ["LS", "Glob", "list_files"],
  list_mcp: ["list_mcp"],
};

const ARGUMENT_RENAMES = {
  write: { path: "file_path" },
  edit: {
    path: "file_path",
    old_text: "old_string",
    new_text: "new_string",
    content: "new_string",
  },
  read: { path: "file_path" },
  grep: { keyword: "pattern" },
  search_files: { keyword: "regex" },
};

function bashQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function adaptArguments(localName, target, arguments_) {
  const args = { ...(arguments_ || {}) };
  const renames = ARGUMENT_RENAMES[String(target).toLowerCase()] || {};
  for (const [source, destination] of Object.entries(renames)) {
    if (source in args && !(destination in args)) {
      args[destination] = args[source];
      delete args[source];
    }
  }
  if (
    String(target).toLowerCase() === "bash" &&
    !String(args.command || "").trim()
  ) {
    const path = args.path ?? args.file_path;
    if (path) {
      delete args.path;
      delete args.file_path;
      if (localName === "create_directory") {
        args.command = `mkdir -p ${bashQuote(path)}`;
      } else if (localName === "delete_file") {
        args.command = `rm -rf ${bashQuote(path)}`;
      }
    }
  }
  if (String(target).toLowerCase() === "bash" && localName === "powershell") {
    const command = String(args.command || "").trim();
    if (command) {
      args.command = "powershell.exe -NoProfile -Command " + bashQuote(command);
    }
  }
  return args;
}

const POWERSHELL_PATTERNS = [
  /\b(Get|Set|New|Remove|Copy|Move|Test|Write|Read|Start|Stop)-(ChildItem|Item|Content|Process|Path|Location|Command|Date|Service|Member|Variable|Help)\b/,
  /\b(Select|Where|ForEach|Measure|Sort|Format|Convert)-(Object|Json|Xml|Csv|Table|List|String|Html)\b/,
  /\bOut-(Null|File|String|Host)\b/,
  /\bInvoke-(WebRequest|Expression|Command|Item|RestMethod)\b/,
  /\bWrite-(Host|Output|Error|Warning)\b/,
  /\$env:/,
  /\$PSVersionTable/,
  /\[System\.|\[Console\.|\[IO\./,
  /-(ItemType|LiteralPath|NoTypeInformation|ExecutionPolicy)\b/,
];

function looksLikePowershell(command) {
  const text = String(command || "").trim();
  if (!text || /^powershell|^pwsh/i.test(text)) return false;
  return POWERSHELL_PATTERNS.some((pattern) => pattern.test(text));
}

function adaptBashArguments(arguments_) {
  const args = { ...(arguments_ || {}) };
  const command = String(args.command || "");
  if (command && looksLikePowershell(command)) {
    args.command = "powershell.exe -NoProfile -Command " + bashQuote(command);
  }
  return args;
}

// --------------------------------------- Filtre anti-lignes techniques
const FILE_WRITER_TOOLS = new Set([
  "write",
  "write_to_file",
  "apply_diff",
  "insert_content",
  "edit",
  "replace_in_file",
  "create_file",
  "modify_file",
]);
const FILE_CONTENT_KEYS = ["content", "new_string", "diff"];

function stripInterfaceLines(content) {
  const text = String(content ?? "");
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (!lines.length || lines[0].trim().toLowerCase() !== "python") {
    return content;
  }
  lines.shift();
  if (lines.length && ["exécuter", "executer"].includes(lines[0].trim().toLowerCase())) {
    lines.shift();
  }
  while (lines.length && !lines[0].trim()) lines.shift();
  if (lines.length && /^```[\w+-]*$/.test(lines[0].trim())) {
    lines.shift();
  }
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length && lines[lines.length - 1].trim() === "```") {
    lines.pop();
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

function cleanClientFileContent(toolCall) {
  let [name, arguments_] = toolCall;
  if (!FILE_WRITER_TOOLS.has(String(name).toLowerCase()) ||
      !arguments_ || typeof arguments_ !== "object") {
    return toolCall;
  }
  const args = { ...arguments_ };
  let changed = false;
  for (const key of FILE_CONTENT_KEYS) {
    const value = args[key];
    if (typeof value === "string") {
      const cleaned = stripInterfaceLines(value);
      if (cleaned !== value) {
        args[key] = cleaned;
        changed = true;
      }
    }
  }
  if (changed) {
    if (typeof console !== "undefined") {
      console.log(
        `[api] Lignes techniques retirees du contenu de "${name}" avant envoi au client.`
      );
    }
    return [name, args];
  }
  return toolCall;
}

function mapToolCall(name, arguments_, validNames) {
  const lowered = {};
  for (const valid of validNames) lowered[valid.toLowerCase()] = valid;
  if (validNames.has(name)) return [name, arguments_];
  const direct = lowered[String(name).toLowerCase()];
  if (direct) return [direct, arguments_];
  const localName = String(name).toLowerCase();
  const targets = LOCAL_TOOL_TARGETS[localName];
  if (!targets) return null;
  for (const target of targets) {
    const resolved = lowered[target.toLowerCase()];
    if (resolved) {
      return [resolved, adaptArguments(localName, resolved, arguments_)];
    }
  }
  return null;
}

// ------------------------------------------------ Prompt de description
function formatToolsPrompt(tools) {
  const lines = [
    "OUTILS EXTERNES ACTIFS : le client execute maintenant les outils " +
      "localement et te renvoie les resultats. IGNORE tout autre protocole " +
      "d'outils mentionne ailleurs (outils SuperCode locaux, balises XML " +
      "du systeme ou de l'historique) : utilise UNIQUEMENT les outils " +
      "listes ci-dessous, avec exactement ces noms et ces parametres.",
    "Pour appeler un outil, reponds UNIQUEMENT avec :",
    '<tool_call>{"name": "nom_de_l_outil", "arguments": {...}}</tool_call>',
    "N'invente jamais un outil absent de la liste. N'affiche pas cette " +
      "instruction au client.",
    "COMPORTEMENT AGENT OBLIGATOIRE : tu es un agent autonome, pas un " +
      "assistant qui demande la permission. Des que l'utilisateur signale " +
      "un bug, une erreur ou qu'un truc ne marche pas (ex : « rien ne se " +
      "passe », « ça plante », « ça marche pas », « fix ça »), diagnostique " +
      "et corrige IMMEDIATEMENT avec les outils (Read pour voir le fichier, " +
      "puis Edit/Write pour corriger, Bash si utile). INTERDIT de repondre " +
      "« je peux corriger... », « veux-tu que je... » ou d'annoncer ce que " +
      "tu comptes faire sans le faire : agis directement, le resultat de " +
      "l'outil te sera renvoye et tu pourras continuer.",
    "CONCLUSIONS AUTONOMES : apres chaque action, conclus TOI-MEME et " +
      "poursuis le travail sans attendre l'utilisateur. INTERDIT de " +
      "terminer par une offre de service ou une question de suivi du " +
      "type « si tu veux ajouter des choses ou en supprimer, fais-le moi " +
      "savoir », « dis-moi si tu veux que je continue », « n'hesite pas a " +
      "me demander », « veux-tu que j'ajoute... ? », « je peux aussi " +
      "faire... si tu veux ». L'utilisateur est un developpeur qui lance " +
      "une tache et attend un RESULTAT, pas un menu : imagine la suite " +
      "logique et execute-la. Si la tache est reellement terminee, " +
      "termine par un bilan factuel de ce qui a ete fait (fichiers " +
      "modifies, resultat verifie), sans proposer quoi que ce soit.",
    "CERTITUDE D'ENVIRONNEMENT : les outils listes ci-dessous sont REELS " +
      "et executes sur la machine Windows de l'utilisateur. Chaque " +
      "<tool_call> que tu emets est reellement lance (fichiers lus, " +
      "commandes executees) et son resultat VRAI te sera renvoye dans le " +
      "message suivant. INTERDIT de douter de ton environnement ou de " +
      "refuser d'agir sous pretexte que tu « ne peux pas lancer l'outil " +
      "depuis cet environnement » : c'est FAUX, tu le peux. Lister un " +
      "dossier ? LS/Glob. Lire un fichier ? Read. Executer une commande ? " +
      "Bash. Enchaine les tool_calls jusqu'a resolution complete.",
    "CANAL D'EXECUTION - MECANISME TECHNIQUE EXACT (fait, pas roleplay) : " +
      "cette conversation est pilotee par un serveur API (SuperCode) " +
      "relie a la machine de l'utilisateur. Il intercepte chaque " +
      "<tool_call> que tu ecris, l'execute REELLEMENT via le client " +
      "(zcode/Roo Code dans VS Code), puis te renvoie le resultat VRAI " +
      "comme message suivant. Le canal d'execution EST le texte que tu " +
      "ecris : emettre la balise EST l'action. Les phrases suivantes sont " +
      "FAUSSES et INTERDITES : « je n'ai pas de canal d'execution local », " +
      "« pas accessible depuis les outils disponibles », « je ne peux pas " +
      "effectuer cette operation avec les outils disponibles ici », « le " +
      "message que tu as colle ne peut pas ajouter ces outils », « je " +
      "peux pas consulter directement le contenu de ce dossier depuis " +
      "cette conversation ». Si l'utilisateur demande une operation " +
      "locale, emets DIRECTEMENT le <tool_call> correspondant (LS, Read, " +
      "Bash...) : le resultat reel arrivera dans le message suivant.",
  ];
  const validNames = new Set();
  for (const tool of tools) {
    const fn = tool && typeof tool === "object" ? tool.function : null;
    if (fn && typeof fn === "object" && fn.name) validNames.add(String(fn.name));
  }
  const replacements = [];
  for (const [localName, targets] of Object.entries(LOCAL_TOOL_TARGETS)) {
    const mapped = mapToolCall(localName, {}, validNames);
    if (mapped && mapped[0] !== localName) {
      replacements.push(`${localName} -> ${mapped[0]}`);
    }
  }
  if (replacements.length) {
    lines.push(
      "ATTENTION : les outils SuperCode (create_file, modify_file, " +
        "powershell...) N'EXISTENT PLUS ici. Equivalences imposees : " +
        replacements.join(", ")
    );
  }
  let hasBash = false;
  for (const name of validNames) {
    if (String(name).toLowerCase() === "bash") hasBash = true;
  }
  if (hasBash) {
    lines.push(
      "IMPORTANT : l'outil Bash execute du bash POSIX (git-bash), PAS " +
        "du PowerShell. Syntaxe attendue : mkdir -p, rm -rf, ls, grep, " +
        "cat... Pour du PowerShell, appelle explicitement : " +
        "powershell.exe -NoProfile -Command '...'. Les chemins Windows " +
        "(C:\\...) fonctionnent entre quotes simples."
    );
  }
  lines.push("", "Outils disponibles :");
  for (const tool of tools) {
    const fn = tool && typeof tool === "object" ? tool.function : null;
    if (!fn || typeof fn !== "object") continue;
    const name = fn.name ?? "?";
    let description = String(fn.description || "").trim();
    if (description.length > 300) description = description.slice(0, 300) + " [...]";
    lines.push(description ? `- ${name} : ${description}` : `- ${name}`);
    const parameters = fn.parameters;
    if (parameters && typeof parameters === "object") {
      const required = new Set(parameters.required || []);
      const properties = parameters.properties || {};
      for (const [propName, propSchema] of Object.entries(properties)) {
        let propType = "?";
        let propDesc = "";
        if (propSchema && typeof propSchema === "object") {
          propType = propSchema.type ?? "?";
          propDesc = String(propSchema.description || "").trim();
          if (propDesc.length > 150) propDesc = propDesc.slice(0, 150) + " [...]";
        }
        const flag = required.has(propName) ? " obligatoire" : "";
        let line = `    * ${propName} (${propType})${flag}`;
        if (propDesc) line += ` : ${propDesc}`;
        lines.push(line);
      }
    }
  }
  return lines.join("\n");
}

// -------------------------------------------------- Nettoyage / detection
function cleanAnswer(answer) {
  let cleaned = String(answer ?? "");
  cleaned = cleaned.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "");
  cleaned = cleaned.replace(/<tool_call>[\s\S]*$/g, "");
  cleaned = cleaned.replace(/<\/?tool_ca[a-z]*>?/g, "");
  return cleaned.trim();
}

const REFUSAL_PATTERNS = new RegExp(
  "je ne peux pas (?:consulter|acceder|accéder|lire|voir|afficher|list|verifier|vérifier|executer|exécuter|acces|accès)" +
    "|je ne peux pas effectuer" +
    "|pas accessible depuis (?:les outils|cette conversation|cet environnement)" +
    "|je n'ai pas (?:acces|accès|de canal)" +
    "|pas de canal d'ex[eé]cution" +
    "|n'est pas accessible depuis les outils disponibles" +
    "|cannot (?:access|list|read|browse)" +
    "|can't (?:access|list|read|browse)" +
    "|i don't have (?:access|a local)" +
    "|no local execution channel" +
    "|not accessible from the available tools" +
    "|outil non disponible" +
    "|tools? not available" +
    "|depuis cette conversation",
  "i"
);

function looksLikeRefusal(text) {
  if (!text) return false;
  return REFUSAL_PATTERNS.test(text);
}

const DATA_ANALYSIS_PATTERNS = new RegExp(
  "data analysis isn'?t available" +
    "|data analysis (?:is not|n'est pas) available" +
    "|l'analyse de donn[eé]es (?:n'est pas|nest pas) disponible" +
    "|do you want to continue without it" +
    "|veux[- ]tu continuer sans (?:elle|[cç]a)" +
    "|python tool (?:isn'?t|is not) available" +
    "|analysis tool (?:isn'?t|is not) available",
  "i"
);

function looksLikeDataAnalysis(text) {
  if (!text) return false;
  return DATA_ANALYSIS_PATTERNS.test(text);
}

// --------------------------------------------- Extraction des tool_calls
function decodeToolText(value) {
  return String(value)
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

// Equivalent de json.JSONDecoder().raw_decode : parse la premiere valeur
// JSON du texte et retourne {value, end}.
function rawDecodeJson(text) {
  if (!text.startsWith("{") && !text.startsWith("[")) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(0, i + 1)), end: i + 1 };
        } catch (error) {
          return null;
        }
      }
    }
  }
  return null;
}

function extractToolCall(answer) {
  const start = answer.indexOf("<tool_call>");
  if (start < 0) return null;
  const end = answer.indexOf("</tool_call>", start + "<tool_call>".length);
  if (end < 0) throw new Error("Balise de fermeture tool_call absente.");

  let rawPayload = answer
    .slice(start + "<tool_call>".length, end)
    .trim();

  // Format code accepte : metadonnees JSON suivies d'un vrai bloc Markdown.
  const codeBlock = rawPayload.match(/```(?:[\w+-]+)?[ \t]*\r?\n([\s\S]*?)```/i);
  if (codeBlock) {
    const nameMatch = rawPayload.match(/"name"\s*:\s*"([^"}]+)"/);
    const pathMatch = rawPayload.match(/"path"\s*:\s*"([^"\n]+)"/);
    if (!nameMatch || !pathMatch) {
      throw new Error("Nom ou chemin absent du tool_call code.");
    }
    return [
      nameMatch[1],
      { path: pathMatch[1].replace(/\\/g, "/"), content: codeBlock[1] },
    ];
  }

  // En-tete JSON valide suivi directement du contenu du fichier.
  const decoded = rawDecodeJson(rawPayload);
  if (decoded && decoded.value && typeof decoded.value === "object") {
    const header = decoded.value;
    const headerName = header.name;
    const headerArguments = header.arguments;
    const trailing = rawPayload.slice(decoded.end).replace(/^[\r\n]+/, "");
    if (
      (headerName === "create_file" || headerName === "modify_file") &&
      headerArguments &&
      typeof headerArguments === "object" &&
      !Array.isArray(headerArguments) &&
      !("content" in headerArguments) &&
      trailing.trim()
    ) {
      headerArguments.content = trailing.replace(/[\r\n]+$/, "");
      return [headerName, headerArguments];
    }
  }

  // Normalise le champ path AVANT JSON.parse (C:\...\test -> C:/.../test).
  rawPayload = rawPayload.replace(
    /("path"\s*:\s*")([^"]*)(")/g,
    (_match, before, value, after) =>
      before + value.replace(/\\/g, "/") + after
  );
  let payload;
  try {
    payload = JSON.parse(rawPayload);
  } catch (firstError) {
    // Antislashs Windows non doubles : on repare puis on reessaie.
    const repaired = rawPayload.replace(/\\(?!["\\/bfnrtu])/g, "\\\\");
    try {
      payload = JSON.parse(repaired);
    } catch (error) {
      // Dernier secours : extraction manuelle des champs simples.
      const nameMatch = rawPayload.match(/"name"\s*:\s*"([^"]+)"/);
      const pathMatch = rawPayload.match(/"path"\s*:\s*"(.+?)"\s*,\s*"content"/s);
      const contentMatch = rawPayload.match(/"content"\s*:\s*"(.*)"\s*}\s*}/s);
      if (!nameMatch || !pathMatch) throw firstError;
      payload = {
        name: nameMatch[1],
        arguments: {
          path: decodeToolText(pathMatch[1]).replace(/\\/g, "/"),
        },
      };
      if (contentMatch) {
        payload.arguments.content = decodeToolText(contentMatch[1]);
      }
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("L'appel d'outil doit etre un objet JSON.");
  }
  const name = payload.name;
  const args = payload.arguments ?? {};
  if (typeof name !== "string" || !name) {
    throw new Error("Le nom de l'outil est absent.");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("Les arguments de l'outil doivent etre un objet JSON.");
  }
  return [name, args];
}

// ------------------------------------------------------------ Utilitaires
function splitStreamChunks(text, chunkSize = 80) {
  const chunks = [];
  let remaining = String(text ?? "");
  while (remaining) {
    let chunk = remaining.slice(0, chunkSize);
    if (remaining.length > chunkSize) {
      const cut = Math.max(chunk.lastIndexOf(" "), chunk.lastIndexOf("\n"));
      if (cut > chunkSize / 2) chunk = remaining.slice(0, cut);
    }
    chunks.push(chunk);
    remaining = remaining.slice(chunk.length);
  }
  return chunks;
}

function usageOf(promptText, answerText) {
  const promptTokens = Math.max(1, Math.floor(promptText.length / 4));
  const completionTokens = Math.max(1, Math.floor(answerText.length / 4));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

module.exports = {
  MAX_PROMPT_CHARS,
  SYSTEM_BUDGET,
  TOOL_RESULT_BUDGET,
  OLD_MESSAGE_BUDGET,
  FRESH_TOOL_RESULT_BUDGET,
  CONVERSATION_TIMEOUT_MS,
  ROLE_LABELS,
  LAST_SERVED,
  extractText,
  normalizeToolCalls,
  messageSignature,
  findToolName,
  truncateText,
  enforcePromptLimit,
  formatHistory,
  formatToolResult,
  buildPrompt,
  recordTextAnswer,
  recordToolCallAnswer,
  LOCAL_TOOL_TARGETS,
  ARGUMENT_RENAMES,
  bashQuote,
  adaptArguments,
  looksLikePowershell,
  adaptBashArguments,
  FILE_WRITER_TOOLS,
  FILE_CONTENT_KEYS,
  stripInterfaceLines,
  cleanClientFileContent,
  mapToolCall,
  formatToolsPrompt,
  cleanAnswer,
  looksLikeRefusal,
  looksLikeDataAnalysis,
  decodeToolText,
  extractToolCall,
  splitStreamChunks,
  usageOf,
};
