FROM ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-dev

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NODE_ENV=production
RUN npm run compile && node --check dist/graphql/index.js && npm prune --omit=dev --ignore-scripts

# Run tsent upgrade separately at release time with runtime DB credentials.
CMD ["node", "dist/graphql/index.js"]
