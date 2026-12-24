## Getting Started

This is a [Next.js](https://nextjs.org/) project bootstrapped with [`create-next-app`](https://github.com/vercel/next.js/tree/canary/packages/create-next-app).

It's currently hosted in [production](https://ent-rsvp-static-site.onrender.com/).

Run `npm run relay` after changing web operations or regenerating the backend
[GraphQL schema](../backend/src/graphql/generated/schema.gql). Relay reads that
file directly, so the server can stay offline.

Run `npm test` with Node 24 to check that Relay artifacts are current, type-check
the web forms against their generated inputs, and run the web tests.

Run `npm run dev` to start the React app.

Run `npm run build` to build the app and `npm start` to serve it with Next.
