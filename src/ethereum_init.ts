import { ethers, AbstractProvider } from 'ethers';
import type { ProviderInfo, EthereumWalletClient } from './client.js';
import { createEthereumWalletClient } from './client';
import fetch, { Response } from 'node-fetch';

export interface EthereumIntegrationType {
  initialized: boolean;
  walletClient: EthereumWalletClient;
  serviceProviderInfo: ProviderInfo[];
  walletProviderInfo: ProviderInfo[];
  [key: string]: unknown; // Allow additional properties
}

export interface INTEGRATIONS {
  ethereum: EthereumIntegrationType;
  [key: string]: unknown; // Allow additional properties
}

interface ApiKeyTestInfo {
  url: string;
  headers?: Record<string, string>;
  responseHandler: (response: Response) => Promise<ProviderInfo>;
  provider: string;
}

export interface EthereumInitOptions {
  /** Delays (ms) before each retry of a failed startup provider test. Default: 500, 1500, 4000. */
  retryDelaysMs?: number[];
  /** Minimum time (ms) between lazy re-validations triggered by a failed live call. Default: 60000. */
  revalidateCooldownMs?: number;
  /** fetch implementation used for the Moralis and Etherscan key tests. */
  fetchFn?: typeof fetch;
  /** Always-on info logger used for the startup summary. Defaults to console.info. */
  logInfo?: (message: string) => void;
}

interface ValidationOutcome {
  results: ProviderInfo[];
  serviceProviders: ProviderInfo[];
  walletApis: ProviderInfo[];
}

