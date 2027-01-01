import app from "./app";
import { PORT } from "./core/config";
import { Logger } from "./core/logger";
import { deno } from "./core/runtime";

if (deno) deno.serve({ port: PORT }, app.fetch);
else app.listen({ port: PORT, hostname: "0.0.0.0" });
Logger.info(`Started at http://0.0.0.0:${PORT}`);
