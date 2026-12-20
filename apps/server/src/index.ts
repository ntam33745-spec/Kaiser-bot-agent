/**
 * KAISER Render entrypoint.
 * Starts the unified HTTP server (Web Setup Studio + REST API + Telegram Webhook).
 */

import { createKaiserServer } from "./app.ts";

const port = Number(process.env.PORT ?? 3000);
const instance = await createKaiserServer({ env: process.env });
const boundPort = await instance.start(port);
console.log(
  `KAISER server listening on http://0.0.0.0:${boundPort} (persistence=${instance.store.mode})`,
);

const shutdown = async () => {
  await instance.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
