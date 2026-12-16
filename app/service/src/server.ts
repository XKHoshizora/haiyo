import { config as loadDotenv } from "dotenv";
import { buildApp } from "./app.ts";
import { startReading } from "./attachments/reading/gate.ts";
import { loadConfig } from "./config.ts";
import { exitOnUncaught } from "./log-errors.ts";

// An error nothing catches is written as the log writes one (log-errors.ts): never a database error's row.
exitOnUncaught();
loadDotenv({ quiet: true });
const config = loadConfig();
const app = await buildApp({ config });

const shutdown = async (): Promise<void> => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: config.port, host: config.host });
// Reading Word, Excel, PowerPoint and old encodings turns on only if the start-up check passes (attachments/reading/gate.ts); not
// awaited — the service answers meanwhile, with reading off.
void startReading({ log: app.log });
