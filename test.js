"use strict";
// ---------------------------------------------------------------------------
// Tests de la logique pure SuperCode Railway (portage JS de chatgpt_cmd_api.py)
// ---------------------------------------------------------------------------
const logic = require("./logic");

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

// ------------------------------------------------------- buildPrompt
logic.LAST_SERVED.messages = [];
const first = [{ role: "user", content: "lis le fichier" }];
const [prompt1, div1] = logic.buildPrompt(first);
// Comportement Python : un seul message depuis un historique vide est une
// continuation (signatures[:-1] == [] est vrai) -> message envoye brut.
check("Premiere requete : continuation depuis vide", div1 === false);
check("Prompt contient le message", prompt1.includes("lis le fichier"));

logic.recordToolCallAnswer("", "c1", "Read", { file_path: "x.txt" });
const second = [
  ...first,
  {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "c1",
        type: "function",
        function: { name: "Read", arguments: '{"file_path": "x.txt"}' },
      },
    ],
  },
  { role: "tool", tool_call_id: "c1", content: "contenu du fichier" },
];
const [prompt2, div2] = logic.buildPrompt(second);
check("Continuation detectee (pas de divergence)", div2 === false);
check("Resultat d'outil formate", prompt2.includes("Resultat local de Read"));
check("Instruction de reponse presente", prompt2.includes("confirmation courte"));

// Resultat long : troncature ~10500
logic.LAST_SERVED.messages = [];
const third = [{ role: "user", content: "lis le gros fichier" }];
logic.buildPrompt(third);
logic.recordToolCallAnswer("", "c2", "Read", { file_path: "big.txt" });
const longResult = "x".repeat(12000);
const fourth = [
  ...third,
  {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: "c2",
        type: "function",
        function: { name: "Read", arguments: '{"file_path": "big.txt"}' },
      },
    ],
  },
  { role: "tool", tool_call_id: "c2", content: longResult },
];
const [prompt4, div4] = logic.buildPrompt(fourth);
check("Resultat long tronque (< 11000)", prompt4.length < 11000);
check("Marqueur de troncature", prompt4.includes("omis"));

// ------------------------------------------------------- Mapping outils
const validNames = new Set(["Write", "Read", "Bash", "Edit", "LS", "Grep"]);
const mapped = logic.mapToolCall("create_file", { path: "a.py", content: "x" }, validNames);
check("create_file -> Write", mapped && mapped[0] === "Write");
check("path -> file_path", mapped && mapped[1].file_path === "a.py");

const mappedPs = logic.mapToolCall("powershell", { command: "Get-ChildItem" }, validNames);
check("powershell -> Bash + delegation powershell.exe",
  mappedPs && mappedPs[0] === "Bash" &&
  mappedPs[1].command.startsWith("powershell.exe -NoProfile -Command"));

const mappedDir = logic.mapToolCall("create_directory", { path: "C:\\new\\dir" }, validNames);
check("create_directory -> Bash mkdir -p",
  mappedDir && mappedDir[0] === "Bash" && mappedDir[1].command.includes("mkdir -p"));

const exact = logic.mapToolCall("Write", { file_path: "a.py" }, validNames);
check("Nom exact preserve", exact && exact[0] === "Write");

const caseMatch = logic.mapToolCall("write", { file_path: "a.py" }, validNames);
check("Casse differente resolue", caseMatch && caseMatch[0] === "Write");

const unknown = logic.mapToolCall("outil_inconnu", {}, validNames);
check("Outil inconnu -> null", unknown === null);

// TodoWrite ne doit JAMAIS matcher write (bug zcode historique)
const todoNames = new Set(["TodoWrite", "Read"]);
const todoMap = logic.mapToolCall("write", { path: "a.py" }, todoNames);
check("write ne matche pas TodoWrite", todoMap === null);

// ------------------------------------------------------- adaptBashArguments
const adapted = logic.adaptBashArguments({ command: "Get-Process | Out-Null" });
check("Commande PowerShell deleguee",
  adapted.command.startsWith("powershell.exe -NoProfile -Command"));

const posix = logic.adaptBashArguments({ command: "ls -la /tmp" });
check("Commande POSIX intacte", posix.command === "ls -la /tmp");

