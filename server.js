require('dotenv').config();

const express = require('express');
const session = require('express-session');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const fetch = require('node-fetch');
const path = require('path');
const morgan = require('morgan');

const app = express();

function log(level, message, meta) {
  const ts = new Date().toISOString();
  const metaStr = meta ? ' ' + JSON.stringify(meta) : '';
  console.log('[' + ts + '] [' + level.toUpperCase() + '] ' + message + metaStr);
}

log('info', 'SERP_API_KEY:', { configured: !!process.env.SERP_API_KEY });
log('info', 'Google OAuth:', { configured: !!process.env.GOOGLE_CLIENT_ID });

app.set('trust proxy', true);

app.use(morgan(':remote-addr [:date[iso]] ":method :url HTTP/:http-version" :status :res[content-length] - :response-time ms'));

app.use(session({
  secret: process.env.SESSION_SECRET || 'chromish-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

app.use(passport.initialize());
app.use(passport.session());

const searchCache = new Map();
const CACHE_TTL = 60 * 60 * 1000;
const pendingRequests = new Map();

function getCached(key) {
  const entry = searchCache.get(key);
  if (entry && (Date.now() - entry.timestamp) < CACHE_TTL) {
    log('debug', 'Cache hit', { key });
    return entry.data;
  }
  if (entry) {
    searchCache.delete(key);
    log('debug', 'Cache entry expired, removed', { key });
  }
  log('debug', 'Cache miss', { key });
  return null;
}

function setCache(key, data) {
  searchCache.set(key, { data, timestamp: Date.now() });
  log('debug', 'Cache set', { key, size: searchCache.size });
}

function dedupRequest(key, fetchFn) {
  if (pendingRequests.has(key)) {
    log('debug', 'Dedup: reusing pending request', { key });
    return pendingRequests.get(key);
  }
  log('debug', 'Dedup: starting new request', { key });
  const promise = fetchFn().finally(() => {
    pendingRequests.delete(key);
    log('debug', 'Dedup: request completed, removed from pending', { key });
  });
  pendingRequests.set(key, promise);
  return promise;
}

function clearExpiredCache() {
  const now = Date.now();
  const before = searchCache.size;
  for (const [key, entry] of searchCache) {
    if ((now - entry.timestamp) >= CACHE_TTL) searchCache.delete(key);
  }
  const removed = before - searchCache.size;
  if (removed > 0) log('info', 'Cache cleanup', { removed, remaining: searchCache.size });
}
setInterval(clearExpiredCache, 15 * 60 * 1000);

const AWOOG_SITES = [
  'pornhub.com', 'xvideos.com', 'xhamster.com', 'redtube.com',
  'youporn.com', 'spankbang.com', 'xnxx.com', 'onlyfans.com',
  'bunkr.su', 'bunkrr.su', 'cyberdrop.me', 'fapello.su',
  'simpcity.su', 'f95zone.to', 'kemono.su', 'coomer.su',
  'nhentai.net', 'rule34.xxx', 'e-hentai.org', 'exhentai.org',
  'motherless.com', 'erome.com', 'thothub.to', 'nudevista.com',
  'tnaflix.com', 'eporner.com', 'xgroovy.com', 'porntrex.com',
  'hclips.com', 'upornia.com', 'sxyprn.com'
];

function awoogifyQuery(query) {
  if (!query) return query;
  const siteFilter = AWOOG_SITES.map(s => 'site:' + s).join(' OR ');
  return '(' + siteFilter + ') ' + query;
}

if (process.env.GOOGLE_CLIENT_ID) {
  passport.serializeUser((user, done) => { log('debug', 'OAuth: serializeUser', { id: user.profile.id }); done(null, user); });
  passport.deserializeUser((user, done) => { log('debug', 'OAuth: deserializeUser', { id: user.profile.id }); done(null, user); });

  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: process.env.GOOGLE_CALLBACK_URL
  }, (accessToken, refreshToken, profile, done) => {
    log('info', 'OAuth: user authenticated', { displayName: profile.displayName, id: profile.id });
    done(null, { profile, accessToken, refreshToken });
  }));

  app.get('/auth/google', (req, res, next) => {
    log('info', 'OAuth: starting Google login');
    passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
  });

  app.get('/auth/google/callback', passport.authenticate('google', { failureRedirect: '/' }), (req, res) => {
    log('info', 'OAuth: callback success');
    res.redirect('/');
  });

  app.get('/api/logout', (req, res) => {
    log('info', 'OAuth: logout');
    req.logout(() => { res.redirect('/'); });
  });

  app.get('/api/me', (req, res) => {
    const loggedIn = req.isAuthenticated();
    log('debug', 'API /api/me', { loggedIn });
    if (loggedIn) {
      res.json({
        loggedIn: true,
        name: req.user.profile.displayName,
        email: req.user.profile.emails && req.user.profile.emails[0] ? req.user.profile.emails[0].value : null,
        picture: req.user.profile.photos && req.user.profile.photos[0] ? req.user.profile.photos[0].value : null
      });
    } else {
      res.json({ loggedIn: false });
    }
  });
} else {
  log('info', 'OAuth: not configured, skipping Google strategy');
  app.get('/api/me', (req, res) => {
    res.json({ loggedIn: false, configured: false });
  });
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/search', async (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) {
    log('warn', 'Search: missing query');
    return res.status(400).json({ error: 'Missing query' });
  }
  const page = parseInt(req.query.page) || 0;
  const awooga = req.query.awooga === '1';

  log('info', 'Search request', { query, page, awooga });

  const effectiveQuery = awooga ? awoogifyQuery(query) : query;
  const cacheKey = 'web:' + (awooga ? 'aw:' : '') + effectiveQuery.toLowerCase() + ':p' + page;
  const cached = getCached(cacheKey);
  if (cached) {
    log('info', 'Search: returning cached result', { query: effectiveQuery, page });
    return res.json({ ...cached, cached: true });
  }

  try {
    const result = await dedupRequest(cacheKey, async () => {
      const params = new URLSearchParams({
        engine: 'google',
        q: effectiveQuery,
        api_key: process.env.SERP_API_KEY,
        safe: 'off',
        num: '20'
      });
      if (page > 0) params.set('start', String(page * 10));
      log('debug', 'Search: fetching from SerpAPI', { engine: 'google', query: effectiveQuery, page });
      const serpUrl = 'https://serpapi.com/search?' + params.toString();
      const response = await fetch(serpUrl);
      log('debug', 'Search: SerpAPI response', { status: response.status });
      const data = await response.json();

      const searchInfo = data.search_information ? {
        total_results: data.search_information.total_results,
        time_taken: data.search_information.time_taken_displayed
      } : null;

      const organic = (data.organic_results || []).map(r => ({
        title: r.title,
        link: r.link,
        snippet: r.snippet,
        displayed_link: r.displayed_link,
        sitelinks: (r.sitelinks || {}).inline || (r.sitelinks || {}).expanded || null,
        rich_snippet: r.rich_snippet || null,
        position: r.position
      }));

      const knowledge = data.knowledge_graph ? {
        title: data.knowledge_graph.title,
        type: data.knowledge_graph.type,
        description: data.knowledge_graph.description,
        source: data.knowledge_graph.source,
        image: data.knowledge_graph.image,
        attributes: data.knowledge_graph.attributes || null
      } : null;

      const answerBox = data.answer_box ? {
        type: data.answer_box.type,
        title: data.answer_box.title,
        answer: data.answer_box.answer,
        snippet: data.answer_box.snippet,
        link: data.answer_box.link,
        source: data.answer_box.source
      } : null;

      const relatedQuestions = (data.related_questions || []).slice(0, 8).map(q => ({
        question: q.question,
        snippet: q.snippet,
        title: q.title,
        link: q.link
      }));

      const relatedSearches = (data.related_searches || []).slice(0, 8).map(s => ({
        query: s.query,
        link: s.link
      }));

      const inlineImages = (data.inline_images || []).slice(0, 12).map(img => ({
        thumbnail: img.thumbnail,
        link: img.link,
        source: img.source
      }));

      const pagination = data.serpapi_pagination ? {
        current: data.serpapi_pagination.current,
        next: data.serpapi_pagination.next,
        other_pages: data.serpapi_pagination.other_pages || {}
      } : null;

      const resultCount = organic.length;
      log('info', 'Search: results fetched', { query: effectiveQuery, resultCount, totalResults: searchInfo ? searchInfo.total_results : 'unknown' });

      return {
        query: effectiveQuery,
        awooga,
        searchInfo,
        organic,
        knowledge,
        answerBox,
        relatedQuestions,
        relatedSearches,
        inlineImages,
        pagination
      };
    });

    setCache(cacheKey, result);
    res.json({ ...result, cached: false });
  } catch (err) {
    log('error', 'Search failed', { error: err.message, stack: err.stack, query: effectiveQuery });
    res.status(500).json({ error: 'Search failed' });
  }
});

