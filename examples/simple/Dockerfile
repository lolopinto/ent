FROM ghcr.io/lolopinto/ent:v0.3.16-nodejs-24-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
RUN ./node_modules/.bin/ent-custom-compiler && node --check dist/graphql/index.js
CMD ["node", "dist/graphql/index.js"]
