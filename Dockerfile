# ---------------------------------------------------------------------------
# SuperCode Railway - image avec Chromium heberge
#
# Base python:3.12-slim + paquet apt "chromium" + Node.js pour le serveur
# API. Au demarrage, server.js lance Chromium (browser.js), ouvre
# chatgpt.com et y injecte client.js : le pont est 100% heberge.
# ---------------------------------------------------------------------------
FROM python:3.12-slim

# Chromium (binaire : /usr/bin/chromium).
RUN apt-get update && apt-get install -y chromium && rm -rf /var/lib/apt/lists/*

# Node.js 20 pour le serveur API.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependances d'abord (cache Docker).
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# Code applicatif.
COPY . .

# Volume optionnel /data : monte-le sur Railway pour garder la session
# ChatGPT entre les redeploiements (profil Chromium persistant).
ENV NODE_ENV=production \
    HOSTED_BROWSER=1 \
    CHROMIUM_PATH=/usr/bin/chromium \
    BROWSER_PROFILE_DIR=/data/supercode-profile

EXPOSE 3000
CMD ["node", "server.js"]
