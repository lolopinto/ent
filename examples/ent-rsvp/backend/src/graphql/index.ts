import { config } from "dotenv";
import { DB, loadConfig } from "@snowtop/ent";
import { createApp } from "./app";

config();
loadConfig("ent.yml");

process.on("uncaughtException", (err) => {
  console.error("There was an uncaught error", err);
  process.exit(1); //mandatory (as per the Node.js docs)
});

const server = createApp().listen(process.env.PORT || 4000);

function handleShutdown(signal: string) {
  server.close(() => {
    console.log("signal", signal);
    DB.getInstance()
      .endPool()
      .then(() => {
        process.exit(0);
      });
  });
}
process.on("SIGTERM", handleShutdown);
process.on("SIGINT", handleShutdown);
process.on("SIGHUP", handleShutdown);

console.log("graphql");
