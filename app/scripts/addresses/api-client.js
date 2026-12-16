import { AddressState } from './state.js';

// How long a source gets before the next one is asked too. Warm, the explorer answers in
// 0.1-1 s; cold, a busy address took api.ergoplatform 1-9 s.
const HEDGE_AFTER_MS = 1500;
// Per tx-list source. On the ERG/SigUSD pool (306k txs) api.ergoplatform took 29 s or 503'd
// after 30 s (2026-11-23), so a shorter cap turns slow into "no transactions".
const TX_FETCH_TIMEOUT_MS = 45000;
// Other address data fetches (mempool, balance, unspent boxes) abort after this to avoid hanging.
const DATA_FETCH_TIMEOUT_MS = 15000;
// api.ergoplatform's mempool-by-address took 6.8 s and 11.8 s on cold addresses (2026-10-28)
// while our node's answered in 0.65 s. See fetchMempool.
const MEMPOOL_EXTRA_WAIT_MS = 1500;
// Recent txs scanned for tokens this address minted into another address (findMintedTokenIds).
// One gateway request; older mints like that are not found. Lite scans up to 500.
const MINT_SCAN_TXS = 100;
// Indexed nodes behind our gateway: same /blockchain/balance as the explorer's balance/total
// (ERG, token ids, amounts and decimals matched on a 2,236-token address), and often faster when
// that is cold. Not node.sigmaspace.io directly: its index kept 193 spent boxes of one tx
// (height 1883676) as unspent, +1,419.7 ERG on 88dhgz…DBY. The gateway answers a balance only
// when two indexed nodes agree.
const INDEXED_NODE_HOST = 'https://chain.mewfinance.com/';
// The explorer API through our gateway, which moves on to another explorer when one fails
const GATEWAY_EXPLORER_HOST = INDEXED_NODE_HOST + 'explorer/api/v1/';
// sigmaspace is shutting down: asked last, so once it is gone it costs nothing (see fetchFirst)
const SIGMASPACE_EXPLORER_HOST = 'https://api.sigmaspace.io/api/v1/';

/**
 * Fetch with an abort-based timeout that also covers reading the response body, so a host
 * that hangs (no response, or headers-then-stall) rejects instead of waiting forever.
 */
async function fetchWithTimeout(url, timeoutMs, readBody, init) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const response = await fetch(url, Object.assign({}, init, { signal: controller.signal }));
		return await readBody(response);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Ask the sources in order, the next one also when nothing has answered after HEDGE_AFTER_MS
 * or as soon as every source asked so far has failed. The first good answer wins and the others
 * are aborted. A slow source is not cancelled to make room for the next: it may still be first.
 * Each source is { url, init, read }; `read` returns the data or throws on a bad answer.
 */
function fetchFirst(sources, timeoutMs) {
	return new Promise((resolve, reject) => {
		const controllers = [];
		let started = 0;
		let failed = 0;
		let done = false;
		let hedgeTimer;

		const finish = () => {
			done = true;
			clearTimeout(hedgeTimer);
			controllers.forEach(controller => controller.abort());
		};

		const startNext = () => {
			if (done || started >= sources.length) return;

			const source = sources[started++];
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			controllers.push(controller);

			clearTimeout(hedgeTimer);
			hedgeTimer = setTimeout(startNext, HEDGE_AFTER_MS);

			fetch(source.url, Object.assign({}, source.init, { signal: controller.signal }))
				.then(source.read)
				.then(data => {
					if (done) return;
					finish();
					resolve(data);
				}, error => {
					if (done) return;
					console.warn('Address data source failed: ' + source.url, error);
					if (++failed === sources.length) {
						finish();
						reject(error);
					} else {
						startNext();
					}
				})
				.finally(() => clearTimeout(timer));
		};

		startNext();
	});
}

