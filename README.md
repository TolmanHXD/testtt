# SuperCode Railway

API **OpenAI-compatible** hébergée sur Railway qui pilote ChatGPT via un **pont navigateur** : un script JS collé dans la console d'un onglet Chromium ouvert sur `chatgpt.com`. Plus besoin de Playwright ni de Chrome lancé localement — l'IP est la tienne (résidentielle), la session est déjà connectée.

## Architecture

```
zcode / client HTTP
      │  POST /v1/chat/completions (format OpenAI)
      ▼
┌──────────────────────────┐
│  serveur Railway (Node)  │   server.js  — API OpenAI + relais
└──────────┬───────────────┘
           │  long-polling HTTP (le client interroge /bridge/poll)
           ▼
┌──────────────────────────┐
│ script console ChatGPT   │   client.js  — tape le prompt dans le
│ (onglet Chromium ouvert) │   composer ProseMirror, attend la réponse
└──────────┬───────────────┘   stable, extrait les <tool_call>
           ▼
       chatgpt.com
```

Le pont utilise du **long-polling HTTP** (pas de WebSocket) : plus robuste face aux timeouts Railway, traverse tous les proxies, zéro dépendance npm.

## Déploiement Railway

1. Crée un projet Railway et déploie ce dossier (`railway init && railway up` ou via GitHub).
2. Définis la variable d'environnement :
   - `BRIDGE_TOKEN` : secret partagé (le script client devra le fournir). **Obligatoire en production.**
3. Note l'URL publique : `https://<ton-app>.up.railway.app`.

## Mise en route du pont

1. Ouvre `https://<ton-app>.up.railway.app/bridge` : clique **Demarrer le pont** — une page s'ouvre avec le script client prêt à copier.
2. Ouvre `https://chatgpt.com` dans un onglet, connecte-toi.
3. Sur cet onglet : **F12 → Console** → colle tout le script → **Entrée**.
4. Avant de coller, adapte les deux premières lignes de config si besoin :
   ```js
   var SERVER = "https://<ton-app>.up.railway.app";
   var TOKEN = "<ton BRIDGE_TOKEN>";
   ```
5. La console affiche `[SuperCode] Pont demarre vers ...` — le pont est actif tant que l'onglet reste ouvert.

## Brancher zcode

Configure zcode avec l'endpoint OpenAI-compatible :

```
Base URL : https://<ton-app>.up.railway.app/v1
API key  : n'importe quelle valeur (supercode)
Model    : supercode
```

## Endpoints

| Route | Méthode | Rôle |
|---|---|---|
| `/v1/chat/completions` | POST | API chat OpenAI (stream et non-stream, tool_calls) |
| `/v1/models` | GET | Liste des modèles |
| `/bridge` | GET | Page d'aide + génération du script client |
| `/bridge/client.js` | GET | Script client brut |
| `/bridge/poll` | GET | Long-poll : le client y récupère le prochain prompt |
| `/bridge/answer` | POST | Le client y poste la réponse ChatGPT |
| `/bridge/status` | GET | État du pont |
| `/health` | GET | Health-check Railway |

## Fonctionnalités portées depuis `chatgpt_cmd_api.py`

- Détection de **continuation** (seul le message nouveau est envoyé à ChatGPT)
- Compression d'historique avec budgets par rôle (system 6000, tool 1500/10500, vieux messages 2500)
- **Prompt d'outils** complet (agent autonome, conclusions autonomes, canal d'exécution)
- **Mapping** des outils locaux → outils client (create_file → Write, powershell → Bash + délégation `powershell.exe`, chemins Windows réparés)
- **Correcteurs** : anti-refus, anti « Data analysis isn't available », outil inconnu (2 tentatives)
- **Filtre anti-lignes** « Python / Exécuter » sur les tool_calls d'écriture
- Extraction `<tool_call>` tolérante (JSON cassé, blocs de code, en-tête + contenu brut)
- Streaming SSE (texte et tool_calls)

## Test local

```bash
cd supercode-railway
npm test          # valide la logique pure (buildPrompt, mapping, extraction) - 37 tests
npm run e2e       # test bout-en-bout : démarre son propre serveur, simule le pont - 20 tests
npm start         # démarre sur http://localhost:3000
```

Puis ouvre `http://localhost:3000/bridge` et suis les instructions.

## Limites connues

- **Un seul pont actif** à la fois (une conversation ChatGPT pilotée).
- L'onglet Chromium doit **rester ouvert** (la boucle meurt sinon ; elle redémarre automatiquement si l'onglet est réactivé).
- Le mode veille de l'OS peut suspendre l'onglet : désactive la mise en veille ou garde l'onglet au premier plan.
- Railway ferme les connexions inactives ~30s : le long-poll est réglé sur 25s pour rester sous cette limite.
