import { DB } from "@snowtop/ent";
import { createApp } from "./app";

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
