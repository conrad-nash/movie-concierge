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

CMD ["node", "src/server.js"]
