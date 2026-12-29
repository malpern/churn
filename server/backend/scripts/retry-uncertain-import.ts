// Run with the regular scanner stopped, against the same persistent state.
// Check the provider, queue and import history before requesting a retry.
// This prepares one transfer for the next scan. It never sends a command.
import { loadConfig } from "../src/config.js";
import { createDirectImporter } from "../src/direct-import.js";

const [flag, hash, media] = process.argv.slice(2);
if (flag !== "--verified-no-import" || !hash || !media || process.argv.length !== 5) {
  throw new Error("Usage: tsx scripts/retry-uncertain-import.ts --verified-no-import transfer-hash media-tag");
}
await createDirectImporter(loadConfig()).authorizeRetry(hash, media);
