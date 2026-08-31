"use strict";
// ---------------------------------------------------------------------------
// Test de bout en bout : simule le pont navigateur (poll + answer) et
// verifie la reponse OpenAI-compatible servie par le serveur.
// Le test demarre son PROPRE serveur sur un port dedie (etat vierge a chaque
// execution, pas de dependance a un serveur deja lance).
// Usage : node supercode-railway/e2e.js [baseUrl]
// ---------------------------------------------------------------------------
const { spawn } = require("child_process");
const path = require("path");

const EXTERNAL_BASE = process.argv[2] || "";
const BASE = EXTERNAL_BASE || "http://localhost:3123";
const SERVER_PORT = EXTERNAL_BASE ? null : 3123;
let serverProcess = null;

let pass = 0;
let fail = 0;

function check(label, condition) {
  if (condition) {
    pass++;
    console.log(`PASS  ${label}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}`);
  }
}

async function pollPrompt() {
  const response = await fetch(`${BASE}/bridge/poll`);
  return response.json();
}

async function postAnswer(payload) {
  const response = await fetch(`${BASE}/bridge/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return response.json();
}

async function chatCompletion(body) {
  const response = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

async function stopServer() {
  if (!serverProcess) return;
  const exited = new Promise((resolve) => {
    serverProcess.once("exit", resolve);
    serverProcess.kill();
  });
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  // Laisse libuv fermer les handles du child avant process.exit (sinon
  // assertion UV_HANDLE_CLOSING sur Windows).
  await new Promise((r) => setTimeout(r, 200));
}

async function startServer() {
  serverProcess = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: String(SERVER_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProcess.stdout.on("data", () => {});
  serverProcess.stderr.on("data", () => {});
  // Attente de disponibilite du serveur.
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch (error) {
      /* pas encore demarre */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Le serveur E2E n'a pas demarre dans les 5 secondes.");
}

async function main() {
  if (SERVER_PORT) await startServer();
  // --- Test 1 : reponse texte simple -----------------------------------
  const chatPromise = chatCompletion({
    model: "supercode",
    messages: [{ role: "user", content: "Bonjour, presente-toi." }],
  });
  const poll1 = await pollPrompt();
  check("Prompt recu par le pont", poll1.prompt && typeof poll1.prompt.prompt === "string");
  check("Prompt contient le message utilisateur", poll1.prompt.prompt.includes("Bonjour"));
  await postAnswer({ text: "Je suis SuperCode, l'agent local.", tool_call: null });
  const result1 = await chatPromise;
  check("Statut 200", result1.status === 200);
  check("Format chat.completion", result1.data.object === "chat.completion");
  check("Contenu de la reponse", result1.data.choices[0].message.content === "Je suis SuperCode, l'agent local.");
  check("finish_reason stop", result1.data.choices[0].finish_reason === "stop");
  check("Usage present", typeof result1.data.usage.total_tokens === "number");

  // --- Test 2 : tool_call avec mapping ---------------------------------
  const chatPromise2 = chatCompletion({
    model: "supercode",
    messages: [{ role: "user", content: "cree le fichier test.js" }],
    tools: [
      {
        type: "function",
        function: {
          name: "Write",
          description: "Ecrit un fichier",
          parameters: {
            type: "object",
            required: ["file_path"],
            properties: {
              file_path: { type: "string", description: "Chemin" },
              content: { type: "string", description: "Contenu" },
            },
          },
        },
      },
    ],
  });
  const poll2 = await pollPrompt();
  check("Prompt tools recu", poll2.prompt.prompt.includes("OUTILS EXTERNES ACTIFS"));
  check("Prompt tools liste Write", poll2.prompt.prompt.includes("- Write :"));
  // ChatGPT simule emet un tool_call local create_file -> doit etre mappe en Write
  await postAnswer({
    text: "",
    tool_call: ["create_file", { path: "test.js", content: "Python\nExécuter\nconsole.log('ok');" }],
  });
  const result2 = await chatPromise2;
  const call = result2.data.choices[0].message.tool_calls[0];
  check("Statut 200 (tools)", result2.status === 200);
  check("finish_reason tool_calls", result2.data.choices[0].finish_reason === "tool_calls");
  check("create_file mappe en Write", call.function.name === "Write");
  const args = JSON.parse(call.function.arguments);
  check("path -> file_path", args.file_path === "test.js");
  check("Filtre Python/Executer applique", args.content === "console.log('ok');");
  check("Id de call present", call.id.startsWith("call_"));

  // --- Test 3 : streaming SSE -------------------------------------------
  // NB : ne pas await le fetch avant le poll — les headers SSE n'arrivent
  // qu'apres la reponse du pont (sinon interblocage).
  const ssePromise = fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "supercode",
      stream: true,
      messages: [{ role: "user", content: "reponse en stream" }],
    }),
  });
  const poll3 = await pollPrompt();
  await postAnswer({ text: "Reponse streamee integrale.", tool_call: null });
  const response = await ssePromise;
  const sseText = await response.text();
  check("SSE : data: [DONE] final", sseText.includes("data: [DONE]"));
  check("SSE : chunks de contenu", sseText.includes('"content"'));
  check("SSE : finish stop", sseText.includes('"stop"'));

  // --- Test 4 : erreur JSON invalide ------------------------------------
  const badResponse = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "pas du json",
  });
  check("JSON invalide -> 400", badResponse.status === 400);

  // --- Test 5 : messages vides -> 400 ------------------------------------
  const emptyResponse = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  check("Messages vides -> 400", emptyResponse.status === 400);

  console.log(`\n${pass}/${pass + fail} tests PASS`);
  await stopServer();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error("Erreur E2E :", error);
  await stopServer();
  process.exit(1);
});
