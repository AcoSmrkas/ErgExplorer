/**
 * The first page's transactions, put together from the mempool and the history so that nothing goes
 * missing in between. The two come from different servers: a tx leaves the mempool as soon as it is in a
 * block, while the index behind the history can take a while longer to list it, and the next answer can
 * come from an index that is further behind. So what the page showed stays until something replaces it.
 */

// A tx in no mempool any more and in no indexed block stays pending this long, then it counts as dropped.
// Usually an index has a new block within seconds, at times after more than a minute (2026-12-31).
export const PENDING_GRACE_MS = 3 * 60 * 1000;
// A tx known to be in a block stays this long while the history doesn't list it. After that the index
// isn't behind: the block was replaced by another one.
export const CONFIRMED_GRACE_MS = 10 * 60 * 1000;
// Txs looked up by id per update. A wallet has a few; a busy contract's leave the mempool by the hundred.
export const MAX_LOOKUPS = 10;

/**
 * Newest first, also inside a block
 */
export function compareNewestFirst(a, b) {
	return (Number(b.inclusionHeight) || 0) - (Number(a.inclusionHeight) || 0)
		|| (Number(b.index) || 0) - (Number(a.index) || 0);
}

function inputIds(tx) {
	return (tx.inputs || []).map(input => input.boxId || input.id);
}

function byId(txs) {
	return new Map(txs.map(tx => [tx.id, tx]));
}

export function createTxList() {
	// What the page shows now, by tx id
	let pending = new Map();
	let confirmed = new Map();
	// Txs found in a block by their own lookup: tx id -> { blockId, inclusionHeight, timestamp, index }
	const blocks = new Map();
	// Since when a tx is missing where it belongs: a pending one in the mempool, a confirmed one in the history
	const missingSince = new Map();

	const isMissingFor = (id, ms, now) => {
		if (!missingSince.has(id)) missingSince.set(id, now);
		return now - missingSince.get(id) >= ms;
	};

	const setInBlock = ({ id, blockId, inclusionHeight, timestamp, index }) => {
		blocks.set(id, { blockId, inclusionHeight, timestamp, index });
	};

	return {
		setInBlock,

		/**
		 * The rows to show for these two answers: { pending, confirmed, total }. `findInBlock` looks a tx
		 * up by its id: the tx with its block, or null.
		 */
		async update({ mempool, history, historyTotal, pageSize, now, findInBlock }) {
			const listed = byId(history);
			const waiting = byId(mempool);
			const isInBlock = id => listed.has(id) || blocks.has(id) || confirmed.has(id);
			// Where the page ends, if there are more
			const last = history.length >= pageSize ? history[history.length - 1] : null;
			const [newestShown] = confirmed.values();

			// Even the last row is newer than all before: what left the mempool is further down the list
			if (last && newestShown && compareNewestFirst(last, newestShown) < 0) {
				pending.clear();
				confirmed.clear();
			}

			const unexplained = [...pending.keys()].filter(id => !waiting.has(id) && !isInBlock(id));

			await Promise.all(unexplained.slice(0, MAX_LOOKUPS).map(async id => {
				const found = await findInBlock(id).catch(() => null);
				if (found) setInBlock(found);
			}));

			for (const [id, tx] of pending) {
				if (blocks.has(id) && !confirmed.has(id)) {
					confirmed.set(id, Object.assign({}, tx, blocks.get(id)));
					missingSince.delete(id);
				}
			}
			history.forEach(tx => missingSince.delete(tx.id));

			const notListed = [...confirmed.values()].filter(tx => {
				if (listed.has(tx.id)) return false;
				// Older than the last row: pushed to the next page
				if (last && compareNewestFirst(tx, last) > 0) return false;
				if (!isMissingFor(tx.id, CONFIRMED_GRACE_MS, now)) return true;

				blocks.delete(tx.id);
				confirmed.delete(tx.id);
				missingSince.delete(tx.id);
				return false;
			});
			const inBlocks = [...history, ...notListed].sort(compareNewestFirst);

			const inMempool = mempool.filter(tx => !isInBlock(tx.id));
			inMempool.forEach(tx => missingSince.delete(tx.id));

			// Gone from the mempool: replaced if another tx spends one of its boxes
			const spent = new Set([...inMempool, ...inBlocks].flatMap(inputIds));
			const left = [...pending.values()].filter(tx =>
				!waiting.has(tx.id) && !isInBlock(tx.id)
				&& !isMissingFor(tx.id, PENDING_GRACE_MS, now) && !inputIds(tx).some(id => spent.has(id)));

			const stillPending = [...inMempool, ...left]
				.sort((a, b) => (b.creationTimestamp || 0) - (a.creationTimestamp || 0));

			pending = byId(stillPending);
			confirmed = byId(inBlocks);

			return { pending: stillPending, confirmed: inBlocks, total: stillPending.length + historyTotal + notListed.length };
		}
	};
}