async function readItemsBigJson(response) {
	if (!response.ok) throw new Error('HTTP ' + response.status);
	const buffer = new TextDecoder('utf-8').decode(await response.arrayBuffer());
	const data = JSONbig.parse(buffer);
	// an explorer can answer HTTP 200 with an error body
	if (!data || !Array.isArray(data.items)) throw new Error('No items in answer');
	return data;
}

// An indexed node's page of txs ({ items, total }, newest first with sortDirection=desc)
async function readNodeTxs(response) {
	const data = await readItemsBigJson(response);
	return { items: await nodeTxsToExplorer(data.items), total: Number(data.total) };
}

async function readBalance(response) {
	if (!response.ok) throw new Error('HTTP ' + response.status);
	const data = await response.json();
	if (!data || !data.confirmed || !Array.isArray(data.confirmed.tokens)) throw new Error('No balance in answer');
	return data;
}

/**
 * API client for address page data fetching
 * Wraps jQuery $.get/$.ajax and fetch calls for cleaner API
 */
/**
 * Put each box's real address on it. The explorer API files ErgoTrees it cannot parse
 * (ErgoTree v3, e.g. Lithos orders and pools) under the burn address 4MQyMKvMbnCJG3aJ,
 * so without this they would match that address's book entry and lose their template label.
 */
function withRealAddresses(data) {
	if (data && Array.isArray(data.items)) {
		for (const tx of data.items) {
			for (const box of [...(tx.inputs || []), ...(tx.outputs || [])]) {
				box.address = getBoxAddress(box);
			}
		}
	}

	return data;
}

/**
 * Newest first, also inside a block. The explorer API sorts by timestamp only, so the txs of one
 * block came back in any order (positions 20, 22, 26, 27, 23 at height 1939020) and the latest tx
 * of an address was not on top. The indexed nodes already answer in this order.
 */
function newestFirst(data) {
	if (data && Array.isArray(data.items)) {
		data.items.sort((a, b) =>
			(Number(b.inclusionHeight) || 0) - (Number(a.inclusionHeight) || 0)
			|| (Number(b.index) || 0) - (Number(a.index) || 0));
	}

	return data;
}

