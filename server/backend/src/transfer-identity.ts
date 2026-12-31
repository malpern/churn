import { normalizeInfoHash, type QbittorrentTorrent as Torrent } from "./upstream/qbittorrent.js";

export function splitTags(tags: string | undefined): string[] {
  return (tags ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

const usableStates = new Set([
	"uploading", "stalledUP", "pausedUP", "stoppedUP", "queuedUP", "checkingUP", "forcedUP",
	"allocating", "downloading", "metaDL", "forcedMetaDL", "pausedDL", "stoppedDL", "queuedDL",
	"stalledDL", "checkingDL", "forcedDL", "checkingResumeData", "moving",
]);

export function transferId(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const id = normalizeInfoHash(value);
	return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) && !/^0+$/.test(id) ? id : undefined;
}

export function confirmedTransfer(torrent: Torrent): boolean {
	return usableStates.has(torrent.state ?? "") &&
		[torrent.hash, torrent.infohash_v1, torrent.infohash_v2].some(transferId);
}

export function queueEntries(value: unknown): Torrent[] {
	if (!Array.isArray(value)) return [];
	return value.filter(t => t && typeof t === "object" &&
		[t.hash, t.infohash_v1, t.infohash_v2, t.state, t.tags, t.name].every(field =>
			field == null || typeof field === "string"));
}

// Count even malformed ticket holders before decoding.
export function ticketCount(queue: unknown, ticket: string): number {
	if (!Array.isArray(queue)) return 0;
	return queue.filter(t => typeof t?.tags === "string" && splitTags(t.tags).includes(ticket)).length;
}

// Only explicit aliases disprove a match with a truncated v2 handle.
export function aliasConflict(row: Torrent, listing?: string): boolean {
	if (!listing) return false;
	const explicit = transferId(listing.length === 40 ? row.infohash_v1 : row.infohash_v2);
	if (explicit) return explicit !== listing;
	return listing.length === 40 && transferId(row.hash) === listing && !!transferId(row.infohash_v2);
}

export function identities(row: Torrent): string[] {
	return [row.hash, row.infohash_v1, row.infohash_v2].map(transferId).filter((id): id is string => !!id);
}

export function rawMatches(queue: unknown, hashes: string[]): unknown[] {
	if (!Array.isArray(queue)) return [];
	return queue.filter(t => [t?.hash, t?.infohash_v1, t?.infohash_v2].some(value =>
		typeof value === "string" && hashes.includes(transferId(value) ?? "")));
}

export function queueIndex(torrents:Torrent[]){
	const tickets = new Set<string>();
	const counts = new Map<string,number>();
	for (const row of torrents) {
		if (!row) continue;
		if (typeof row.tags === "string") for (const tag of splitTags(row.tags)) tickets.add(tag);
		for (const id of new Set(identities(row))) counts.set(id,(counts.get(id) ?? 0)+1);
	}
	return {counts,tickets};
}

export function listingId(value?: string): string | undefined {
	const normalized = normalizeInfoHash(value);
	return transferId(normalized) ?? magnetTopic("urn:btih:" + normalized);
}

export function magnetTopic(topic: string): string | undefined {
	if (/^urn:btmh:1220[0-9a-f]{64}$/i.test(topic)) return transferId(topic.slice(-64));
	if (!/^urn:btih:/i.test(topic)) return undefined;
	const digest = topic.slice(9);
	if (!/^[a-z2-7]{32}$/i.test(digest)) return digest.length === 40 ? transferId(digest) : undefined;
	// BTIH is 20 bytes.
	const bits = [...digest.toUpperCase()].map(c =>
		"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
	return transferId(bits.match(/.{8}/g)?.map(byte => parseInt(byte, 2).toString(16).padStart(2, "0")).join(""));
}
