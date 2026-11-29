import { createCollaborationServer } from "./index.js";
import { attachRealtime } from "./realtime.js";
import {
  InMemorySessionRepository,
  InMemoryDocumentRepository
} from "../../../packages/persistence/src/index.js";

const port = Number.parseInt(process.env.PORT ?? "4317", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

// Local bootstrap only: replace both in-memory adapters with PostgreSQL-backed
// repositories in a deployment composition root.
const repository = new InMemorySessionRepository();
const documentRepository = new InMemoryDocumentRepository();
const server = createCollaborationServer({ repository });
const realtime = attachRealtime(server, { repository, documentRepository });

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`Collaboration Platform local server listening on http://127.0.0.1:${port}\n`);
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  realtime.close();
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