export const ApiClient = {
	// First-load requests started by prefetch(), by request key. Each is handed out once;
	// later calls (the 60s refresh, paging) fetch fresh.
	_prefetched: new Map(),

	/**
	 * Start the first load's chain requests now. They need none of the scam list, token icons
	 * or prices, only the rendering does, and used to wait 1.2-1.6 s behind those.
	 */
	prefetch({ mempool }) {
		const requests = [
			['summary', this._fetchAddressSummary()],
			['transactions', this._fetchTransactionsData()],
			[this._unspentBoxesKey(AddressState.unspentBoxesOffset, AddressState.unspentBoxesPageSize),
				this._fetchUnspentBoxes(AddressState.unspentBoxesOffset, AddressState.unspentBoxesPageSize)]
		];
		if (mempool) {
			requests.push(['mempool', this._fetchMempoolData()]);
		}

		requests.forEach(([key, promise]) => {
			// The consumer handles a failure; this only keeps it from being reported as unhandled meanwhile.
			promise.catch(() => {});
			this._prefetched.set(key, promise);
		});
	},

	_takePrefetched(key) {
		const promise = this._prefetched.get(key);
		this._prefetched.delete(key);
		return promise;
	},

	/**
	 * Fetch scam token list
	 */
	getScamList() {
		return new Promise((resolve, reject) => {
			$.get(ERGEXPLORER_API_HOST + 'tokens/getScam',
				(data) => resolve(data.items.map(t => t.tokenId))
			).fail(() => reject(new Error('Failed to fetch scam list')));
		});
	},

	/**
	 * Tokens the API files under this address: the address their minting box went to.
	 * onlyNft never filters there (see tokens/byIssuedAddress.php), so plain tokens come too.
	 */
	getIssuedTokens() {
		return new Promise((resolve, reject) => {
			$.get(ERGEXPLORER_API_HOST + 'tokens/byIssuedAddress', { onlyNft: true, address: AddressState.walletAddress },
				(data) => resolve((data && Array.isArray(data.items)) ? data.items : [])
			).fail(() => reject(new Error('Failed to fetch issued tokens')));
		});
	},

	/**
	 * The API's data for these token ids
	 */
	getTokensById(tokenIds) {
		return new Promise((resolve, reject) => {
			$.post(ERGEXPLORER_API_HOST + 'tokens/byId', { onlyNft: false, ids: tokenIds },
				(data) => resolve((data && Array.isArray(data.items)) ? data.items : [])
			).fail(() => reject(new Error('Failed to fetch tokens')));
		});
	},

	/**
	 * Tokens minted in this address's last MINT_SCAN_TXS txs: a tx whose first input is this
	 * address's box mints the token with that box's id (EIP-4), wherever the token goes. Lite
	 * counts issued assets this way; the API files a token under the address that received it,
	 * so one minted straight into another wallet (a Lithos pool's provision NFT) was missing.
	 */
	async findMintedTokenIds() {
		if (networkType === 'testnet') return [];

		const address = AddressState.walletAddress;
		const page = await fetchWithTimeout(
			INDEXED_NODE_HOST + 'blockchain/transaction/byAddress?offset=0&limit=' + MINT_SCAN_TXS + '&sortDirection=desc',
			DATA_FETCH_TIMEOUT_MS,
			readItemsBigJson,
			// text/plain keeps it a simple request: no CORS preflight
			{ method: 'POST', body: address, headers: { 'Content-Type': 'text/plain' } }
		);

		const ids = [];
		for (const tx of page.items) {
			const first = tx.inputs && tx.inputs[0];
			if (!first || getBoxAddress(first) !== address) continue;

			for (const output of tx.outputs || []) {
				for (const asset of output.assets || []) {
					if (asset.tokenId === first.boxId && !ids.includes(asset.tokenId)) {
						ids.push(asset.tokenId);
					}
				}
			}
		}

		return ids;
	},

	/**
	 * Fetch verified address book details for the current address
	 */
	getAddressInfo() {
		return new Promise((resolve, reject) => {
			$.get(ERGEXPLORER_API_HOST + 'addressbook/getAddressInfo?address=' + AddressState.walletAddress,
				(data) => resolve(data)
			).fail(() => reject(new Error('Failed to fetch address details')));
		});
	},

	/**
	 * Get balance/summary URL
	 */
	getTxsUrl() {
		let url = API_HOST_2 + 'addresses/' + AddressState.walletAddress + '/balance/total';
		if (networkType === 'testnet') {
			url = API_HOST + 'api/v1/addresses/' + AddressState.walletAddress + '/balance/total';
		}
		return url;
	},

	/**
	 * Unspent boxes page URLs, in the order they are asked (see fetchFirst): the explorer through
	 * our gateway, api.ergoplatform directly in case the gateway is down, then sigmaspace. The
	 * indexed nodes are not asked: their list has no total to page by.
	 */
	getUnspentBoxesDataUrls(boxOffset = 0, limit = AddressState.unspentBoxesPageSize) {
		const path = 'boxes/unspent/byAddress/' + AddressState.walletAddress + '?offset=' + boxOffset + '&limit=' + limit;

		if (networkType === 'testnet') {
			return [API_HOST + 'api/v1/' + path];
		}

		return [GATEWAY_EXPLORER_HOST + path, API_HOST_2 + path, SIGMASPACE_EXPLORER_HOST + path];
	},

	/**
	 * Transactions page sources, in the order they are asked (see fetchFirst): the explorer
	 * through our gateway, the indexed nodes (2-3 s on the ERG/SigUSD pool, where the explorer
	 * took 29 s or failed), api.ergoplatform directly in case the gateway is down, then sigmaspace.
	 */
	_txsSources() {
		const path = 'addresses/' + AddressState.walletAddress + '/transactions?offset=' + offset + '&limit=' + ITEMS_PER_PAGE;

		if (networkType === 'testnet') {
			return [{ url: API_HOST + 'api/v1/' + path, read: readItemsBigJson }];
		}

		return [
			{ url: GATEWAY_EXPLORER_HOST + path, read: readItemsBigJson },
			{
				url: INDEXED_NODE_HOST + 'blockchain/transaction/byAddress?offset=' + offset + '&limit=' + ITEMS_PER_PAGE + '&sortDirection=desc',
				// text/plain keeps it a simple request: no CORS preflight
				init: { method: 'POST', body: AddressState.walletAddress, headers: { 'Content-Type': 'text/plain' } },
				read: readNodeTxs
			},
			{ url: API_HOST_2 + path, read: readItemsBigJson },
			{ url: SIGMASPACE_EXPLORER_HOST + path, read: readItemsBigJson }
		];
	},

	/**
	 * Get mempool URL
	 */
	getMempoolUrl() {
		let url = API_HOST_2 + 'mempool/transactions/byAddress/' + AddressState.walletAddress;
		if (networkType === 'testnet') {
			url = API_HOST_2 + 'api/v1/mempool/transactions/byAddress/' + AddressState.walletAddress;
		}
		return url;
	},

	/**
	 * Our node's pending txs for this address (see mergeMempoolItems in main.js)
	 */
	getOwnMempoolUrl() {
		if (!MEMPOOL_API_HOST) return null;
		return MEMPOOL_API_HOST + 'transactions/byAddress/' + AddressState.walletAddress;
	},

	/**
	 * Fetch pending txs from every mempool source and merge them.
	 * Rejects only if all sources fail.
	 */
	async fetchMempool() {
		const ownUrl = this.getOwnMempoolUrl();
		const urls = [ownUrl, this.getMempoolUrl()].filter(Boolean);

		const requests = urls.map(url =>
			fetchWithTimeout(url, DATA_FETCH_TIMEOUT_MS, async (response) => {
				if (!response.ok) throw new Error('Mempool fetch failed: ' + url);
				const arrayBuffer = await response.arrayBuffer();
				const buffer = new TextDecoder('utf-8').decode(arrayBuffer);
				return JSONbig.parse(buffer);
			})
		);

		// The transactions list waits for this. Once our node has answered, the explorer gets
		// MEMPOOL_EXTRA_WAIT_MS more; a later answer is left to the 60s refresh. If our node
		// failed, the explorer keeps its full timeout.
		const ownAnswered = ownUrl ? requests[0].then(() => true, () => false) : null;
		const bounded = requests.map((request, i) => {
			if (!ownAnswered || i === 0) return request;
			const cutOff = ownAnswered.then(ok => ok
				? new Promise((resolve, reject) => setTimeout(() => reject(new Error('Mempool source too slow: ' + urls[i])), MEMPOOL_EXTRA_WAIT_MS))
				: new Promise(() => {}));
			return Promise.race([request, cutOff]);
		});

		const results = await Promise.allSettled(bounded);

		const pages = results.map(result =>
			result.status === 'fulfilled' && result.value && Array.isArray(result.value.items) ? result.value : null);
		const answered = pages.filter(Boolean);

		if (answered.length === 0) {
			throw new Error('Mempool fetch failed');
		}

		const data = mergeMempoolItems(answered.map(page => page.items));

		// For pending-tracker.js: every tx a source lists (the merge keeps one side of a double-spend),
		data.ids = new Set(answered.flatMap(page => page.items.map(tx => tx.id)));
		// what our node holds (null on testnet or when it failed to answer),
		data.ownIds = ownUrl && pages[0] ? new Set(pages[0].items.map(tx => tx.id)) : null;
		// and whether that is everything: a failed source, a paged list, or the explorer's
		// `items: []` with `total > 0` would hide txs that are still pending.
		data.complete = answered.length === urls.length && answered.every(page => page.items.length >= Number(page.total || 0));

		return data;
	},

	/**
	 * Fetch mempool data
	 */
	async getMempoolData() {
		return this._takePrefetched('mempool') || this._fetchMempoolData();
	},

	async _fetchMempoolData() {
		let data;

		try {
			data = await this.fetchMempool();
		} catch (error) {
			// Don't let a mempool outage hide the confirmed history.
			console.error('Mempool fetch failed:', error);
			data = { items: [], total: 0 };
		}

		AddressState.mempoolData = withRealAddresses(data);

		return data;
	},

	/**
	 * A tx as an indexer has it once it is in a block, or null while no indexer knows it
	 * (still pending, its block not indexed yet, or dropped).
	 */
	async getConfirmedTransaction(txId) {
		const urls = networkType === 'testnet'
			? [API_HOST + 'api/v1/transactions/' + txId]
			: [API_HOST_2 + 'transactions/' + txId, INDEXED_NODE_HOST + 'blockchain/transaction/byId/' + txId];

		const results = await Promise.allSettled(urls.map(url =>
			fetchWithTimeout(url, DATA_FETCH_TIMEOUT_MS, async (response) => {
				return response.ok ? response.json() : null;
			})
		));

		// The node's copy has only id, blockId and inclusionHeight in common with the explorer's,
		// which is all the tracker reads. The id check guards against an error body with HTTP 200.
		const found = results.find(result => result.status === 'fulfilled' && result.value &&
			result.value.id === txId && result.value.blockId);

		return found ? found.value : null;
	},

	/**
	 * Fetch a page of the address's transactions from whichever source answers first (see
	 * _txsSources and fetchFirst).
	 */
	async getTransactionsData() {
		return this._takePrefetched('transactions') || this._fetchTransactionsData();
	},

	async _fetchTransactionsData() {
		try {
			const data = await fetchFirst(this._txsSources(), TX_FETCH_TIMEOUT_MS);

			AddressState.transactionsData = withRealAddresses(newestFirst(data));

			return data;
		} catch (error) {
			console.error('Transactions fetch failed:', error);
			throw error;
		}
	},

	/**
	 * Fetch balance summary: the explorer first, an indexed node too if the explorer is slow
	 * or fails (fetchFirst). Both answer { confirmed: { nanoErgs, tokens }, unconfirmed }.
	 */
	async getAddressSummary() {
		return this._takePrefetched('summary') || this._fetchAddressSummary();
	},

	/**
	 * After a watched tx confirms: the balance from whichever source has it differing from
	 * `staleKey` (balanceKey of the balance shown before), or the stale one if none has it yet.
	 * Every source is asked, since the first to answer can be the one whose index trails.
	 */
	async getChangedAddressSummary(staleKey) {
		const results = await Promise.allSettled(this._addressSummarySources().map(source =>
			fetchWithTimeout(source.url, DATA_FETCH_TIMEOUT_MS, source.read, source.init)
		));
		const answers = results.filter(result => result.status === 'fulfilled').map(result => result.value);

		if (answers.length === 0) {
			throw new Error('Balance fetch failed');
		}

		return answers.find(data => this.balanceKey(data) !== staleKey) || answers[0];
	},

	/**
	 * ERG and token amounts of a balance answer, as one comparable string
	 */
	balanceKey(data) {
		const tokens = data.confirmed.tokens
			.map(token => token.tokenId + ':' + token.amount)
			.sort();

		return [String(data.confirmed.nanoErgs)].concat(tokens).join(',');
	},

	_addressSummarySources() {
		const sources = [{ url: this.getTxsUrl(), read: readBalance }];

		if (networkType !== 'testnet') {
			sources.push({
				url: INDEXED_NODE_HOST + 'blockchain/balance',
				// text/plain keeps it a simple request: no CORS preflight
				init: { method: 'POST', body: AddressState.walletAddress, headers: { 'Content-Type': 'text/plain' } },
				read: readBalance
			});
		}

		return sources;
	},

	async _fetchAddressSummary() {
		try {
			return await fetchFirst(this._addressSummarySources(), DATA_FETCH_TIMEOUT_MS);
		} catch (error) {
			console.error('Balance fetch failed:', error);
			throw error;
		}
	},

	/**
	 * Fetch cached LP pool values
	 */
	async getLpPools(tokenIds) {
		const ids = [...new Set((tokenIds || []).filter(Boolean))];
		const batchSize = 40;
		const batches = [];

		for (let i = 0; i < ids.length; i += batchSize) {
			batches.push(ids.slice(i, i + batchSize));
		}

		const responses = await Promise.all(batches.map(async batch => {
			const response = await fetch(ERGEXPLORER_API_HOST + 'tokens/getLpPools?ids=' + encodeURIComponent(batch.join(',')));
			if (!response.ok) throw new Error('LP pools fetch failed');
			return response.json();
		}));

		return responses.reduce((merged, response) => {
			const items = response && response.items ? response.items : {};
			merged.items = Object.assign(merged.items, items);
			merged.total += Object.keys(items).length;
			return merged;
		}, { items: {}, total: 0 });
	},

	/**
	 * Fetch unspent boxes
	 */
	async getUnspentBoxes(boxOffset = AddressState.unspentBoxesOffset, limit = AddressState.unspentBoxesPageSize) {
		return this._takePrefetched(this._unspentBoxesKey(boxOffset, limit)) || this._fetchUnspentBoxes(boxOffset, limit);
	},

	_unspentBoxesKey(boxOffset, limit) {
		return 'unspentBoxes:' + boxOffset + ':' + limit;
	},

	// Index into getUnspentBoxesDataUrls() of the source that answered last, asked first next time.
	// The two list boxes in different orders, so pages from mixed sources would repeat or skip boxes.
	_unspentBoxesSource: 0,

	async _fetchUnspentBoxes(boxOffset, limit) {
		try {
			const urls = this.getUnspentBoxesDataUrls(boxOffset, limit);
			const sources = urls.map((url, index) => ({
				url,
				read: async (response) => {
					if (!response.ok) throw new Error('HTTP ' + response.status);
					const data = await response.json();
					// an explorer can answer HTTP 200 with an error body
					if (!data || !Array.isArray(data.items)) throw new Error('No items in answer');
					return { index, data };
				}
			}));
			const preferred = Math.min(this._unspentBoxesSource, sources.length - 1);
			sources.unshift(sources.splice(preferred, 1)[0]);

			const answer = await fetchFirst(sources, DATA_FETCH_TIMEOUT_MS);
			this._unspentBoxesSource = answer.index;
			return answer.data;
		} catch (error) {
			console.error('Unspent boxes fetch failed:', error);
			throw error;
		}
	},

	/**
	 * Fetch Ergopad vesting data
	 */
	getErgopadVesting() {
		return new Promise((resolve, reject) => {
			$.ajax({
				type: 'POST',
				url: 'https://api.ergopad.io/vesting/v2/',
				data: JSON.stringify({ addresses: [AddressState.walletAddress] }),
				contentType: 'application/json; charset=utf-8',
				dataType: 'json',
				success: (data) => resolve(data),
				error: () => reject(new Error('Ergopad vesting fetch failed'))
			});
		});
	},

	/**
	 * Fetch Ergopad staking data
	 */
	getErgopadStaking() {
		return new Promise((resolve, reject) => {
			$.ajax({
				type: 'POST',
				url: 'https://api.ergopad.io/staking/staked-all/',
				data: JSON.stringify({ addresses: [AddressState.walletAddress] }),
				contentType: 'application/json; charset=utf-8',
				dataType: 'json',
				success: (data) => resolve(data),
				error: () => reject(new Error('Ergopad staking fetch failed'))
			});
		});
	}
};
