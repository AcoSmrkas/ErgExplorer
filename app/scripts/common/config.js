var FEE_ADDRESS = '2iHkR7CWvD1R4j1yZg5bkeDRQavjAaVPeTDFGGLZduHyfWMuYpmhHocX8GJoaieTx78FntzJbCBVL6rf96ocJoZdmWBL2fci7NqWgAirppPQmZ7fN9V6z13Ay6brPriBKYqLp1bT2Fk4FkFLCfdPpe';
const DONATION_ADDRESS = '9hW2SRFsgRVwfNdDMjYFnQnctfv9RtkWkRz5WyiGFQFD44S1SrP';
// What a month of hosting costs, and how many months the donation wallet's ERG must cover before we ask for funding.
const HOSTING_COST_USD_MONTHLY = 35;
const FUNDING_LOW_MONTHS = 3;
//https://api.ergoplatform.com/
//https://api.ergo.aap.cornell.edu/
var API_HOST = 'https://api.ergoplatform.com/api/v1/';
var API_HOST_2 = 'https://api.ergoplatform.com/api/v1/';
//https://api.ergexplorer.com/
//https://localhost/ergexplorer-api/
var ERGEXPLORER_API_HOST = 'https://api.ergexplorer.com/';
// .erg and .ergo names on chain, see AcoSmrkas/mew-names-server docs/resolver-api.md (mainnet only)
const MEW_NAMES_HOST = 'https://names.mewfinance.com/';
var SOCKET_URL = 'https://socket.ergexplorer.com';
// Pending txs as our own node sees them (mainnet only; null on testnet).
var MEMPOOL_API_HOST = 'https://socket.ergexplorer.com/api/v1/mempool/';
// sigmaspace has been down since 2026-12-26. It is asked last, so it costs nothing (mainnet only).
// Its addresses are only here; empty leaves it out.
var SIGMASPACE_API_HOST = 'https://api.sigmaspace.io/api/v1/';
var SIGMASPACE_GQL_HOST = 'https://explore.sigmaspace.io/api/graphql';

const ERG_DECIMALS = 9;
const IS_DEV_ENVIRONMENT = window.location.host == 'localhost:9004';