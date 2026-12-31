const test = require('node:test');
const assert = require('node:assert/strict');

const load = import('../app/scripts/common/lp-tokens.js');

const token = (name, amount = 20162533637) => ({ tokenId: 'ab'.repeat(32), name, amount });

test('knows LP tokens by their names', async () => {
	const { isLpTokenData } = await load;
	['ERG_ErgOne_LP', 'Mew Fund #36 ERG/FAKU LP', 'Mew Fund #1 LP Token', 'LD-NFT-4bc34e'].forEach(name => {
		assert.equal(isLpTokenData(token(name)), true, name);
	});
	['MEOW', 'ALPHA', 'Mew V2 Pool MEOW/ERG NFT', 'Mew V2 LPs explained'].forEach(name => {
		assert.equal(isLpTokenData(token(name)), false, name);
	});
});

test('knows Mew V2 LP tokens, whose names end in the fee', async () => {
	const { isLpTokenData } = await load;
	['Mew V2 LP MEOW/ERG 1%', 'Mew V2 LP HNS/MEOW 1%', 'Mew V2 LP LFG/ERG 0.3%'].forEach(name => {
		assert.equal(isLpTokenData(token(name)), true, name);
	});
});

test('a token without a name may be an LP token, but is not taken for one', async () => {
	const { isLpTokenData, mayBeLpToken } = await load;
	[null, undefined, '', ' '].forEach(name => {
		assert.equal(mayBeLpToken(token(name)), true);
		assert.equal(isLpTokenData(token(name)), false);
	});
	assert.equal(mayBeLpToken(token('ERG_ErgOne_LP')), true);
	assert.equal(mayBeLpToken(token('MEOW')), false);
});

test('a single nameless unit is an NFT, not worth asking about', async () => {
	const { mayBeLpToken } = await load;
	assert.equal(mayBeLpToken(token(null, 1)), false);
	assert.equal(mayBeLpToken(token('LD-NFT-4bc34e', 1)), true);
});
