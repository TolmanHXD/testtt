# ---------------------------------------------------------------------------
# SuperCode Railway - image avec Chromium heberge et controle GUI (VNC)
# ---------------------------------------------------------------------------
FROM python:3.12-slim

# Chromium et outils GUI
RUN apt-get update && apt-get install -y \
    chromium \
    xvfb \
    x11vnc \
    python3-websockify \
    && rm -rf /var/lib/apt/lists/*

# Node.js
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY . .

# Scripts de démarrage GUI
RUN echo '#!/bin/bash\n\
Xvfb :99 -screen 0 1280x900x24 &\n\
export DISPLAY=:99\n\
x11vnc -display :99 -forever -shared -nopw &\n\
websockify --web /usr/share/novnc 6080 localhost:5900 &\n\
node server.js' > entrypoint.sh && chmod +x entrypoint.sh

ENV NODE_ENV=production \
    HOSTED_BROWSER=1 \
    CHROMIUM_PATH=/usr/bin/chromium \
    BROWSER_PROFILE_DIR=/data/supercode-profile \
    DISPLAY=:99

EXPOSE 3000 6080
CMD ["./entrypoint.sh"]