app.get('/api/image-search', async (req, res) => {
  const query = (req.query.q || '').trim();
  if (!query) {
    log('warn', 'Image search: missing query');
    return res.status(400).json({ error: 'Missing query' });
  }
  const page = parseInt(req.query.page) || 0;
  const awooga = req.query.awooga === '1';

  log('info', 'Image search request', { query, page, awooga });

  const effectiveQuery = awooga ? awoogifyQuery(query) : query;
  const cacheKey = 'img:' + (awooga ? 'aw:' : '') + effectiveQuery.toLowerCase() + ':p' + page;
  const cached = getCached(cacheKey);
  if (cached) {
    log('info', 'Image search: returning cached result', { query: effectiveQuery, page });
    return res.json({ ...cached, cached: true });
  }

  try {
    const result = await dedupRequest(cacheKey, async () => {
      const params = new URLSearchParams({
        engine: 'google_images',
        q: effectiveQuery,
        api_key: process.env.SERP_API_KEY,
        safe: 'off'
      });
      if (page > 0) params.set('ijn', String(page));
      log('debug', 'Image search: fetching from SerpAPI', { engine: 'google_images', query: effectiveQuery, page });
      const serpUrl = 'https://serpapi.com/search?' + params.toString();
      const response = await fetch(serpUrl);
      log('debug', 'Image search: SerpAPI response', { status: response.status });
      const data = await response.json();

      const results = (data.images_results || []).map(r => ({
        title: r.title,
        original: r.original,
        thumbnail: r.thumbnail,
        link: r.link,
        source: r.source,
        source_logo: r.source_logo,
        position: r.position
      }));

      log('info', 'Image search: results fetched', { query: effectiveQuery, resultCount: results.length });

      return { query: effectiveQuery, results, awooga };
    });

    setCache(cacheKey, result);
    res.json({ ...result, cached: false });
  } catch (err) {
    log('error', 'Image search failed', { error: err.message, stack: err.stack, query: effectiveQuery });
    res.status(500).json({ error: 'Image search failed' });
  }
});

