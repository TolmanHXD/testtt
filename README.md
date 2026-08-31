# SuperCode Railway

API **OpenAI-compatible** hébergée sur Railway qui pilote ChatGPT via un **pont navigateur**. Deux modes :

- **Navigateur hébergé** (par défaut sur Railway) : le conteneur embarque Chromium (`Dockerfile` : `python:3.12-slim` + `apt-get install chromium`), le serveur le lance via puppeteer-core, ouvre `chatgpt.com` et y injecte le script client. **Tout est hébergé, rien à faire sur ta machine.**
- **Pont console** (manuel) : un script JS collé dans la console d'un onglet Chromium ouvert sur `chatgpt.com` — utile en dev local ou si tu veux une IP résidentielle.

## Architecture

```
zcode / client HTTP
      │  POST /v1/chat/completions (format OpenAI)
      ▼
┌────────────────────────────────────────────┐
│ serveur Railway (Node)                     │
│   server.js — API OpenAI + relais          │
│   browser.js — lance le Chromium du        │
│   conteneur (puppeteer-core)               │
└──────────┬─────────────────────────────────┘
           │  canal natif (fonctions exposées
           │  dans la page, insensible à la CSP)
           ▼
┌────────────────────────────────────────────┐
│ Chromium hébergé — chatgpt.com             │
│   client.js (injecté) : tape le prompt     │
│   dans le composer ProseMirror, attend la  │
│   réponse stable, extrait les <tool_call>  │
└────────────────────────────────────────────┘
```

Le pont hébergé utilise un **canal natif** (`page.exposeFunction`) : pas de fetch HTTP dans la page, donc insensible à la CSP de chatgpt.com. Le pont console, lui, utilise le **long-polling HTTP** (`/bridge/poll` + `/bridge/answer`) : zéro WebSocket, traverse tous les proxies.

## Déploiement Railway (navigateur hébergé)

1. Crée un projet Railway et déploie ce dossier depuis GitHub (le [`Dockerfile`](Dockerfile) est détecté automatiquement : base `python:3.12-slim`, paquet `chromium`, Node.js 20).
2. Définis les variables d'environnement :
   - `BRIDGE_TOKEN` : secret partagé protégeant l'API et le pont. **Obligatoire en production.**
   - `CHATGPT_SESSION_TOKEN` : cookie `__Secure-next-auth.session-token` (voir ci-dessous) pour que le Chromium hébergé démarre connecté à ChatGPT.
3. **Volume `/data`** (recommandé) : Settings → Volumes → mount `/data`. Le profil Chromium y est stocké (`BROWSER_PROFILE_DIR=/data/supercode-profile`), la session survit aux redéploiements.
4. Note l'URL publique : `https://<ton-app>.up.railway.app`.

### Récupérer le cookie de session ChatGPT

Sur ton navigateur connecté à chatgpt.com : **F12 → Application → Cookies → `https://chatgpt.com`** → copie la valeur de `__Secure-next-auth.session-token` → colle-la dans la variable Railway `CHATGPT_SESSION_TOKEN`. (Le cookie expire au bout de quelques semaines : à renouveler si `/bridge/status` affiche `needsLogin: true`.)

### Diagnostic à distance

- `https://<app>.up.railway.app/bridge/status` : état du pont (`connected`, `hosted.running`, `hosted.needsLogin`, `hosted.lastError`…).
- `https://<app>.up.railway.app/bridge/screen` : capture d'écran du Chromium hébergé (page de login, Cloudflare, captcha…).

## Pont console (mode manuel)

1. Ouvre `https://<ton-app>.up.railway.app/bridge` : clique **Demarrer le pont** — une page s'ouvre avec le script client prêt à copier.
2. Ouvre `https://chatgpt.com` dans un onglet, connecte-toi.
3. Sur cet onglet : **F12 → Console** → colle tout le script → **Entrée**.
4. Avant de coller, adapte les deux premières lignes de config si besoin :
   ```js
   var SERVER = "https://<ton-app>.up.railway.app";
   var TOKEN = "<ton BRIDGE_TOKEN>";
   ```
5. La console affiche `[SuperCode] Pont demarre vers ...` — le pont est actif tant que l'onglet reste ouvert.

Pour forcer/désactiver le navigateur hébergé : `HOSTED_BROWSER=1` (obligatoire, logue une erreur si Chromium manque), `HOSTED_BROWSER=0` (off), `auto` par défaut (lance seulement si un binaire Chromium existe — donc off en dev local).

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
| `/bridge/poll` | GET | Long-poll : le client console y récupère le prochain prompt |
| `/bridge/answer` | POST | Le client console y poste la réponse ChatGPT |
| `/bridge/status` | GET | État du pont + navigateur hébergé |
| `/bridge/screen` | GET | Capture d'écran du Chromium hébergé |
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
npm install        # installe puppeteer-core
npm test           # valide la logique pure (buildPrompt, mapping, extraction) - 37 tests
npm run e2e        # test bout-en-bout : démarre son propre serveur, simule le pont - 20 tests
npm start          # démarre sur http://localhost:3000 (pont console, pas de Chromium local)
```

Puis ouvre `http://localhost:3000/bridge` et suis les instructions.

## Limites connues

- **Un seul pont actif** à la fois (une conversation ChatGPT pilotée).
- **IP datacenter** : le Chromium hébergé sort avec l'IP Railway — ChatGPT/Cloudflare peut le détecter (captcha, blocage). Si c'est le cas, utilise le pont console (IP résidentielle) ou vérifie `/bridge/screen`.
- `CHATGPT_SESSION_TOKEN` expire au bout de quelques semaines : le surveiller via `hosted.needsLogin` dans `/bridge/status`.
- Sans volume `/data`, la session ChatGPT est perdue à chaque redéploiement du conteneur.
- Railway ferme les connexions inactives ~30s : le long-poll console est réglé sur 25s pour rester sous cette limite.
- Le mode veille de l'OS peut suspendre l'onglet du pont console : désactive la mise en veille ou garde l'onglet au premier plan.
