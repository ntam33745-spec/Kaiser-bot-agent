FROM node:22-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY apps ./apps
COPY packages ./packages
COPY config ./config
COPY database ./database
COPY runtimes ./runtimes
COPY skills ./skills

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "--experimental-strip-types", "apps/server/src/index.ts"]