app.get('/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) {
    log('warn', 'Proxy: missing url parameter');
    return res.status(400).send('Missing url parameter');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    log('warn', 'Proxy: invalid URL', { url: targetUrl });
    return res.status(400).send('Invalid URL');
  }

  log('info', 'Proxy request', { url: targetUrl, hostname: parsedUrl.hostname });

  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate'
    };

    if (req.isAuthenticated && req.isAuthenticated() && req.user && req.user.accessToken) {
      try {
        const hostname = parsedUrl.hostname.replace(/^www\./, '');
        const authDomains = ['google.com', 'youtube.com', 'reddit.com'];
        const matches = authDomains.some(d => hostname === d || hostname.endsWith('.' + d));
        if (matches) {
          headers['Authorization'] = 'Bearer ' + req.user.accessToken;
          log('debug', 'Proxy: added auth header', { hostname });
        }
      } catch {}
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      log('warn', 'Proxy: request timed out', { url: targetUrl });
      controller.abort();
    }, 30000);

    let response;
    try {
      response = await fetch(targetUrl, {
        headers,
        signal: controller.signal,
        redirect: 'follow',
        follow: 5
      });
    } finally {
      clearTimeout(timeout);
    }

    log('debug', 'Proxy: upstream response', { url: targetUrl, status: response.status, contentType: response.headers.get('content-type') });

    if (response.status >= 500) {
      log('error', 'Proxy: upstream server error', { url: targetUrl, status: response.status });
      return res.status(502).send('Upstream server error (' + response.status + ')');
    }
    if (response.status === 404) {
      log('warn', 'Proxy: not found', { url: targetUrl });
      return res.status(404).send('Page not found (404)');
    }
    if (response.status >= 400) {
      log('warn', 'Proxy: upstream client error', { url: targetUrl, status: response.status });
    }

    const responseContentType = response.headers.get('content-type') || '';
    const rawHeaders = response.headers.raw();

    res.set('X-Proxy-Original-URL', targetUrl);

    const isHtml = responseContentType.includes('text/html');
    const isCss = responseContentType.includes('text/css');

    if (isHtml || isCss) {
      for (const [key, values] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'content-type' || lower === 'x-frame-options' || lower === 'content-security-policy' ||
            lower === 'frame-ancestors' || lower === 'content-encoding' || lower === 'content-length') continue;
        for (const value of values) res.set(key, value);
      }
    } else {
      for (const [key, values] of Object.entries(rawHeaders)) {
        const lower = key.toLowerCase();
        if (lower === 'x-frame-options' || lower === 'content-security-policy' || lower === 'frame-ancestors') continue;
        for (const value of values) res.set(key, value);
      }
      log('debug', 'Proxy: piping binary response', { url: targetUrl, contentType: responseContentType });
      response.body.pipe(res);
      return;
    }

    const body = await response.text();

    if (isHtml) {
      const rewritten = rewriteHTML(body, targetUrl);
      log('debug', 'Proxy: HTML rewritten', { url: targetUrl, originalSize: body.length, rewrittenSize: rewritten.length });
      res.set('Content-Type', 'text/html');
      res.send(rewritten);
    } else {
      const rewritten = rewriteCSS(body, targetUrl);
      log('debug', 'Proxy: CSS rewritten', { url: targetUrl, originalSize: body.length, rewrittenSize: rewritten.length });
      res.set('Content-Type', 'text/css');
      res.send(rewritten);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      log('error', 'Proxy: timed out', { url: targetUrl });
      res.status(504).send('Gateway timeout - the upstream server took too long to respond');
    } else {
      log('error', 'Proxy error', { url: targetUrl, error: err.message, stack: err.stack, code: err.code });
      res.status(502).send('Proxy error: ' + (err.message || 'Unknown error'));
    }
  }
});

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeJs(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function resolveUrl(url, baseUrl) {
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return url;
  }
}

