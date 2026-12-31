const test = require('node:test');
const assert = require('node:assert/strict');

const load = import('../app/scripts/addresses/tx-list.js');

const PAGE = 3;
const pending = (id, created = 1, inputs = ['in-' + id]) => ({ id, creationTimestamp: created, inputs: inputs.map(boxId => ({ boxId })), outputs: [] });
const mined = (id, height, index = 0, inputs = ['in-' + id]) => ({ id, blockId: 'block' + height, inclusionHeight: height, timestamp: height * 1000, index, inputs: inputs.map(boxId => ({ boxId })), outputs: [] });
const ids = txs => txs.map(tx => tx.id);
const never = async () => null;

async function newList() {
	const { createTxList } = await load;
	const list = createTxList();
	return (mempool, history, options = {}) => list.update(Object.assign({
		mempool, history, historyTotal: history.length, pageSize: PAGE, now: 0, findInBlock: never
	}, options));
}

test('lists the mempool and the history as they come', async () => {
	const update = await newList();
	const shown = await update([pending('a')], [mined('b', 10), mined('c', 9)]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [['a'], ['b', 'c'], 3]);
});

test('a tx the history has is not listed as pending too', async () => {
	const update = await newList();
	const shown = await update([pending('a')], [mined('a', 10)]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [[], ['a'], 1]);
});

test('a tx that left the mempool and is in a block shows as confirmed before the history has it', async () => {
	const update = await newList();
	await update([pending('a')], [mined('b', 9)]);
	const shown = await update([], [mined('b', 9)], { findInBlock: async id => mined(id, 10, 4) });
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [[], ['a', 'b'], 2]);
	assert.equal(shown.confirmed[0].timestamp, 10000);
	assert.equal(shown.confirmed[0].blockId, 'block10');
	assert.equal(shown.confirmed[0].creationTimestamp, 1, 'keeps what the pending row was drawn from');
});

test('and is listed once when the history gets it', async () => {
	const update = await newList();
	await update([pending('a')], [mined('b', 9)]);
	await update([], [mined('b', 9)], { findInBlock: async id => mined(id, 10) });
	const shown = await update([], [mined('a', 10), mined('b', 9)]);
	assert.deepEqual([ids(shown.confirmed), shown.total], [['a', 'b'], 2]);
});

test('a tx that left the mempool stays pending while no index has it in a block', async () => {
	const update = await newList();
	await update([pending('a')], [mined('b', 9)]);
	const shown = await update([], [mined('b', 9)]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [['a'], ['b'], 2]);
});

test('but not for ever: after the grace time it counts as dropped', async () => {
	const { PENDING_GRACE_MS } = await load;
	const update = await newList();
	await update([pending('a')], []);
	assert.deepEqual(ids((await update([], [], { now: 1000 })).pending), ['a']);
	assert.deepEqual(ids((await update([], [], { now: 999 + PENDING_GRACE_MS })).pending), ['a']);
	assert.deepEqual(ids((await update([], [], { now: 1000 + PENDING_GRACE_MS })).pending), []);
	assert.deepEqual(ids((await update([], [], { now: 2000 + PENDING_GRACE_MS })).pending), [], 'and does not come back');
});

test('the grace time starts again when the tx was back in the mempool', async () => {
	const { PENDING_GRACE_MS } = await load;
	const update = await newList();
	await update([pending('a')], []);
	await update([], [], { now: 1000 });
	await update([pending('a')], [], { now: 2000 });
	await update([], [], { now: 5000 });
	assert.deepEqual(ids((await update([], [], { now: 4000 + PENDING_GRACE_MS })).pending), ['a']);
});

test('a replaced tx goes at once: another one spends the same box', async () => {
	const update = await newList();
	await update([pending('a', 1, ['coin'])], []);
	assert.deepEqual(ids((await update([pending('b', 2, ['coin'])], [])).pending), ['b']);

	const other = await newList();
	await other([pending('a', 1, ['coin'])], []);
	const shown = await other([], [mined('b', 10, 0, ['coin'])]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed)], [[], ['b']]);
});

test('a tx known to be in a block is not pending again while a mempool still lists it', async () => {
	const update = await newList();
	await update([pending('a')], [mined('b', 9)]);
	await update([], [mined('b', 9)], { findInBlock: async id => mined(id, 10) });
	const shown = await update([pending('a')], [mined('b', 9)]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [[], ['a', 'b'], 2]);
});

