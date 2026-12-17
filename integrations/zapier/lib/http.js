'use strict';

const { BASE_URL } = require('./config');

const addAuthHeader = (request, z, bundle) => {
  // The key goes to the Bodhinox Connect API and nowhere else.
  if (bundle.authData && bundle.authData.apiKey && request.url.startsWith(`${BASE_URL}/`)) {
    request.headers = { ...request.headers, Authorization: `Bearer ${bundle.authData.apiKey}`, 'Content-Type': 'application/json' };
  }
  return request;
};

const errorOf = (response) => {
  try {
    return JSON.parse(response.content).error || {};
  } catch {
    return {}; // not our JSON, e.g. a proxy's error page
  }
};

/** The only place a refused request becomes an error. `allowStatuses` on a request lets a caller handle one itself. */
const handleErrors = (response, z) => {
  const { status, request } = response;
  if (status < 400 || (request.allowStatuses || []).includes(status)) return response;
  const error = errorOf(response);
  const message = error.message || `Bodhinox Connect answered ${status}`;
  if (status === 401 || status === 403) throw new z.errors.Error(message, 'AuthenticationFailed', status);
  // The API's own per-key limit, checked before anything is done, so Zapier may repeat the step after the wait.
  if (status === 429) throw new z.errors.ThrottledError(message, Number(response.getHeader('retry-after')) || 60);
  throw new z.errors.Error(message, error.code || 'RequestFailed', status);
};

/** One API call; answers the whole response. */
const call = (z, method, path, options = {}) => z.request({ url: `${BASE_URL}${path}`, method, ...options });

/** One API call; answers what is under `data`. */
const callData = async (z, method, path, body, headers) => {
  const response = await call(z, method, path, { ...(body && { body }), ...(headers && { headers }) });
  return response.data.data;
};

module.exports = { addAuthHeader, handleErrors, call, callData };
