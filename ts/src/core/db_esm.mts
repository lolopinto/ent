// Node binds a CommonJS default import to the entire exports object. Forward
// the same DB class that CommonJS consumers get from require(...).default.
export * from "./db.js";
export { DB as default } from "../index.js";
