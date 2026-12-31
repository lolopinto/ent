# Website

This website is built using [Docusaurus](https://docusaurus.io/).

## Installation

```console
npm ci
```

Use npm so the overrides in `package.json` apply. Docusaurus and
`html-webpack-plugin` still load `html-minifier-terser` through CommonJS.
`tools/html-minifier` adapts those calls to the ESM package `html-minifier`.
The build runs `npm test` to check both tools use the adapter and preserve
the expected HTML. Remove the override and adapter when both tools drop
`html-minifier-terser`.

## Local Development

```console
npm start
```

This command starts a local development server and opens up a browser window. Most changes are reflected live without having to restart the server.

## Build

```console
npm run build
```

This command generates static content into the `build` directory and can be served using any static contents hosting service.

## Deployment

```console
GIT_USER=<Your GitHub username> USE_SSH=true npm run deploy
```

If you are using GitHub pages for hosting, this command is a convenient way to build the website and push to the `gh-pages` branch.
