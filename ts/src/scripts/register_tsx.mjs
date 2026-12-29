// Resolve tsx from Ent even when the app does not hoist it or run via npm.
import "tsx";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { projectLoader } = require("./project_loader");
projectLoader.preload = import.meta.url;
projectLoader.load = async (file) => {
  const namespace = await import(pathToFileURL(file).href);
  // A CommonJS TS module exports its default as exports.default.
  return namespace.default?.__esModule ? namespace.default : namespace;
};
