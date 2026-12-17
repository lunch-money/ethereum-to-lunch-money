import { assert } from 'chai';
import sinon from 'sinon';
import { AbstractProvider, ethers } from 'ethers';

import { createEthereumWalletClient, EtherscanProvider } from '../src/client.js';
import EthereumInitializationService, { type INTEGRATIONS } from '../src/ethereum_init.js';

enum chainIds {
  'mainnet' = 1,
  'base' = 8453,
}

const TEST_WALLET = '0x0000000000000000000000000000000000000001';
const NEGLIGIBLE_BALANCE_THRESHOLD = 100;

const makeProvider = (weiBalance: bigint, chainId: bigint) =>
  ({
    getBalance: sinon.stub().resolves(weiBalance),
    getNetwork: sinon.stub().resolves({ chainId }),
    call: sinon.stub().resolves('0x'),
  }) as unknown as AbstractProvider;

const makeServiceProviderInfo = (provider: AbstractProvider) => [
  {
    type: 'Service Provider' as const,
    name: 'Test',
    status: 'SUCCESS' as const,
    provider,
  },
];

describe('createEthereumWalletClient', () => {
  describe('getBalances', () => {
    describe('when the wallet has an ETH amount less than the negligible balance threshold', () => {
      it('does not output the ETH balance amount', async () => {
        const getTokensBalance = sinon.stub().resolves({});
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(50), BigInt(chainIds.mainnet))),
          [],
          getTokensBalance,
        );

        const response = await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);

        assert.deepEqual(response, { providerName: 'wallet_ethereum', balances: [] });
      });
    });

    describe('when the wallet has an ETH amount more than the negligible balance threshold', () => {
      it('outputs the ETH balance amount', async () => {
        const getTokensBalance = sinon.stub().resolves({});
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(1000), BigInt(chainIds.mainnet))),
          [],
          getTokensBalance,
        );

        const response = await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);

        assert.deepEqual(response, {
          providerName: 'wallet_ethereum',
          balances: [{ asset: 'ETH', amount: '0.000000000000001' }],
        });
      });
    });

    describe('when the wallet contains no tokens', () => {
      it('outputs nothing', async () => {
        const getTokensBalance = sinon.stub().resolves({});
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(0), BigInt(chainIds.mainnet))),
          [],
          getTokensBalance,
        );

        const response = await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);

        assert.deepEqual(response, { providerName: 'wallet_ethereum', balances: [] });
      });
    });

    describe('when the wallet address is invalid', () => {
      it('throws a clean error for non-Ethereum addresses (e.g. base64-encoded values)', async () => {
        const badProvider = {
          getBalance: sinon
            .stub()
            .rejects(
              new Error(
                'invalid ENS name (disallowed character: "+" {2B}) (argument="name", value="tEh2qOJbTagSEKa2wOJSpFfwb6zkQ4+42mgmUc1DgennWAdgBilvqeDK8oeJrAeWOO7uuy5ZqoOEz7MRuMlNbw==", code=INVALID_ARGUMENT, version=6.16.0)',
              ),
            ),
          getNetwork: sinon.stub().resolves({ chainId: BigInt(chainIds.mainnet) }),
          call: sinon.stub().resolves('0x'),
        } as unknown as AbstractProvider;
        const getTokensBalance = sinon.stub().resolves({});
        const client = createEthereumWalletClient(makeServiceProviderInfo(badProvider), [], getTokensBalance);

        try {
          await client.getBalances(
            'tEh2qOJbTagSEKa2wOJSpFfwb6zkQ4+42mgmUc1DgennWAdgBilvqeDK8oeJrAeWOO7uuy5ZqoOEz7MRuMlNbw==',
            NEGLIGIBLE_BALANCE_THRESHOLD,
          );
          assert.fail('Expected error was not thrown');
        } catch (error) {
          assert.instanceOf(error, Error);
          assert.match((error as Error).message, /Invalid wallet address/);
        }
      });
    });

    describe('with respect to chains', () => {
      it('should support chains outside of mainnet', async () => {
        const getTokensBalance = sinon.stub().resolves({});
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(1000), BigInt(chainIds.base))),
          [],
          getTokensBalance,
        );

        const response = await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);

        assert.deepEqual(response, {
          providerName: 'wallet_ethereum',
          balances: [{ asset: 'ETH', amount: '0.000000000000001' }],
        });
      });

      it('should throw an error if a returned token is not on the chain specified', async () => {
        const getTokensBalance = sinon.stub().resolves({
          '0x3c3a81e81dc49a522a592e7622a7e711c06bf354': BigInt(1000), // MNT — mainnet only, not on Base
        });
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(50), BigInt(chainIds.base))),
          [],
          getTokensBalance,
        );

        try {
          await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);
          assert.fail('Expected error was not thrown');
        } catch (error) {
          assert.instanceOf(error, Error);
          assert.match((error as Error).message, /Token 0x3c3a81e81dc49a522a592e7622a7e711c06bf354 not found/);
        }
      });
    });

    describe('when the wallet contains tokens', () => {
      it('outputs the tokens which have balances above the negligible balance threshold', async () => {
        const getTokensBalance = sinon.stub().resolves({
          '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': BigInt(100), // USDC — 6 decimals
          '0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2': BigInt(100), // MKR — 18 decimals (below threshold)
          '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': BigInt(100), // WBTC — 8 decimals
        });
        const client = createEthereumWalletClient(
          makeServiceProviderInfo(makeProvider(BigInt(50), BigInt(chainIds.mainnet))),
          [],
          getTokensBalance,
        );

        const response = await client.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);

        assert.strictEqual(response.providerName, 'wallet_ethereum');
        assert.sameDeepMembers(response.balances, [
          { asset: 'USDC', amount: '0.0001' },
          { asset: 'WBTC', amount: '0.000001' },
        ]);
      });
    });
  });
});

