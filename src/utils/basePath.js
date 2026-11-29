'use strict'

// Sub-path hosting (PVTKRRX_BASE_PATH).
//
// Some hosts can only expose an app under a path on a shared hostname, e.g.
// Feral Hosting: https://alice.argus.feralhosting.com/pvtkrrx/ with nginx
//   location /pvtkrrx/ { proxy_pass http://127.0.0.1:PORT/; }
// The proxy STRIPS the prefix, so the app still receives /configure,
// /manifest.json, ... at its root. Only URLs the app EMITS (manifest, stream,
// file, install, configure links, redirects, and the paths the browser pages
// fetch) must carry the prefix.
//
// Contract: PVTKRRX_BASE_PATH=/pvtkrrx. Normalised to a leading slash, no
// trailing slash. Unset/empty/"/" means no prefix and today's behaviour.

const SAFE_SEGMENT = /^[A-Za-z0-9._~-]+$/
let warnedInvalid = ''

function normalizeBasePath(raw) {
  const text = String(raw || '').trim().replace(/\\/g, '/')
  if (!text) return ''
  const segments = text.split('/').filter(Boolean)
  if (segments.length === 0) return ''
  // Only plain URL-safe segments: the value is written into HTML, headers and
  // inline script, so anything else is refused rather than escaped.
  if (!segments.every(segment => SAFE_SEGMENT.test(segment) && segment !== '.' && segment !== '..')) {
    if (warnedInvalid !== text) {
      warnedInvalid = text
      console.warn(`[base-path] ignoring invalid PVTKRRX_BASE_PATH=${JSON.stringify(text)} (use plain segments like /pvtkrrx)`)
    }
    return ''
  }
  return `/${segments.join('/')}`
}

function readBasePathFromEnv(env = process.env) {
  return normalizeBasePath(env.PVTKRRX_BASE_PATH)
}

// Prefix a same-origin absolute path ("/x") with the base path. Leaves
// protocol-relative ("//host"), full URLs, relative paths and already
// prefixed paths alone.
function prefixAppPath(basePath, pathValue) {
  const value = String(pathValue ?? '')
  if (!basePath) return value
  if (!value.startsWith('/') || value.startsWith('//')) return value
  if (value === basePath || value.startsWith(`${basePath}/`) || value.startsWith(`${basePath}?`) || value.startsWith(`${basePath}#`)) {
    return value
  }
  return `${basePath}${value}`
}

// Append the base path to an origin-style base URL (no trailing slash).
function appendBasePath(baseUrl, basePath) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base || !basePath) return base
  if (base.endsWith(basePath)) return base
  return `${base}${basePath}`
}

// Rewrite same-origin absolute attribute URLs in served HTML:
// href="/x" src="/x" action="/x" -> "/pvtkrrx/x". Protocol-relative and full
// URLs are untouched.
function rewriteHtmlForBasePath(html, basePath) {
  const text = String(html || '')
  if (!basePath) return text
  return text
    .replace(/\b(href|src|action|poster)=(["'])\/(?!\/)/gi, (_match, attr, quote) => `${attr}=${quote}${basePath}/`)
    // Inline CSS: url("/x") / url('/x') / url(/x)
    .replace(/\burl\((["']?)\/(?!\/)/gi, (_match, quote) => `url(${quote}${basePath}/`)
}

// Inline head script: exposes the base path and prefixes same-origin absolute
// fetch() targets, so page scripts keep writing fetch('/api') unchanged.
function buildClientBasePathScript(basePath) {
  if (!basePath) return ''
  const json = JSON.stringify(basePath).replace(/</g, '\\u003c')
  return '<script>(function(){var b=' + json + ';' +
    'function p(u){if(typeof u!=="string"||u.charAt(0)!=="/"||u.charAt(1)==="/")return u;' +
    'if(u===b||u.indexOf(b+"/")===0||u.indexOf(b+"?")===0||u.indexOf(b+"#")===0)return u;return b+u;}' +
    'window.__PVTKRRX_BASE_PATH__=b;window.pvtkrrxAppPath=p;' +
    'var f=window.fetch;if(typeof f==="function"){window.fetch=function(i,o){return f.call(this,p(i),o);};}' +
    '})();</script>'
}

function applyBasePathToHtml(html, basePath) {
  if (!basePath) return String(html || '')
  const rewritten = rewriteHtmlForBasePath(html, basePath)
  const script = buildClientBasePathScript(basePath)
  const meta = `<meta name="pvtkrrx-base-path" content="${basePath}">`
  if (rewritten.includes('</head>')) {
    return rewritten.replace('</head>', `${meta}${script}</head>`)
  }
  return `${meta}${script}${rewritten}`
}

module.exports = {
  normalizeBasePath,
  readBasePathFromEnv,
  prefixAppPath,
  appendBasePath,
  rewriteHtmlForBasePath,
  buildClientBasePathScript,
  applyBasePathToHtml
}