// ------------------------------------------------------- Filtre anti-lignes
const cleaned = logic.cleanClientFileContent([
  "write",
  { path: "a.py", content: "Python\nExécuter\nprint('ok')" },
]);
check("Filtre retire Python/Executer", cleaned[1].content === "print('ok')");

const untouched = logic.cleanClientFileContent([
  "write",
  { path: "a.py", content: "Python est un langage\nExécuter ce code" },
]);
check("Contenu legitime preserve",
  untouched[1].content === "Python est un langage\nExécuter ce code");

// ------------------------------------------------------- Detection
check("Refus detecte",
  logic.looksLikeRefusal("Je ne peux pas acceder au disque local."));
check("Texte normal non-refus", !logic.looksLikeRefusal("Voici le resultat."));
check("Data analysis detecte",
  logic.looksLikeDataAnalysis(
    "Data analysis isn't available right now. Do you want to continue without it?"
  ));
check("Texte normal non-data-analysis",
  !logic.looksLikeDataAnalysis("Le fichier contient 42 lignes."));

// ------------------------------------------------------- cleanAnswer
check("tool_call retire du texte",
  logic.cleanAnswer('Voici <tool_call>{"name":"Read"}</tool_call> la suite') ===
  "Voici  la suite");

// ------------------------------------------------------- extractToolCall
const simple = logic.extractToolCall(
  'Texte avant <tool_call>{"name": "Read", "arguments": {"file_path": "x.txt"}}</tool_call> apres'
);
check("Extraction simple", simple && simple[0] === "Read" &&
  simple[1].file_path === "x.txt");

// Chemin Windows mal echappe
const winPath = logic.extractToolCall(
  '<tool_call>{"name": "Read", "arguments": {"path": "C:\\Users\\test.txt"}}</tool_call>'
);
check("Chemin Windows repare",
  winPath && winPath[1].path === "C:/Users/test.txt");

// Bloc de code Markdown
const codeBlock = logic.extractToolCall(
  '<tool_call>{"name": "create_file", "path": "a.py"}\n```python\nprint("hi")\n```</tool_call>'
);
check("Bloc de code extrait",
  codeBlock && codeBlock[0] === "create_file" &&
  codeBlock[1].content === 'print("hi")\n');

// En-tete JSON + contenu brut
const headerRaw = logic.extractToolCall(
  '<tool_call>{"name": "create_file", "arguments": {"path": "a.py"}}\nprint("brut")</tool_call>'
);
check("En-tete + contenu brut",
  headerRaw && headerRaw[0] === "create_file" &&
  headerRaw[1].content === 'print("brut")');

// Pas de tool_call
check("Absence de tool_call -> null",
  logic.extractToolCall("Reponse texte simple") === null);

// ------------------------------------------------------- formatToolsPrompt
const toolsPrompt = logic.formatToolsPrompt([
  {
    type: "function",
    function: {
      name: "Write",
      description: "Ecrit un fichier",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Read",
      description: "Lit un fichier",
      parameters: {
        type: "object",
        required: ["file_path"],
        properties: {
          file_path: { type: "string", description: "Chemin du fichier" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "Bash",
      description: "Execute une commande",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
      },
    },
  },
]);
check("Prompt outils : protocole", toolsPrompt.includes("<tool_call>"));
check("Prompt outils : outil liste", toolsPrompt.includes("- Read : Lit un fichier"));
check("Prompt outils : parametre obligatoire", toolsPrompt.includes("* file_path (string) obligatoire"));
check("Prompt outils : consigne bash POSIX", toolsPrompt.includes("bash POSIX"));
check("Prompt outils : conclusions autonomes", toolsPrompt.includes("CONCLUSIONS AUTONOMES"));
check("Prompt outils : equivalences", toolsPrompt.includes("create_file -> Write"));

// ------------------------------------------------------- splitStreamChunks
const chunks = logic.splitStreamChunks("mot ".repeat(50), 80);
check("Chunks decoupes", chunks.length > 1 && chunks.every((c) => c.length <= 80));

// ------------------------------------------------------- usageOf
const usage = logic.usageOf("abcdefg", "hij");
check("Usage estime", usage.total_tokens === Math.max(1, Math.floor(7 / 4)) + Math.max(1, Math.floor(3 / 4)));

console.log(`\n${pass}/${pass + fail} tests PASS`);
process.exit(fail === 0 ? 0 : 1);
