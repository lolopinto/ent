FROM ghcr.io/lolopinto/ent:v0.3.16-nodejs-24-dev

WORKDIR /app

COPY . .

CMD ["bun", "--conditions=development", "src/graphql/index.bun.ts"]