test('the tracker can say that a tx is in a block', async () => {
	const { createTxList } = await load;
	const list = createTxList();
	const update = (mempool, history) => list.update({ mempool, history, historyTotal: history.length, pageSize: PAGE, now: 0, findInBlock: () => assert.fail('already known') });
	await update([pending('a')], [mined('b', 9)]);
	list.setInBlock(mined('a', 10));
	const shown = await update([pending('a')], [mined('b', 9)]);
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed)], [[], ['a', 'b']]);
	assert.deepEqual(shown.confirmed[0].inputs, [{ boxId: 'in-a' }]);
});

test('a history that is further behind takes nothing off the page', async () => {
	const update = await newList();
	await update([], [mined('c', 12), mined('b', 11), mined('a', 10)], { historyTotal: 50 });
	const shown = await update([], [mined('b', 11), mined('a', 10), mined('z', 9)], { historyTotal: 49 });
	assert.deepEqual([ids(shown.confirmed), shown.total], [['c', 'b', 'a', 'z'], 50]);
});

test('a tx whose block was replaced by another one is not confirmed for ever', async () => {
	const { CONFIRMED_GRACE_MS } = await load;
	const update = await newList();
	await update([], [mined('a', 10), mined('b', 9)]);
	assert.deepEqual(ids((await update([pending('a')], [mined('b', 9)], { now: 1000 })).confirmed), ['a', 'b'], 'the index may only be behind');
	const later = await update([pending('a')], [mined('b', 9)], { now: 1000 + CONFIRMED_GRACE_MS });
	assert.deepEqual([ids(later.pending), ids(later.confirmed), later.total], [['a'], ['b'], 2]);

	const found = await newList();
	await found([pending('a')], [mined('b', 9)]);
	await found([], [mined('b', 9)], { now: 1000, findInBlock: async id => mined(id, 10) });
	const back = await found([pending('a')], [mined('b', 9)], { now: 1000 + CONFIRMED_GRACE_MS });
	assert.deepEqual([ids(back.pending), ids(back.confirmed)], [['a'], ['b']]);
});

test('nor does one that is far behind', async () => {
	const update = await newList();
	await update([pending('p')], [mined('c', 12), mined('b', 11), mined('a', 10)], { historyTotal: 50 });
	const shown = await update([pending('p')], [mined('z', 9), mined('y', 8), mined('x', 7)], { historyTotal: 47 });
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [['p'], ['c', 'b', 'a', 'z', 'y', 'x'], 51]);
});

test('txs pushed to the next page are not kept', async () => {
	const update = await newList();
	await update([], [mined('c', 12), mined('b', 11), mined('a', 10)], { historyTotal: 50 });
	const shown = await update([], [mined('e', 14), mined('d', 13), mined('c', 12)], { historyTotal: 52 });
	assert.deepEqual([ids(shown.confirmed), shown.total], [['e', 'd', 'c'], 52]);
});

test('when every row is new, a tx that left the mempool is further down the list, not lost', async () => {
	const update = await newList();
	await update([pending('p')], [mined('c', 12), mined('b', 11), mined('a', 10)], { historyTotal: 50 });
	const shown = await update([], [mined('f', 13, 9), mined('e', 13, 8), mined('d', 13, 7)], {
		historyTotal: 90, findInBlock: () => assert.fail('no need to look it up')
	});
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed), shown.total], [[], ['f', 'e', 'd'], 90]);
});

test('newest first: by block, then by place in the block, pending by when they were made', async () => {
	const update = await newList();
	await update([pending('a', 1), pending('b', 2)], [mined('x', 9)]);
	const shown = await update([pending('c', 3)], [mined('x', 9)], { findInBlock: async id => id === 'a' ? mined('a', 10, 5) : null });
	assert.deepEqual([ids(shown.pending), ids(shown.confirmed)], [['c', 'b'], ['a', 'x']]);
});

test('looks up a few, not a busy contract\'s whole mempool', async () => {
	const { MAX_LOOKUPS } = await load;
	const update = await newList();
	const many = Array.from({ length: MAX_LOOKUPS + 20 }, (_, i) => pending('p' + i, i));
	await update(many, [mined('x', 9)]);
	let asked = 0;
	const shown = await update([], [mined('x', 9)], { findInBlock: async () => { asked++; return null; } });
	assert.equal(asked, MAX_LOOKUPS);
	assert.equal(shown.pending.length, many.length);
});

test('a lookup that fails counts as not found', async () => {
	const update = await newList();
	await update([pending('a')], []);
	const shown = await update([], [], { findInBlock: async () => { throw new Error('down'); } });
	assert.deepEqual(ids(shown.pending), ['a']);
});