const DEFAULT_RETRY_DELAYS_MS = [500, 1500, 4000];
const DEFAULT_REVALIDATE_COOLDOWN_MS = 60_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class EthereumInitializationService {
  private initialized: boolean = false;
  private ethereumIntegration: EthereumIntegrationType;
  private innerClient: EthereumWalletClient | null = null;
  private degraded: boolean = false;
  private revalidating: boolean = false;
  private lastValidationAt: number = 0;
  private attempts = new Map<string, number>();
  private retryDelaysMs: number[];
  private revalidateCooldownMs: number;
  private fetchFn: typeof fetch;
  private logInfo: (message: string) => void;

  constructor(
    private integrations: INTEGRATIONS,
    private logDebug: (message: string) => void,
    options: EthereumInitOptions = {},
  ) {
    this.logDebug = logDebug.bind(this);
    this.handleError = this.handleError.bind(this);
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.revalidateCooldownMs = options.revalidateCooldownMs ?? DEFAULT_REVALIDATE_COOLDOWN_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logInfo = options.logInfo ?? ((message: string) => console.info(message));
    // TODO: this could us a little more error handling
    integrations.ethereum.initialized = false;
    this.ethereumIntegration = integrations.ethereum;
  }

  async initialize(): Promise<EthereumIntegrationType> {
    if (this.initialized) {
      return this.ethereumIntegration;
    }

    try {
      const outcome = await this.validateAPIKeys();
      this.checkFailOnError(outcome);
      this.applyOutcome(outcome, 'startup');
      // Hand out a stable facade so a later re-validation can swap the real client underneath it.
      this.ethereumIntegration.walletClient = this.buildClientFacade();
      this.initialized = true;
      this.ethereumIntegration.initialized = true;
    } catch (error) {
      const errorMessage = this.getErrorMessage(error);
      console.error(`Unexpected error in Ethereum initialization: ${errorMessage}`);
      throw new Error(errorMessage);
    }

    return this.ethereumIntegration;
  }

  /**
   * Re-run the provider and API key tests and, if that finds more working providers than
   * the current client has, swap in a new client. Returns true when the client was replaced.
   * Never exits the process, even when DEBUG_ETHEREUM_FAIL_ON_ERROR is set.
   */
  async revalidate(): Promise<boolean> {
    if (this.revalidating) return false;
    this.revalidating = true;
    try {
      const outcome = await this.validateAPIKeys();
      const current =
        this.ethereumIntegration.serviceProviderInfo.length + this.ethereumIntegration.walletProviderInfo.length;
      const next = outcome.serviceProviders.length + outcome.walletApis.length;
      if (next > current) {
        this.applyOutcome(outcome, 'revalidation');
        return true;
      }
      this.degraded = this.hasRetestableFailure(outcome.results);
      return false;
    } finally {
      this.lastValidationAt = Date.now();
      this.revalidating = false;
    }
  }

  private maybeRevalidate(error: unknown): void {
    const message = this.getErrorMessage(error);
    if (!this.degraded || this.revalidating || message.includes('Invalid wallet address')) return;
    if (Date.now() - this.lastValidationAt < this.revalidateCooldownMs) return;
    this.revalidate().catch((err) => {
      this.logDebug(`Provider re-validation failed: ${this.sanitize(this.getErrorMessage(err))}`);
    });
  }

  private buildClientFacade(): EthereumWalletClient {
    const current = () => this.innerClient as EthereumWalletClient;
    return {
      getBalances: async (walletAddress, negligibleBalanceThreshold) => {
        try {
          return await current().getBalances(walletAddress, negligibleBalanceThreshold);
        } catch (error) {
          this.maybeRevalidate(error);
          throw error;
        }
      },
      getWeiBalance: (walletAddress, provider) => current().getWeiBalance(walletAddress, provider),
      getChainId: (provider) => current().getChainId(provider),
      getTokensBalance: (walletAddress, tokens, providerInfo) =>
        current().getTokensBalance(walletAddress, tokens, providerInfo),
      discoverTokensHybrid: (walletAddress, chainId) => current().discoverTokensHybrid(walletAddress, chainId),
    };
  }

  private async validateAPIKeys(): Promise<ValidationOutcome> {
    try {
      this.warnAboutLegacyKeys();

      this.logDebug('Starting background testing of private providers and API keys');
      this.attempts.clear();
      // This is a well known test Ethereum wallet address
      const testAddress = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
      const missingKeyResults: ProviderInfo[] = [];
      let wrappedProviderPromises: Promise<ProviderInfo>[] = [];

      // Prepare private provider tests
      const privateProviders = this.getPrivateProviders();
      if (privateProviders.length === 0) {
        this.logDebug('No Ethereum service provider keys (ALCHEMY_API_KEY or INFURA_API_KEY) are set.');
        missingKeyResults.push({
          type: 'Service Provider',
          name: 'Ethereum Service Providers',
          status: 'FAILED',
          error: 'Missing required Ethereum service provider keys (ALCHEMY_API_KEY or INFURA_API_KEY)',
        });
      } else {
        wrappedProviderPromises = privateProviders.map((provider) =>
          this.wrapPromise(
            this.withRetry(provider.name, () => this.testProvider(provider, testAddress)),
            provider.name,
            'Service Provider',
          ),
        );
      }

      //Prepare API Key Tests
      let wrappedApiKeyPromises: Promise<ProviderInfo>[] = [];
      const apiKeys = this.getWalletTokenApiKeyTestInfo(testAddress);
      if (apiKeys.length === 0) {
        missingKeyResults.push({
          type: 'API Provider',
          name: 'API Keys',
          status: 'FAILED',
          error: 'Missing required wallet token API keys (ETHERSCAN_API_KEY or MORALIS_API_KEY)',
        });
      } else {
        wrappedApiKeyPromises = apiKeys.map((apiKeyTestInfo) =>
          this.wrapPromise(
            this.withRetry(apiKeyTestInfo.provider, () => this.testApiKey(apiKeyTestInfo)),
            apiKeyTestInfo.provider,
            'API Provider',
          ),
        );
      }

      // Run all tests in parallel, including the results
      const results = await Promise.all([...missingKeyResults, ...wrappedProviderPromises, ...wrappedApiKeyPromises]);

      return {
        results,
        serviceProviders: results.filter((r) => r.status === 'SUCCESS' && r.type === 'Service Provider'),
        walletApis: results.filter((r) => r.status === 'SUCCESS' && r.type === 'API Provider'),
      };
    } catch (error) {
      const errorMessage = this.getErrorMessage(error);
      console.error(`Unexpected error in Ethereum initialization: ${errorMessage}`);
      throw new Error(errorMessage);
    }
  }

  // A rejected test becomes a FAILED ProviderInfo with a clean reason, never a result-shaped error object.
  private wrapPromise(
    promise: Promise<ProviderInfo>,
    name: string,
    type: 'Service Provider' | 'API Provider',
  ): Promise<ProviderInfo> {
    return promise.then(
      (result) => result,
      (error) => this.handleError(name, error, type),
    );
  }

  // Retry a failed provider test with backoff. Auth failures will not recover, so they are not retried.
  private async withRetry(name: string, test: () => Promise<ProviderInfo>): Promise<ProviderInfo> {
    let result = await test();
    let attempts = 1;
    for (const delay of this.retryDelaysMs) {
      if (result.status === 'SUCCESS' || !this.isRetryable(result.error)) break;
      this.logDebug(`${name} test failed (${result.error}); retrying in ${delay}ms`);
      await sleep(delay);
      result = await test();
      attempts++;
    }
    this.attempts.set(name, attempts);
    return result;
  }

  private isRetryable(reason?: string): boolean {
    return !(reason && (reason.startsWith('Authentication failed') || reason.startsWith('Access forbidden')));
  }

  private hasRetestableFailure(results: ProviderInfo[]): boolean {
    // Missing keys and rejected keys (401/403) will not recover on their own, so re-testing them is pointless.
    return results.some(
      (r) => r.status === 'FAILED' && !r.error?.startsWith('Missing required') && this.isRetryable(r.error),
    );
  }

  // Preserves DEBUG_ETHEREUM_FAIL_ON_ERROR: exit when any configured or required provider or key failed.
  private checkFailOnError(outcome: ValidationOutcome): void {
    if (process.env.DEBUG_ETHEREUM_FAIL_ON_ERROR !== 'true') return;
    if (outcome.results.some((r) => r.status === 'FAILED') || outcome.walletApis.length === 0) {
      this.logDebug('DEBUG_ETHEREUM_FAIL_ON_ERROR is set to true. Exiting...');
      process.exit(1);
    }
  }

  // Record the outcome, build the wallet client and log the startup summary.
  // Wallet API keys (Moralis, Etherscan) are kept even if every RPC provider failed.
  private applyOutcome(outcome: ValidationOutcome, trigger: 'startup' | 'revalidation'): void {
    const { results, serviceProviders, walletApis } = outcome;
    const failed = results.filter((r) => r.status === 'FAILED');
    const publicFallback = serviceProviders.length === 0;

    this.ethereumIntegration.serviceProviderInfo = serviceProviders;
    this.ethereumIntegration.walletProviderInfo = walletApis;

    if (failed.length > 0) {
      this.logDebug(`Provider validation failed: ${failed.map((p) => `${p.name}: ${p.error}`).join(', ')}`);
    }
    if (publicFallback) {
      console.log('[DEBUG_ETHEREUM] Will continue with the public provider. THIS IS NOT RECOMMENDED!');
    } else if (failed.some((p) => p.type === 'Service Provider' && !p.error?.startsWith('Missing required'))) {
      this.logDebug(`Continuing with ${serviceProviders[0].name} as primary provider and no secondary provider.`);
    }
    if (walletApis.length === 0) {
      this.logDebug(
        '[DEBUG_ETHEREUM] Will continue without wallet API keys. THIS MAY LEAD TO ETHEREUM SERVICE PROVIDER RATE LIMITING!',
      );
    }

    this.innerClient = createEthereumWalletClient(serviceProviders, walletApis);
    this.logDebug(
      publicFallback
        ? 'Ethereum initialized with public provider(s)'
        : 'Ethereum initialized with supplied provider(s)',
    );
    this.degraded = this.hasRetestableFailure(results);
    this.lastValidationAt = Date.now();
    this.logSummary(outcome, trigger, publicFallback);
  }

  // One structured, always-on line per boot. Contains provider names and clean error reasons only, never key material.
  private logSummary(outcome: ValidationOutcome, trigger: string, publicFallback: boolean): void {
    const summary = {
      event: 'ethereum_init_summary',
      trigger,
      dyno: process.env.DYNO || undefined,
      providers: outcome.results.map((r) => ({
        name: r.name,
        type: r.type,
        status: r.status,
        reason: r.status === 'FAILED' ? this.sanitize(r.error ?? 'unknown') : undefined,
        attempts: this.attempts.get(r.name),
      })),
      selectedServiceProviders: outcome.serviceProviders.map((r) => r.name),
      selectedWalletApis: outcome.walletApis.map((r) => r.name),
      publicProviderFallback: publicFallback,
    };
    this.logInfo(`[ethereum-init] ${JSON.stringify(summary)}`);
  }

  // Add a utility function for error handling
  private handleError(providerName: string, error: Error, type: 'Service Provider' | 'API Provider'): ProviderInfo {
    const errorMessage = this.sanitize(this.getCleanErrorMessage(error));
    this.logDebug(`${providerName} test: FAILED - ${errorMessage}`);
    return {
      type,
      name: providerName,
      status: 'FAILED',
      error: errorMessage,
    };
  }

  // Check if the provider is valid and create a wallet client if it is
  private async testProvider(
    providerInfo: {
      name: string;
      provider: AbstractProvider;
      apiKey?: string;
    },
    testAddress: string,
  ): Promise<ProviderInfo> {
    try {
      const balance = await providerInfo.provider.getBalance(testAddress);
      const network = await providerInfo.provider.getNetwork();

      this.logDebug(`${providerInfo.name} API key test: SUCCESS - Network: ${network.name}, Test Balance returned.`);

      return {
        type: 'Service Provider',
        provider: providerInfo.provider,
        name: providerInfo.name,
        status: 'SUCCESS',
        network: network.name,
        balance: balance.toString(),
        apiKey: providerInfo.apiKey,
      };
    } catch (error) {
      return this.handleError(providerInfo.name, error as Error, 'Service Provider');
    }
  }

  // Check if a wallet token API key is valid
  private async testApiKey(apiKeyTestInfo: ApiKeyTestInfo): Promise<ProviderInfo> {
    try {
      let response: Response;
      if (apiKeyTestInfo.headers) {
        response = await this.fetchFn(apiKeyTestInfo.url, {
          headers: apiKeyTestInfo.headers,
        });
      } else {
        response = await this.fetchFn(apiKeyTestInfo.url);
      }
      return await apiKeyTestInfo.responseHandler(response);
    } catch (error) {
      return this.handleError(apiKeyTestInfo.provider, error as Error, 'API Provider');
    }
  }

  // Helper function to extract clean error messages from API key tests
  private getCleanErrorMessage = (error: unknown): string => {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Extract just the essential error information
    if (errorMessage.includes('401')) {
      return 'Authentication failed - invalid API key';
    } else if (errorMessage.includes('403')) {
      return 'Access forbidden - check API key permissions';
    } else if (errorMessage.includes('429') || errorMessage.includes('rate limit')) {
      return 'Rate limit exceeded - try again later';
    } else if (errorMessage.includes('network') || errorMessage.includes('connection')) {
      return 'Network connection error';
    } else if (errorMessage.includes('timeout')) {
      return 'Request timed out';
    } else {
      // For other errors, take just the first meaningful part
      const firstLine = errorMessage.split('\n')[0];
      // Remove verbose details and keep just the core message
      if (firstLine.includes('server response')) {
        const match = firstLine.match(/server response (\d+)/);
        if (match) {
          return `Server error ${match[1]}`;
        }
      }
      return firstLine;
    }
  };

  // Remove anything that could carry key material from an error message: configured key values,
  // apikey= query parameters and URLs (provider URLs embed the key in the path).
  private sanitize(message: string): string {
    let clean = message;
    for (const name of ['ALCHEMY_API_KEY', 'INFURA_API_KEY', 'ETHERSCAN_API_KEY', 'MORALIS_API_KEY']) {
      const value = process.env[name];
      if (value) clean = clean.split(value).join('[redacted]');
    }
    return clean
      .replace(/apikey=[^&\s"]+/gi, 'apikey=[redacted]')
      .replace(/https?:\/\/[^\s"')]+/gi, '[url]')
      .slice(0, 300);
  }

  private warnAboutLegacyKeys(): void {
    if (process.env.DEBUG_ETHEREUM) {
      if (process.env.INFURA_PROJECT_ID || process.env.INFURA_PROJECT_SECRET) {
        this.logDebug(
          '[DEBUG_ETHEREUM] Found an Infura API Project ID and/or Secret. Replace this with INFURA_API_KEY.',
        );
        if (process.env.DEBUG_ETHEREUM_FAIL_ON_ERROR === 'true') {
          this.logDebug('Remove unused INFURA_PROJECT_ID and INFURA_PROJECT_SECRET from your environment variables.');
          this.logDebug('DEBUG_ETHEREUM_FAIL_ON_ERROR is set to true. Exiting...');
          process.exit(1);
        }
      }

      if (process.env.POCKET_API_KEY) {
        this.logDebug('[DEBUG_ETHEREUM] Found a Pocket API key. Pocket is no longer recommended as a service node.');
        if (process.env.DEBUG_ETHEREUM_FAIL_ON_ERROR === 'true') {
          this.logDebug('Remove unused POCKET_API_KEY from your environment variables.');
          this.logDebug('DEBUG_ETHEREUM_FAIL_ON_ERROR is set to true. Exiting...');
          process.exit(1);
        }
      }
    }
  }

  // Helper to get the private providers from the environment variables
  private getPrivateProviders(): Array<{
    name: string;
    provider: AbstractProvider;
  }> {
    const providers = [];

    if (process.env.ALCHEMY_API_KEY) {
      const alchemyProvider = new ethers.AlchemyProvider('mainnet', process.env.ALCHEMY_API_KEY);
      providers.push({ name: 'Alchemy', provider: alchemyProvider, apiKey: process.env.ALCHEMY_API_KEY });
      this.logDebug('Found an Alchemy key');
    }

    if (process.env.INFURA_API_KEY) {
      const infuraProvider = new ethers.InfuraProvider('mainnet', process.env.INFURA_API_KEY);
      providers.push({ name: 'Infura', provider: infuraProvider, apiKey: process.env.INFURA_API_KEY });
      this.logDebug('Found an Infura key');
    }

    return providers;
  }

  // Helper to get the array of wallet token API key tests
  private getWalletTokenApiKeyTestInfo(testAddress: string): ApiKeyTestInfo[] {
    const apiKeyTestInfo: ApiKeyTestInfo[] = [];
    if (process.env.ETHERSCAN_API_KEY || process.env.MORALIS_API_KEY) {
      if (process.env.MORALIS_API_KEY) {
        this.logDebug('Found a Moralis key');
        apiKeyTestInfo.push({
          provider: 'Moralis',
          url: `https://deep-index.moralis.io/api/v2/${testAddress}/balance`,
          headers: { 'X-API-Key': process.env.MORALIS_API_KEY },
          responseHandler: this.handleMoralisResponse,
        });
      }
      if (process.env.ETHERSCAN_API_KEY) {
        this.logDebug('Found an Etherscan key');
        apiKeyTestInfo.push({
          provider: 'Etherscan',
          url: `https://api.etherscan.io/v2/api?chainid=1&module=account&action=balance&address=${testAddress}&tag=latest&apikey=${process.env.ETHERSCAN_API_KEY}`,
          responseHandler: this.handleEtherscanResponse,
        });
      }
    }
    return apiKeyTestInfo;
  }

  // Define handlers to validate response from Wallet API requests
  // Use arrow functions to bind 'this' to the class instance
  private handleMoralisResponse = async (response: Response): Promise<ProviderInfo> => {
    if (!response.ok) {
      throw new Error(`Moralis API error: ${response.status} ${response.statusText}`);
    }
    this.logDebug('Moralis API key test: SUCCESS');
    return { type: 'API Provider', name: 'Moralis', status: 'SUCCESS', apiKey: process.env.MORALIS_API_KEY };
  };

  private handleEtherscanResponse = async (response: Response): Promise<ProviderInfo> => {
    const data = await response.json();
    if (data.status === '0' && data.message === 'NOTOK') {
      throw new Error(`Etherscan V2 API error: ${data.result}`);
    }
    this.logDebug('Etherscan API key test: SUCCESS');
    return {
      type: 'API Provider',
      name: 'Etherscan',
      status: 'SUCCESS',
      apiKey: process.env.ETHERSCAN_API_KEY,
    };
  };

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    return String(error);
  }
}

export default EthereumInitializationService;
