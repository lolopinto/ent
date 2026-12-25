FROM ghcr.io/lolopinto/ent:v0.3.16-nodejs-24-dev

WORKDIR /app
COPY package.json package-lock.json ./
# Until the pinned Ent release includes the upload module, build with
# docker build --build-context ent-graphql=../../../ts/src/graphql .
RUN --mount=type=bind,from=ent-graphql,target=/ts/src/graphql npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
RUN npm run compile && node --check dist/graphql/index.js

# Run tsent upgrade separately at release time with runtime DB credentials.
CMD ["node", "dist/graphql/index.js"]
