FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY public ./public

RUN mkdir -p /data
VOLUME ["/data"]

ENV PORT=8787
ENV DATA_DIR=/data
EXPOSE 8787

LABEL net.unraid.docker.webui="http://[IP]:[PORT:8787]/" \
      net.unraid.docker.icon="https://raw.githubusercontent.com/conrad-nash/movie-concierge/main/public/favicon.svg"

CMD ["node", "src/server.js"]
