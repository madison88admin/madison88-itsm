exports.handler = async (event) => {
  const configuredBackend = process.env.BACKEND_URL || 'https://api.madison88.com';
  const backend = configuredBackend.endsWith('/')
    ? configuredBackend.slice(0, -1)
    : configuredBackend;

  // Support both path-based (/:splat) and query-based (?path=) routing
  let apiPath = '';
  if (event.queryStringParameters?.path) {
    apiPath = event.queryStringParameters.path;
  } else if (event.path) {
    const fnPrefix = '/.netlify/functions/proxy-api';
    apiPath = event.path.startsWith(fnPrefix)
      ? event.path.slice(fnPrefix.length + 1)
      : (event.path.startsWith('/') ? event.path.slice(1) : event.path);
  }

  // Strip /api prefix if present to avoid doubling (/api/api/auth/login)
  if (apiPath.startsWith('api/')) {
    apiPath = apiPath.slice(4);
  }

  const query = new URLSearchParams(event.queryStringParameters || {});
  query.delete('path');
  const isUpload = apiPath.startsWith('uploads/');
  const isSocket = apiPath === 'socket.io' || apiPath.startsWith('socket.io/');
  const isHealth = apiPath === 'health';
  const target = `${backend}${isUpload || isSocket || isHealth ? '' : '/api'}/${apiPath}${query.toString() ? `?${query}` : ''}`;

  console.log('[proxy-api]', { method: event.httpMethod, rawPath: event.path, apiPath, target });

  const headers = { ...(event.headers || {}) };
  delete headers.host;
  const init = { method: event.httpMethod, headers, redirect: 'follow' };
  if (!['GET', 'HEAD'].includes(event.httpMethod)) init.body = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64') : (event.body || '');
  let response;
  try {
    response = await fetch(target, init);
  } catch (error) {
    console.error('[proxy-api] upstream fetch failed', {
      target,
      error: error?.message || String(error),
    });
    return {
      statusCode: 502,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
      body: JSON.stringify({
        status: 'error',
        message: 'Unable to reach the ITSM backend',
      }),
    };
  }
  const responseHeaders = Object.fromEntries(response.headers.entries());
  const combinedSetCookie = response.headers.get('set-cookie');
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];

  // The upstream fetch runtime may transparently decode Brotli/gzip, while
  // Netlify will encode the function response again. Forwarding the upstream
  // transport headers in that case makes browsers try to decode an already
  // decoded body and results in ERR_CONTENT_DECODING_FAILED (often reported
  // as a misleading 200 response). Let Netlify own these headers.
  delete responseHeaders['content-encoding'];
  delete responseHeaders['content-length'];
  delete responseHeaders['transfer-encoding'];
  delete responseHeaders.connection;

  // Netlify needs Set-Cookie forwarded explicitly so the browser can retain
  // the HttpOnly auth cookie issued by the VPS backend. Use multiValueHeaders
  // when the runtime exposes multiple Set-Cookie values; keep a fallback for
  // runtimes that only expose a combined header.
  delete responseHeaders['set-cookie'];

  const result = {
    statusCode: response.status,
    headers: responseHeaders,
    body: Buffer.from(await response.arrayBuffer()).toString('base64'),
    isBase64Encoded: true,
  };

  if (setCookies.length > 0) {
    result.multiValueHeaders = { 'set-cookie': setCookies };
  } else if (combinedSetCookie) {
    result.headers['set-cookie'] = combinedSetCookie;
  }

  return result;
};