describe('EtherscanProvider', () => {
  const makePage = (count: number, prefix = '0xtoken') =>
    Array.from({ length: count }, (_, i) => ({ contractAddress: `${prefix}${i}` }));

  const makeResponse = (result: object[], status = '1', message = 'OK') =>
    Promise.resolve({ json: () => Promise.resolve({ status, message, result }) });

  afterEach(() => sinon.restore());

  describe('discoverTokensForWallet', () => {
    it('returns an empty array when there are no transactions', async () => {
      const mockFetch = sinon.stub().returns(makeResponse([], '0', 'No transactions found'));
      const provider = new EtherscanProvider('test-key', mockFetch);

      const tokens = await provider.discoverTokensForWallet('0xwallet');

      assert.equal(mockFetch.callCount, 1);
      assert.deepEqual(tokens, []);
    });

    it('returns unique token addresses from a single page', async () => {
      const result = [
        { contractAddress: '0xaaa' },
        { contractAddress: '0xbbb' },
        { contractAddress: '0xaaa' }, // duplicate
      ];
      const mockFetch = sinon.stub().returns(makeResponse(result));
      const provider = new EtherscanProvider('test-key', mockFetch);

      const tokens = await provider.discoverTokensForWallet('0xwallet');

      assert.equal(mockFetch.callCount, 1);
      assert.sameMembers(tokens, ['0xaaa', '0xbbb']);
    });

    it('paginates when a full page is returned', async () => {
      const mockFetch = sinon.stub();
      mockFetch.onFirstCall().returns(makeResponse(makePage(1000)));
      mockFetch.onSecondCall().returns(makeResponse(makePage(3, '0xpage2token')));
      const provider = new EtherscanProvider('test-key', mockFetch);

      const tokens = await provider.discoverTokensForWallet('0xwallet');

      assert.equal(mockFetch.callCount, 2);
      assert.equal(tokens.length, 1003);
      assert.include(tokens, '0xpage2token0');
    });

    it('stops paginating when a page returns fewer results than the page size', async () => {
      const mockFetch = sinon.stub();
      mockFetch.onFirstCall().returns(makeResponse(makePage(1000)));
      mockFetch.onSecondCall().returns(makeResponse(makePage(1000, '0xp2')));
      mockFetch.onThirdCall().returns(makeResponse(makePage(42, '0xp3')));
      const provider = new EtherscanProvider('test-key', mockFetch);

      const tokens = await provider.discoverTokensForWallet('0xwallet');

      assert.equal(mockFetch.callCount, 3);
      assert.equal(tokens.length, 2042);
    });

    it('throws on a NOTOK API error', async () => {
      const mockFetch = sinon.stub().returns(makeResponse([], '0', 'NOTOK'));
      const provider = new EtherscanProvider('test-key', mockFetch);

      try {
        await provider.discoverTokensForWallet('0xwallet');
        assert.fail('Expected error was not thrown');
      } catch (error) {
        assert.instanceOf(error, Error);
        assert.match((error as Error).message, /Etherscan V2 API error/);
      }
    });
  });
});

