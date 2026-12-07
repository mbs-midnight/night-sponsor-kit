// The NIGHT Estimator's GET /api/estimate (API version 2). Read-only, no auth.
import { RemoteError, requestJson, type Fetcher } from '../http.js';
import { UsageError } from '../networks.js';

export const DEFAULT_ESTIMATOR_BASE = 'https://night-fee-estimator.vercel.app';
export const SUPPORTED_API_VERSION = '2';

/** What the kit reads from an answer. Field names are the estimator's own. */
export interface Estimate {
  ok: true;
  recommendedNight: number;
  sizedBy: string;
  constraints: Record<string, number>;
  dailyDustBurn: number;
  dailyDustGeneration: number;
  wallets: {
    txInFlightAtPeak: number;
    walletCount: number;
    utxoCountPerWallet: number;
    utxoCount: number;
    nightPerWallet: number;
    nightPerUtxo: number;
    dustPerUtxoWhenFull: number;
    largestFeeDust: number;
  };
  reservoir: {
    fullDust: number;
    usedByWorstStretchDust: number;
    refillHours: number;
    runwayDaysWithoutGeneration: number;
  };
  warnings: { code: string; message: string }[];
  parameters: {
    asOfBlock: number;
    asOfDate: string;
    network: string;
    ledger: string;
    dust: { dustCapPerNight: number; dustPerNightPerDay: number; timeToCapSeconds: number };
  };
  modelVersion: string;
  apiVersion: string;
  pageUrl: string;
  notes?: string[];
  commit?: string;
}

/**
 * The API URL for what the user gave: an API URL, a page URL (the estimator's
 * shareable link), or a bare query string such as "tx=call_light:300".
 * A bare query goes to `base` (ESTIMATOR_URL or the default).
 */
export function resolveEstimatorUrl(arg: string, base = DEFAULT_ESTIMATOR_BASE): string {
  const a = arg.trim();
  let url: URL;
  if (/^https?:\/\//i.test(a)) {
    url = new URL(a);
  } else if (/^\??[a-z]+=/i.test(a)) {
    url = new URL(base);
    url.search = a.startsWith('?') ? a : `?${a}`;
  } else {
    throw new UsageError(`"${arg}" is not an estimator URL. Give the NIGHT Estimator's link (${DEFAULT_ESTIMATOR_BASE}/?tx=…) or its query (tx=call_light:300).`);
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new UsageError(`the estimator URL must use https: ${url.href}`);
  }
  if (!url.searchParams.has('tx')) {
    throw new UsageError('the estimator URL has no tx= parameter, so it would size the estimator\'s default workload, not yours. Copy the link from the estimator page after entering your transactions.');
  }
  // The page and the API share the query string; only the path differs.
  const prefix = url.pathname.replace(/\/api\/estimate\/?$/, '').replace(/\/[^/]*\.[a-z]+$/i, '').replace(/\/+$/, '');
  url.pathname = `${prefix}/api/estimate`;
  url.hash = '';
  return url.href;
}

interface ErrorAnswer {
  ok?: false;
  errors?: string[];
  error?: { code?: string; message?: string } | string;
  apiVersion?: string;
}

export async function fetchEstimate(fetcher: Fetcher, apiUrl: string): Promise<Estimate> {
  const { status, body } = await requestJson<Estimate | ErrorAnswer>(fetcher, apiUrl, { headers: { Accept: 'application/json' } });
  const version = (body as { apiVersion?: string }).apiVersion;
  if (version !== SUPPORTED_API_VERSION) {
    throw new RemoteError(`the NIGHT Estimator answered API version ${version ?? '(none)'}; this kit reads version ${SUPPORTED_API_VERSION}. Update the kit, or point it at an estimator on API version ${SUPPORTED_API_VERSION}.`);
  }
  if (!body.ok) {
    const e = body as ErrorAnswer;
    const why = e.errors?.join('; ') ?? (typeof e.error === 'string' ? e.error : e.error?.message ?? `HTTP ${status}`);
    throw new EstimateRefused(`the NIGHT Estimator could not size these inputs: ${why}`);
  }
  return body;
}

/** The estimator answered, but with no estimate: a finding about the inputs (exit 2). */
export class EstimateRefused extends Error {}
