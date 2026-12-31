FROM ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-dev

WORKDIR /app
COPY package.json package-lock.json ./
# Build against the same Ent package as the in-repo generator.
# docker build --build-context ent-dist=../../../ts/dist .
RUN --mount=type=bind,from=ent-dist,target=/ent-dist \
    npm install --ignore-scripts --install-links --package-lock-only /ent-dist && \
    npm ci --ignore-scripts --install-links
COPY src ./src
COPY config/init.cjs ./config/
COPY scripts ./scripts
COPY tsconfig*.json ent.yml ./
ENV NODE_ENV=production
RUN npm run compile && node --check dist/graphql/index.js
RUN --mount=type=bind,from=ent-dist,target=/ent-dist npm prune --omit=dev --ignore-scripts --install-links

# Run tsent upgrade separately at release time with runtime DB credentials.
CMD ["node", "dist/graphql/index.js"]