describe('EthereumInitializationService', () => {
  const KEYS = {
    ALCHEMY_API_KEY: 'alchemy-secret-key-1111',
    INFURA_API_KEY: 'infura-secret-key-2222',
    MORALIS_API_KEY: 'moralis-secret-key-3333',
    ETHERSCAN_API_KEY: 'etherscan-secret-key-4444',
  };
  const ENV_NAMES = [...Object.keys(KEYS), 'DEBUG_ETHEREUM', 'DEBUG_ETHEREUM_FAIL_ON_ERROR', 'DYNO'];
  let savedEnv: Record<string, string | undefined>;
  let alchemyBalance: sinon.SinonStub;
  let infuraBalance: sinon.SinonStub;

  const okFetch = () =>
    sinon.stub().callsFake(async (url: string) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ status: '1', message: 'OK', result: url.includes('etherscan') ? '1' : [] }),
    }));

  const makeIntegrations = () =>
    ({
      ethereum: { initialized: false, walletClient: null, serviceProviderInfo: [], walletProviderInfo: [] },
    }) as unknown as INTEGRATIONS;

  const makeService = (fetchFn: unknown = okFetch(), integrations = makeIntegrations()) => {
    const logs: string[] = [];
    const debugLogs: string[] = [];
    const service = new EthereumInitializationService(integrations, (m) => debugLogs.push(m), {
      retryDelaysMs: [0, 0],
      revalidateCooldownMs: 0,
      fetchFn: fetchFn as never,
      logInfo: (m) => logs.push(m),
    });
    return { service, integrations, logs, debugLogs };
  };

  const parseSummary = (logs: string[]) => {
    assert.equal(logs.length, 1, 'exactly one summary line per boot');
    assert.match(logs[0], /^\[ethereum-init\] \{/);
    return JSON.parse(logs[0].replace('[ethereum-init] ', ''));
  };

  const assertNoKeyMaterial = (...texts: string[]) => {
    for (const text of texts) {
      for (const key of Object.values(KEYS)) {
        assert.notInclude(text, key);
        assert.notInclude(text, key.slice(0, 4) + '*');
        assert.notInclude(text, key.slice(-4));
      }
    }
  };

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
    Object.assign(process.env, KEYS);
    delete process.env.DEBUG_ETHEREUM;
    delete process.env.DEBUG_ETHEREUM_FAIL_ON_ERROR;
    process.env.DYNO = 'worker.1';
    alchemyBalance = sinon.stub(ethers.AlchemyProvider.prototype, 'getBalance').resolves(BigInt(1));
    infuraBalance = sinon.stub(ethers.InfuraProvider.prototype, 'getBalance').resolves(BigInt(1));
    sinon.stub(ethers.AlchemyProvider.prototype, 'getNetwork').resolves({ name: 'mainnet' } as never);
    sinon.stub(ethers.InfuraProvider.prototype, 'getNetwork').resolves({ name: 'mainnet' } as never);
    sinon.stub(console, 'log');
  });

  afterEach(() => {
    sinon.restore();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  describe('when all RPC providers fail', () => {
    it('falls back to the public provider but still uses the Moralis and Etherscan keys', async () => {
      const urlWithKey = `missing response (request={"url":"https://eth-mainnet.g.alchemy.com/v2/${KEYS.ALCHEMY_API_KEY}"})`;
      alchemyBalance.rejects(new Error(urlWithKey));
      infuraBalance.rejects(new Error(`server response 500 for ${KEYS.INFURA_API_KEY}`));
      const { service, integrations, logs, debugLogs } = makeService();

      await service.initialize();

      const eth = integrations.ethereum;
      assert.isTrue(eth.initialized);
      assert.isOk(eth.walletClient);
      assert.deepEqual(eth.serviceProviderInfo, []);
      assert.sameMembers(
        eth.walletProviderInfo.map((p) => p.name),
        ['Moralis', 'Etherscan'],
      );
      const summary = parseSummary(logs);
      assert.isTrue(summary.publicProviderFallback);
      assert.equal(summary.dyno, 'worker.1');
      assert.deepEqual(summary.selectedWalletApis.sort(), ['Etherscan', 'Moralis']);
      const failed = summary.providers.filter((p: { status: string }) => p.status === 'FAILED');
      assert.sameMembers(
        failed.map((p: { name: string }) => p.name),
        ['Alchemy', 'Infura'],
      );
      assert.isTrue(failed.every((p: { reason: string }) => p.reason && p.reason.length > 0));
      assertNoKeyMaterial(logs.join('\n'), debugLogs.join('\n'));
    });

    it('emits the summary without DEBUG_ETHEREUM set', async () => {
      alchemyBalance.rejects(new Error('boom'));
      infuraBalance.rejects(new Error('boom'));
      const { service, logs } = makeService();
      assert.isUndefined(process.env.DEBUG_ETHEREUM);
      await service.initialize();
      assert.equal(logs.length, 1);
    });
  });

  describe('when one provider fails', () => {
    it('continues with the working provider and reports the failure reason', async () => {
      infuraBalance.rejects(new Error('server response 429 Too Many Requests'));
      const { service, integrations, logs } = makeService();

      await service.initialize();

      assert.deepEqual(
        integrations.ethereum.serviceProviderInfo.map((p) => p.name),
        ['Alchemy'],
      );
      const summary = parseSummary(logs);
      assert.isFalse(summary.publicProviderFallback);
      assert.deepEqual(summary.selectedServiceProviders, ['Alchemy']);
      const infura = summary.providers.find((p: { name: string }) => p.name === 'Infura');
      assert.equal(infura.status, 'FAILED');
      assert.equal(infura.reason, 'Rate limit exceeded - try again later');
    });
  });

  describe('when a provider fails transiently and then recovers', () => {
    it('retries at startup and does not fall back to the public provider', async () => {
      alchemyBalance.onFirstCall().rejects(new Error('server response 503')).onSecondCall().resolves(BigInt(1));
      infuraBalance.onFirstCall().rejects(new Error('timeout')).onSecondCall().resolves(BigInt(1));
      const { service, integrations, logs } = makeService();

      await service.initialize();

      assert.sameMembers(
        integrations.ethereum.serviceProviderInfo.map((p) => p.name),
        ['Alchemy', 'Infura'],
      );
      const summary = parseSummary(logs);
      assert.isFalse(summary.publicProviderFallback);
      assert.equal(summary.providers.find((p: { name: string }) => p.name === 'Alchemy').attempts, 2);
    });

    it('does not retry authentication failures', async () => {
      alchemyBalance.rejects(new Error('server response 401 Unauthorized'));
      const { service } = makeService();
      await service.initialize();
      assert.equal(alchemyBalance.callCount, 1);
    });

    it('does not treat a permanently rejected key as degraded, so it never triggers re-validation', async () => {
      const fetchFn = sinon
        .stub()
        .resolves({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({}) });
      const { service, integrations } = makeService(fetchFn);
      await service.initialize();
      const revalidate = sinon.stub(service, 'revalidate').resolves(false);
      (service as unknown as { innerClient: unknown }).innerClient = {
        getBalances: sinon.stub().rejects(new Error('live call failed')),
      };

      try {
        await integrations.ethereum.walletClient.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);
      } catch {
        // expected
      }

      assert.isTrue(revalidate.notCalled);
    });

    it('re-validates after boot and swaps in the recovered provider', async () => {
      alchemyBalance.rejects(new Error('server response 503'));
      infuraBalance.rejects(new Error('server response 503'));
      const { service, integrations, logs } = makeService();
      await service.initialize();
      assert.deepEqual(integrations.ethereum.serviceProviderInfo, []);

      alchemyBalance.reset();
      alchemyBalance.resolves(BigInt(1));
      const swapped = await service.revalidate();

      assert.isTrue(swapped);
      assert.deepEqual(
        integrations.ethereum.serviceProviderInfo.map((p) => p.name),
        ['Alchemy'],
      );
      assert.equal(logs.length, 2);
      assert.equal(JSON.parse(logs[1].replace('[ethereum-init] ', '')).trigger, 'revalidation');
    });

    it('re-validates lazily when a live call fails while degraded', async () => {
      alchemyBalance.rejects(new Error('server response 503'));
      infuraBalance.rejects(new Error('server response 503'));
      const { service, integrations } = makeService();
      await service.initialize();
      const revalidate = sinon.stub(service, 'revalidate').resolves(false);
      (service as unknown as { innerClient: unknown }).innerClient = {
        getBalances: sinon.stub().rejects(new Error('live call failed')),
      };

      let thrown: Error | undefined;
      try {
        await integrations.ethereum.walletClient.getBalances(TEST_WALLET, NEGLIGIBLE_BALANCE_THRESHOLD);
      } catch (error) {
        thrown = error as Error;
      }

      assert.equal(thrown?.message, 'live call failed');
      assert.isTrue(revalidate.calledOnce);
    });
  });

  describe('when a provider test is rejected', () => {
    it('reports it as FAILED with a reason instead of returning the raw error', async () => {
      const fetchFn = sinon.stub().rejects(new Error(`network down ${KEYS.MORALIS_API_KEY}`));
      const { service, integrations, logs } = makeService(fetchFn);

      await service.initialize();

      const summary = parseSummary(logs);
      const moralis = summary.providers.find((p: { name: string }) => p.name === 'Moralis');
      assert.equal(moralis.status, 'FAILED');
      assert.equal(moralis.reason, 'Network connection error');
      assert.deepEqual(integrations.ethereum.walletProviderInfo, []);
      assertNoKeyMaterial(logs.join('\n'));
    });

    it('wrapPromise converts a rejection into a FAILED ProviderInfo', async () => {
      const { service } = makeService();
      const wrap = (
        service as unknown as { wrapPromise: (p: Promise<never>, n: string, t: string) => Promise<unknown> }
      ).wrapPromise;
      const result = await wrap.call(service, Promise.reject(new Error('kaboom')), 'Thing', 'API Provider');
      assert.deepInclude(result as object, { name: 'Thing', type: 'API Provider', status: 'FAILED', error: 'kaboom' });
    });
  });
});
