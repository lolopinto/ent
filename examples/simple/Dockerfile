FROM ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-slim

WORKDIR /app
COPY package.json package-lock.json ./
# Build against the same Ent package as the in-repo generator.
# docker build --build-context ent-dist=../../ts/dist .
RUN --mount=type=bind,from=ent-dist,target=/ent-dist \
    npm install --ignore-scripts --install-links --package-lock-only /ent-dist && \
    npm ci --ignore-scripts --install-links
COPY src ./src
COPY tsconfig*.json ent.yml ./
ENV NODE_ENV=production
RUN ./node_modules/.bin/tsc -p tsconfig.build.json && node --check dist/graphql/index.js
RUN --mount=type=bind,from=ent-dist,target=/ent-dist npm prune --omit=dev --ignore-scripts --install-links
CMD ["node", "dist/graphql/index.js"]
