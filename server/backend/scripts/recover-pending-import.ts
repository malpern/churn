// Run from server/backend only with independently verified provider and library
// metadata. Use "-" for no owner or coverage tag. Never infer a hash from a title.
import { loadConfig } from "../src/config.js";
import { recoverPendingImport } from "../src/direct-grab.js";
import { createQbittorrentClient } from "../src/upstream/qbittorrent.js";

const [flag, hash, media, owner, coverage] = process.argv.slice(2);
if (flag !== "--authorize" || !hash || !media || !owner || !coverage || process.argv.length !== 7) {
  throw new Error("Usage: tsx scripts/recover-pending-import.ts --authorize provider-hash media-tag owner-tag coverage-tag");
}
const config = loadConfig();
await recoverPendingImport(createQbittorrentClient(config.qbittorrent, config.requestTimeoutMs),
  { hash, media, owner, coverage }, config.stateDir);
