// Magpie page plugin host entry (zero side-effects on import).
// Starts the local HTTP service only when Magpie invokes server(input, options).
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
let starting = null;

const plugin = {
  id: "magpie-page-team-pool",
  server: async (input, options) => {
    if (!starting) {
      const n = Number(options?.port);
      const port = Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
      starting = import(pathToFileURL(path.join(here, "lib", "server.mjs")).href)
        .then((m) =>
          m.startServer({
            port,
            configDir: input?.directory,
          })
        )
        .then((info) => ({ ok: true, port: info.port }))
        .catch((err) => {
          starting = null;
          console.error("[magpie-page-team-pool] server failed:", err?.message || err);
          throw err;
        });
    }
    return await starting;
  },
};

export default plugin;

// Allow standalone launch: `node index.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  plugin.server().catch((err) => {
    console.error(`[magpie-page-team-pool] failed to start: ${err?.message || err}`);
    process.exit(1);
  });
}
