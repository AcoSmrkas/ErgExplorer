/**
 * Main entry point for refactored addresses.js
 * This file orchestrates initialization and data loading
 */

import { AddressState } from './state.js';
import { ApiClient } from './api-client.js?v=62';
import { BalanceSummary } from './balance-summary.js?v=79';
import { AddressDetails } from './address-details.js?v=73';
import { TransactionFormatter } from './transaction-formatter.js?v=93';
import { UIControllers } from './ui-controllers.js?v=65';
import { PendingTracker } from './pending-tracker.js?v=13';
import { NftManager } from './nft-manager.js?v=1';
import { MiningPanel } from './mining.js?v=1';
import { StorageRentNotice } from './storage-rent.js?v=1';
import { getTxType, isWalletAddress, getTxInOutType, analyzeTransfers } from './transaction-analyzer.js?v=13';

/**
 * Friendly addressbook URLs, e.g. /addresses/FAKU-Treasury -> the real address.
 * A slug is built from an addressbook entry's name + urltype:
 *   { name: 'FAKU', urltype: 'Treasury' } -> 'faku-treasury'
 *   { name: 'Mew Finance', urltype: 'Treasury' } -> 'mew-finance-treasury'
 */
function isErgoAddress(value) {
	// Real Ergo addresses are Base58 and at least ~40 chars; slugs are short and/or contain '-'.
	return /^[1-9A-HJ-NP-Za-km-z]{40,}$/.test(value);
}

