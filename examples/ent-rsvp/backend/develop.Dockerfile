FROM ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-dev

WORKDIR /app

COPY . .

CMD ["node", "dist/graphql/index.js"]
