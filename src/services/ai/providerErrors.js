import { AppError } from '../../utils/AppError.js';

export function providerFailure(name, status) {
  // Never include upstream response bodies: they may contain transcript data.
  if (status === 402 || status === 429) {
    return new AppError(`${name} AI usage limit reached or temporarily unavailable. Contact your administrator or try again later. Your recording is preserved.`, 429);
  }
  if (status === 401 || status === 403) return new AppError(`${name} API credentials or model access are not configured correctly. Contact your administrator.`, 502);
  return new AppError(`${name} returned an error (${status}). Your recording is preserved; reprocess when the service is available.`, 502);
}
