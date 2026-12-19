FROM ghcr.io/lolopinto/ent:v0.3.16-nodejs-24-dev

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
RUN npm run compile

# Run tsent upgrade separately at release time with runtime DB credentials.
CMD ["node", "dist/graphql/index.js"]
