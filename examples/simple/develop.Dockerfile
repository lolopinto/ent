FROM ghcr.io/lolopinto/ent:v0.4.0-alpha.1-nodejs-24-dev

WORKDIR /app

COPY . .

CMD ["bun", "--conditions=development", "src/graphql/index.bun.ts"]