function rewriteHTML(html, originalUrl) {
  html = html.replace(/<\s*base\b[^>]*\/?\s*>/gi, '');

  const escUrl = escapeJs(originalUrl);
  const injection = '<base href="' + escapeHtml(originalUrl) + '">\n<script>' +
    '(function(){var b=\'' + escUrl + '\';function n(url){if(url&&/^https?:\\/\\//i.test(url)){parent.postMessage(JSON.stringify({type:"pb-navigate",url:url}),"*");}}' +
    'document.addEventListener("click",function(e){var a=e.target.closest("a");if(a&&a.href&&!/^(javascript|#)/i.test(a.getAttribute("href"))){e.preventDefault();e.stopPropagation();n(a.href);}},true);' +
    'document.addEventListener("submit",function(e){var f=e.target.closest("form");if(f&&f.action){e.preventDefault();e.stopPropagation();n(f.action);}},true);' +
    'var origPush=history.pushState;var origReplace=history.replaceState;' +
    'history.pushState=function(s,t,url){if(url&&/^https?:\\/\\//i.test(url))n(url);else origPush.apply(this,arguments);};' +
    'history.replaceState=function(s,t,url){if(url&&/^https?:\\/\\//i.test(url))n(url);else origReplace.apply(this,arguments);};' +
    'try{Object.defineProperty(window,"top",{get:function(){return window;},set:function(){}});}catch(e){}' +
    '})();' +
    '</script>';

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, '$&\n' + injection);
  } else {
    html = injection + '\n' + html;
  }

  html = html.replace(/<a\b([^>]+)>/gi, (match, attrs) => {
    const hrefMatch = attrs.match(/href\s*=\s*["'](https?:\/\/[^"']*)["']/i) || attrs.match(/href\s*=\s*(https?:\/\/[^\s>]+)/i);
    if (hrefMatch && !/data-pb-href/i.test(attrs)) {
      return '<a' + attrs + ' data-pb-href="' + hrefMatch[1] + '">';
    }
    return match;
  });

  html = html.replace(/<form\b([^>]+)>/gi, (match, attrs) => {
    const actionMatch = attrs.match(/action\s*=\s*["'](https?:\/\/[^"']*)["']/i) || attrs.match(/action\s*=\s*(https?:\/\/[^\s>]+)/i);
    if (actionMatch && !/data-pb-action/i.test(attrs)) {
      return '<form' + attrs + ' data-pb-action="' + actionMatch[1] + '">';
    }
    return match;
  });

  html = html.replace(/srcset\s*=\s*["']([^"']*)["']/gi, (match, srcset) => {
    const rewritten = srcset.replace(/([^\s,]+)(\s+\d+[wx])?/g, (m, url, desc) => {
      return resolveUrl(url, originalUrl) + (desc || '');
    });
    return 'srcset="' + rewritten + '"';
  });

  html = html.replace(/style\s*=\s*["']([^"']*)["']/gi, (match, style) => {
    const rewritten = style.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (m, url) => {
      return 'url(' + resolveUrl(url, originalUrl) + ')';
    });
    return 'style="' + rewritten + '"';
  });

  html = html.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (match, content) => {
    const rewritten = content.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (m, url) => {
      return 'url(' + resolveUrl(url, originalUrl) + ')';
    });
    return match.replace(content, rewritten);
  });

  return html;
}

function rewriteCSS(css, baseUrl) {
  return css.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/gi, (match, url) => {
    return 'url(' + resolveUrl(url, baseUrl) + ')';
  });
}

app.use((req, res) => {
  log('warn', '404 Not Found', { method: req.method, url: req.originalUrl });
  res.status(404).send('Not found');
});

app.use((err, req, res, next) => {
  log('error', 'Unhandled server error', { method: req.method, url: req.originalUrl, error: err.message, stack: err.stack });
  res.status(500).send('Internal server error');
});

process.on('uncaughtException', (err) => {
  log('error', 'Uncaught exception', { error: err.message, stack: err.stack });
  console.error(err);
});

process.on('unhandledRejection', (reason, promise) => {
  log('error', 'Unhandled rejection', { reason: reason && reason.message ? reason.message : String(reason) });
  console.error(reason);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  log('info', 'Chromish server started', { port: PORT, nodeVersion: process.version, env: process.env.NODE_ENV || 'development' });
});