function slugifyAddressbookName(value) {
	return String(value || '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

async function resolveAddressbookSlug(slug) {
	// Decode first so a literal/encoded space (e.g. "Mew Finance-Treasury" -> "Mew%20Finance-Treasury")
	// slugifies the same as the hyphenated form "Mew-Finance-Treasury".
	let decoded = slug;
	try { decoded = decodeURIComponent(slug); } catch (e) { /* malformed escape: use raw */ }

	const target = slugifyAddressbookName(decoded);
	if (target === '') return null;

	const url = ERGEXPLORER_API_HOST + 'addressbook/getAddresses?offset=0&limit=1000&type=&order=&query=&testnet=' + (networkType === 'testnet' ? '1' : '0');

	try {
		const response = await fetch(url);
		if (!response.ok) return null;

		const data = await response.json();
		const items = (data && data.items) || [];
		const match = items.find(item => slugifyAddressbookName((item.name || '') + ' ' + (item.urltype || '')) === target);

		return match ? match.address : null;
	} catch (error) {
		console.warn('Failed to resolve addressbook slug:', error);
		return null;
	}
}

const ADDRESS_SECTION_TABS = {
	ownedNfts: {
		tab: '#ownedNftsTab',
		holder: '#nftsHolder',
		panel: '#nftsShowAll',
		countSelector: '#ownedNftsTab .address-section-tab-count'
	},
	issuedAssets: {
		tab: '#issuedAssetsTab',
		holder: '#issuedNftsHolder',
		panel: '#nftsShowIssued',
		countSelector: '#issuedAssetsTab .address-section-tab-count'
	},
	unspentBoxes: {
		tab: '#unspentBoxesTab',
		holder: '#unspentBoxesSection',
		panel: '#unspentBoxesHolder',
		countSelector: '#unspentBoxesTab .address-section-tab-count'
	},
	mining: {
		tab: '#miningTab',
		holder: '#miningSection',
		panel: '#miningHolder',
		countSelector: '#miningTab .address-section-tab-count'
	}
};
let activeAddressSectionTab = null;

// Initialize on document ready
$(async function() {
	const addressFromUrl = getWalletAddressFromUrl();
	BalanceSummary.showLoading();

	// Friendly addressbook URLs (e.g. /addresses/FAKU-Treasury): resolve the slug to the
	// real address but keep the friendly URL in the bar. Normal addresses skip this, so
	// no extra request is made for them.
	let walletAddress = addressFromUrl;
	if (addressFromUrl && !isErgoAddress(addressFromUrl)) {
		const resolved = await resolveAddressbookSlug(addressFromUrl);
		if (resolved) {
			walletAddress = resolved;
		}
	}

	AddressState.walletAddress = walletAddress;
	setDocumentTitle(AddressState.walletAddress);
	PendingTracker.init({
		refresh: (confirmed) => {
			// The balance indexers can lag the confirmation: keep re-reading it until it changes.
			if (confirmed) BalanceSummary.expectBalanceChange();
			refreshData();
		}
	});
	watchScrollingLists();
	window.loadPageAtOffset = showTxPage;
	initializeAddressPage();
});

// Token lists, NFT grids and many-token Value cells scroll inside a fixed height: fade their edges while they overflow
function watchScrollingLists() {
	watchScrollFade(document.getElementById('financialTokens'));
	watchScrollFade(document.getElementById('otherTokens'));
	document.querySelectorAll('#nftsHolder [id$="ContentHolder"], #issuedNftsHolder [id$="ContentHolder"]').forEach(holder => watchScrollFade(holder));
	watchScrollFade(document.getElementById('transactionsTableBody'), '.tx-value');
}

/**
 * Initialize the address page
 */
async function initializeAddressPage() {
	ApiClient.prefetch({ mempool: isFirstPage() });

	// The scam list, token icons and prices are only needed to render, so they load in
	// parallel and the page renders once all three have answered or failed.
	let initRequestsLeft = 3;
	const onInitRequestDone = () => {
		if (--initRequestsLeft === 0) onInitRequestsFinished();
	};

	ApiClient.getScamList()
		.then(scamList => { AddressState.scamList = scamList; })
		.catch(error => console.warn('Failed to load scam list:', error))
		.finally(onInitRequestDone);

	if (typeof getTokenIcons === 'function') {
		getTokenIcons(onInitRequestDone);
	} else {
		console.warn('getTokenIcons function not found');
		onInitRequestDone();
	}

	if (typeof getPrices === 'function') {
		getPrices(onInitRequestDone);
	} else {
		console.warn('getPrices function not found');
		onInitRequestDone();
	}

	loadIssuedAssets().catch(error => console.warn('Issued assets unavailable:', error));

	// Rewards unlock a day after their block, so the tab loads once and the 60s refresh leaves it alone.
	MiningPanel.load(AddressState.walletAddress)
		.then(count => setAddressSectionTabAvailable('mining', count))
		.catch(error => console.warn('Mining tab unavailable:', error));

	// Loads once, like the Mining tab: a consolidation shows up after a reload.
	StorageRentNotice.load(AddressState.walletAddress)
		.catch(error => console.warn('Storage rent notice unavailable:', error));
}

/**
 * Issued Assets: the API's list, plus tokens minted from this address's box in its recent txs
 * that the API files under the address that received them (findMintedTokenIds). Shown once,
 * when both have answered or failed.
 */
async function loadIssuedAssets() {
	const [listed, minted] = await Promise.allSettled([
		ApiClient.getIssuedTokens(),
		ApiClient.findMintedTokenIds()
	]);
	if (listed.status === 'rejected') console.warn(listed.reason);
	if (minted.status === 'rejected') console.warn(minted.reason);

	const items = listed.status === 'fulfilled' ? listed.value : [];
	const known = new Set(items.map(token => token.id));
	const missing = minted.status === 'fulfilled' ? minted.value.filter(id => !known.has(id)) : [];

	if (missing.length > 0) {
		try {
			items.push(...await ApiClient.getTokensById(missing));
		} catch (error) {
			console.warn(error);
		}
	}

	if (items.length === 0 || typeof processNftData !== 'function') return;

	onGotIssuedNftInfo(items.reverse().map(processNftData), null);
}

/**
 * Called once the init requests have all answered or failed, and on every refresh.
 * A failed icon lookup no longer stops the page: it renders with the built-in icons.
 */
function onInitRequestsFinished() {
	printAddressSummary();
	printTransactions();
	printUnspentBoxes();

	if (AddressState.rfT) {
		clearTimeout(AddressState.rfT);
		AddressState.rfT = null;
	}

	AddressState.rfT = setTimeout(refreshData, AddressState.rfTimeout);
}

/**
 * Print address summary
 */
async function printAddressSummary() {
	try {
		await BalanceSummary.printAddressSummary();
	} catch (error) {
		console.error('Failed to print address summary:', error);
	}
}

/**
 * Pending txs are newer than any confirmed one, so they are listed (and offered for
 * tracking) on the first page only, not on top of every page.
 */
function isFirstPage() {
	return !(Number(offset) > 0);
}

/**
 * Print transactions. False if they couldn't be fetched.
 */
async function printTransactions() {
	if (AddressState.getTxData) return true;
	AddressState.getTxData = true;

	// showTxPage can move to another page before this one answers, which then isn't shown
	const pageOffset = offset;

	try {
		const [mempoolData, transactionsData] = await Promise.all([
			isFirstPage() ? ApiClient.getMempoolData() : { items: [], total: 0 },
			ApiClient.getTransactionsData()
		]);
		if (offset !== pageOffset) return true;

		AddressState.mempoolData = mempoolData;
		AddressState.transactionsData = transactionsData;
		AddressState.mempoolRequestDone = true;
		AddressState.transactionsRequestDone = true;
		onMempoolAndTransactionsDataFetched();
		return true;
	} catch (error) {
		console.error('Failed to fetch transactions:', error);
		return false;
	}
}

/**
 * Another page of the tx list in place of this one, without reloading the page: the balance,
 * tokens and tabs above stay as they are. The page links (pagination.js) and Back/Forward call this.
 */
async function showTxPage(pageOffset, addToHistory = true) {
	const lastOffset = Math.max(0, (numPages - 1) * ITEMS_PER_PAGE);
	pageOffset = Math.max(0, Math.min(Number(pageOffset) || 0, lastOffset));
	if (pageOffset === Number(offset)) return;

	const url = getUrlWithOffset(pageOffset);
	offset = pageOffset;
	params['offset'] = pageOffset;
	if (addToHistory) {
		history.pushState(null, '', url);
	}

	$('#txView').addClass('tx-page-loading');
	AddressState.getTxData = false;
	AddressState.printed = false;

	const shown = await printTransactions();
	if (offset !== pageOffset) return;

	$('#txView').removeClass('tx-page-loading');

	if (!shown) {
		// Load it as the link always did
		window.location.assign(url);
		return;
	}

	// Paged from the links below the table: back to its top. The page scrolls in <html> (main.scss), not the window.
	if (document.documentElement.scrollTop > $('#txView').offset().top) {
		scrollToElement($('#txView'));
	}
}

window.addEventListener('popstate', () => {
	delete params['offset'];
	readParams();
	showTxPage(params['offset'], false);
});

/**
 * Fetch unspent boxes
 */
async function printUnspentBoxes(force = false) {
	if (AddressState.printedUnspentBoxes && !force) return;

	// Hide unspent boxes on first load
	if (AddressState.firstTime && !force) {
		hideUnspentBoxes(null);
	}

	try {
		const data = await ApiClient.getUnspentBoxes();
		AddressState.printedUnspentBoxes = true;

		if (!data || !data.items || data.items.length === 0) {
			if (data && data.total > 0 && AddressState.unspentBoxesOffset > 0) {
				AddressState.unspentBoxesOffset = getLastUnspentBoxesOffset(data.total);
				AddressState.printedUnspentBoxes = false;
				await printUnspentBoxes(true);
				return;
			}

			AddressState.unspentBoxesCount = 0;
			$('#unspentBoxesHolder').empty();
			$('#unspentBoxesPagination').hide();
			$('#unspentBoxesHeading').html('<strong>Unspent Boxes</strong> (0) ');
			setAddressSectionTabAvailable('unspentBoxes', 0);
			return;
		}

		renderUnspentBoxes(data);
	} catch (error) {
		console.error('Failed to fetch unspent boxes:', error);
	}
}

function renderUnspentBoxes(data) {
	let html = '';
	data.items.forEach(box => {
		html += formatBox(box, false, true).replace('row', 'col-12 col-md-6 ps-0 pe-0');
	});

	AddressState.unspentBoxesCount = data.total;
	$('#unspentBoxesHolder').html(html);
	$('#unspentBoxesHeading').html('<strong>Unspent Boxes</strong> (' + AddressState.unspentBoxesCount + ') ');
	setAddressSectionTabAvailable('unspentBoxes', AddressState.unspentBoxesCount);
	renderUnspentBoxesPagination();
}

function renderUnspentBoxesPagination() {
	const totalPages = Math.ceil(AddressState.unspentBoxesCount / AddressState.unspentBoxesPageSize);
	const currentPage = Math.floor(AddressState.unspentBoxesOffset / AddressState.unspentBoxesPageSize) + 1;

	if (totalPages <= 1) {
		$('#unspentBoxesPagination').hide();
		return;
	}

	const previousOffset = Math.max(0, AddressState.unspentBoxesOffset - AddressState.unspentBoxesPageSize);
	const nextOffset = Math.min(getLastUnspentBoxesOffset(AddressState.unspentBoxesCount), AddressState.unspentBoxesOffset + AddressState.unspentBoxesPageSize);

	$('#unspentBoxesPageNum').html(nFormatter(currentPage, 0, true, true) + ' of ' + nFormatter(totalPages, 0, true, true));
	$('#unspentBoxesPagination').toggle($('#unspentBoxesHolder').is(':visible'));
	bindUnspentBoxesPageLink('.unspentFirstPageHolder', '.unspentFirstPage', 0, currentPage <= 1);
	bindUnspentBoxesPageLink('.unspentPreviousPageHolder', '.unspentPreviousPage', previousOffset, currentPage <= 1);
	bindUnspentBoxesPageLink('.unspentNextPageHolder', '.unspentNextPage', nextOffset, currentPage >= totalPages);
	bindUnspentBoxesPageLink('.unspentLastPageHolder', '.unspentLastPage', getLastUnspentBoxesOffset(AddressState.unspentBoxesCount), currentPage >= totalPages);
}

function bindUnspentBoxesPageLink(holderSelector, linkSelector, boxOffset, disabled) {
	$(holderSelector).toggleClass('disabled', disabled);
	$(linkSelector)
		.off('click')
		.on('click', function(e) {
			showUnspentBoxesPage(e, boxOffset);
		});
}

function getLastUnspentBoxesOffset(totalItems) {
	if (totalItems <= 0) return 0;
	return Math.floor((totalItems - 1) / AddressState.unspentBoxesPageSize) * AddressState.unspentBoxesPageSize;
}

async function showUnspentBoxesPage(e, boxOffset) {
	if (e) e.preventDefault();

	activeAddressSectionTab = 'unspentBoxes';
	syncAddressSectionTabs();
	AddressState.unspentBoxesOffset = Math.max(0, Math.min(boxOffset, getLastUnspentBoxesOffset(AddressState.unspentBoxesCount)));
	AddressState.printedUnspentBoxes = false;
	$('#unspentBoxesHolder').show();
	$('#unspentBoxesPagination').show();
	await printUnspentBoxes(true);
	scrollToElement($('#addressSectionTabs'));
}

/**
 * Show unspent boxes
 */
function showUnspentBoxes(e) {
	showAddressSectionTab(e, 'unspentBoxes');
}

/**
 * Hide unspent boxes
 */
function hideUnspentBoxes(e) {
	if (activeAddressSectionTab === 'unspentBoxes') {
		activeAddressSectionTab = null;
	}

	syncAddressSectionTabs();
	if (e) {
		e.preventDefault();
	}
}

function setAddressSectionTabAvailable(section, count) {
	const tabConfig = ADDRESS_SECTION_TABS[section];
	if (!tabConfig) return;

	const isAvailable = count > 0;
	$(tabConfig.tab)
		.data('available', isAvailable)
		.toggle(isAvailable);
	$(tabConfig.countSelector).text('(' + count + ')');

	if (!isAvailable && activeAddressSectionTab === section) {
		activeAddressSectionTab = null;
	}

	const hasVisibleTabs = Object.values(ADDRESS_SECTION_TABS).some(config => $(config.tab).data('available') === true);
	$('#addressSectionTabs').css('display', hasVisibleTabs ? 'flex' : 'none');
	// The divider only separates the balance from the tabs; with no tabs it is a stray line
	$('#addressSectionTabsDivider').toggle(hasVisibleTabs);
	syncAddressSectionTabs();
}

function showAddressSectionTab(e, section) {
	if (e) e.preventDefault();
	if (!isAddressSectionTabAvailable(section)) return;

	// Clicking the open tab again closes its panel
	activeAddressSectionTab = activeAddressSectionTab === section ? null : section;
	syncAddressSectionTabs();
}

function isAddressSectionTabAvailable(section) {
	const tabConfig = ADDRESS_SECTION_TABS[section];
	return tabConfig && $(tabConfig.tab).data('available') === true;
}

function syncAddressSectionTabs() {
	Object.keys(ADDRESS_SECTION_TABS).forEach(section => {
		const tabConfig = ADDRESS_SECTION_TABS[section];
		const isActive = activeAddressSectionTab === section;

		$(tabConfig.tab)
			.toggleClass('active', isActive)
			.attr('aria-selected', isActive ? 'true' : 'false');
		$(tabConfig.holder).hide();
		$(tabConfig.panel).hide();
	});

	$('#unspentBoxesPagination').hide();
	AddressState.ownedNftsShown = false;
	AddressState.issuedNftsShown = false;

	if (!activeAddressSectionTab || !isAddressSectionTabAvailable(activeAddressSectionTab)) return;

	const tabConfig = ADDRESS_SECTION_TABS[activeAddressSectionTab];
	$(tabConfig.holder).show();
	$(tabConfig.panel).show();

	if (activeAddressSectionTab === 'ownedNfts') {
		AddressState.ownedNftsShown = true;
		if (typeof window.loadOwnedNfts === 'function') {
			window.loadOwnedNfts();
		}
	}

	if (activeAddressSectionTab === 'issuedAssets') {
		AddressState.issuedNftsShown = true;
		if (typeof window.loadIssuedNfts === 'function') {
			window.loadIssuedNfts();
		}
	}

	if (activeAddressSectionTab === 'unspentBoxes') {
		renderUnspentBoxesPagination();
	}
}

/**
 * Called when mempool and transactions are both fetched
 */
function onMempoolAndTransactionsDataFetched() {
	if (!AddressState.mempoolRequestDone || !AddressState.transactionsRequestDone) {
		return;
	}

	if (AddressState.printed) return;

	AddressDetails.printAddressDetails();

	// A mempool source can still list a tx for a while after it confirms; show it once, as confirmed.
	// The tracker may already know that from the tx's own lookup, before this page of history has it.
	if (AddressState.mempoolData && AddressState.transactionsData && Array.isArray(AddressState.transactionsData.items)) {
		const confirmedIds = new Set(AddressState.transactionsData.items.map(tx => tx.id));
		const pending = AddressState.mempoolData.items.filter(tx => !confirmedIds.has(tx.id) && !AddressState.confirmedTxIds.has(tx.id));
		AddressState.mempoolData = { items: pending, total: pending.length };
	}

	let html = '';
	const mempoolCount = AddressState.mempoolData && AddressState.mempoolData.items ? AddressState.mempoolData.items.length : 0;

	html += TransactionFormatter.formatTransactions(AddressState.mempoolData, true, AddressState.walletAddress, networkType, 0);
	html += TransactionFormatter.formatTransactions(AddressState.transactionsData, false, AddressState.walletAddress, networkType, mempoolCount);

	let updateHtml = false;
	if (AddressState.formattedResult === '' || AddressState.formattedResult !== html) {
		AddressState.formattedResult = html;
		updateHtml = true;
	}

	if (typeof setupPagination === 'function') {
		setupPagination(AddressState.transactionsData.total);
	}

	// Calculate total from API response totals
	const totalTxCount = (AddressState.mempoolData?.total || 0) + (AddressState.transactionsData?.total || 0);
	AddressState.totalTransactions = totalTxCount;
	$('#totalTransactions')
		.html('<strong>' + totalTxCount.toLocaleString('en-US') + '</strong> ' + (totalTxCount === 1 ? 'tx' : 'txs'))
		.toggle(totalTxCount > 0);

	if (AddressState.totalTransactions > 0) {
		// The 60s refresh mostly finds nothing new: leave the rows (and any open token popup or
		// scrolled Value cell) alone then.
		if (updateHtml) {
			$('#transactionsTableBody').html(html);
		}
		$('#txView').show();
	} else {
		showLoadError('No transactions.');
	}

	$('#txLoading').hide();
	BalanceSummary.syncLoadingVisibility();
	if (typeof getAddressesInfo === 'function') {
		getAddressesInfo();
	}

	PendingTracker.onPendingTxsRendered(AddressState.mempoolData.items.map(tx => tx.id));

	AddressState.printed = true;
}

/**
 * Refresh data
 */
function refreshData() {
	AddressState.printedUnspentBoxes = false;
	AddressState.printedAddressSummary = false;
	AddressState.mempoolRequestDone = false;
	AddressState.transactionsRequestDone = false;
	AddressState.printed = false;
	AddressState.getTxData = false;
	AddressState.totalTransactions = 0;
	AddressState.firstTime = false;

	// Don't wait on getPrices: once its 5-min cache has expired it refetches without calling
	// back (prices.js only re-arms the callback on the cache path), which stopped this refresh
	// and the pending tracker's. Re-render with the current prices; a refetch lands next time.
	if (typeof getPrices === 'function') {
		getPrices(() => {});
	}

	onInitRequestsFinished();
}

// Expose functions to global scope for HTML onclick handlers

// Main orchestration
window.printAddressSummary = printAddressSummary;
window.printTransactions = printTransactions;
window.printUnspentBoxes = printUnspentBoxes;
window.refreshData = refreshData;

// UI Controllers - Clipboard (copyAddress itself is a global in main.js, shared with the token page)
window.copyWalletAddress = (e) => UIControllers.copyWalletAddress(e);
window.setupQrCode = () => UIControllers.setupQrCode();

// UI Controllers - NFT display
window.showNfts = (e) => UIControllers.showNfts(e);
window.hideNfts = (e) => UIControllers.hideNfts(e);
window.showIssuedNfts = (e) => UIControllers.showIssuedNfts(e);
window.hideIssuedNfts = (e) => UIControllers.hideIssuedNfts(e);

// Pending tx tracking: the prompt toast (layout.njk) and the bell on pending rows
window.onNotificationToastYes = () => PendingTracker.acceptPrompt();
window.onNotificationToastNo = () => PendingTracker.declinePrompt();
window.togglePendingTxTracking = (e, txId) => PendingTracker.toggle(e, txId);

// Unspent Boxes
window.showUnspentBoxes = (e) => showUnspentBoxes(e);
window.hideUnspentBoxes = (e) => hideUnspentBoxes(e);
window.showAddressSectionTab = (e, section) => showAddressSectionTab(e, section);
window.setAddressSectionTabAvailable = (section, count) => setAddressSectionTabAvailable(section, count);
