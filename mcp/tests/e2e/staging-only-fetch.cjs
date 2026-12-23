/**
 * Preload for staging E2E runs: every request to a totalreclaw.xyz host must go
 * to the staging relay, and carries `X-TotalReclaw-Test: true`.
 */
const STAGING_HOST = 'api-staging.totalreclaw.xyz';
const realFetch = globalThis.fetch;

globalThis.fetch = async function stagingOnlyFetch(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!url.hostname.endsWith('totalreclaw.xyz')) return realFetch(input, init);
  if (url.hostname !== STAGING_HOST) {
    throw new Error(`staging E2E: refused a request to ${url.hostname}`);
  }
  const request = new Request(input, init);
  request.headers.set('X-TotalReclaw-Test', 'true');
  return realFetch(request);
};
