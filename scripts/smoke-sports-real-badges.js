#!/usr/bin/env node
// Real team badges + ticket-stub text fit (2026-12-08).
//
// 1. When SportsMeta answers /asset/default/poster/... with its OWN generated
//    glyph raster (x-sportsmeta-generated-asset: true), PVTKRRX must render the
//    poster itself so the team badges it already ships (Arsenal, Chelsea, NBA)
//    land on the poster. It must not depend on a SportsMeta EVENT-catalog hit.
//    The old code passed the generated raster straight through (glyphs only).
// 2. Ticket-stub text must not collide: the away name/label sits clear of the
//    away badge slot, long league names fit between their rules, and the
//    masthead detail line stays clear of the league-logo frame.
//
// Network is fully mocked: no live SportsMeta / CDN calls.

process.env.PVTKRRX_SPORTS_ARTWORK_DISK_CACHE = '0'

const assert = require('node:assert/strict')
const sharp = require('sharp')

const { normalizeSportsEventMetadata } = require('../src/utils/sportsEventNormalizer')
const { renderSportsPosterTemplateSvg } = require('../src/utils/sportsPosterTemplates')

const fetchLog = []

async function installFetchMock() {
  const generatedPoster = await sharp({ create: { width: 600, height: 900, channels: 4, background: '#e6dec9' } }).png().toBuffer()
  const badge = await sharp({ create: { width: 96, height: 96, channels: 4, background: '#c8102e' } }).png().toBuffer()
  global.fetch = async (input) => {
    const url = String(input?.url || input)
    fetchLog.push(url)
    const host = new URL(url).hostname
    if (/sportsmeta/i.test(host)) {
      if (url.includes('/asset/')) {
        return new Response(generatedPoster, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'x-sportsmeta-generated-asset': 'true',
            'x-sportsmeta-asset-class': 'default-svg',
            'x-sportsmeta-source': 'default-generator',
            'x-sportsmeta-generated-logo-mode': 'glyph'
          }
        })
      }
      if (url.includes('/catalog/')) {
        // Near-empty event catalog: the condition that broke badges live.
        return new Response(JSON.stringify({ metas: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } })
    }
    if (/\.png(?:$|\?)/i.test(url) || /espncdn|thesportsdb/i.test(host)) {
      return new Response(badge, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return new Response('not found', { status: 404 })
  }
}

function renderViaHandler(handleDefaultSportsArtwork, query) {
  return new Promise((resolve, reject) => {
    const headers = {}
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this },
      type(value) { headers['content-type'] = value; return this },
      set(key, value) { if (typeof key === 'object') Object.assign(headers, key); else headers[key] = value; return this },
      setHeader(key, value) { headers[String(key).toLowerCase()] = value },
      getHeader(key) { return headers[String(key).toLowerCase()] },
      send(body) { resolve({ status: this.statusCode, headers, body }) },
      end(body) { resolve({ status: this.statusCode, headers, body }) }
    }
    const req = {
      params: { variant: 'poster', sport: `${query.sport}.png` },
      query: { ...query, eventClass: 'team_fixture', seeders: '12', size: '4.0 GB', source: 'prowlarr', template: 'ticket-stub', v: `${Date.now()}-${Math.random()}` },
      headers: {},
      get() { return '' }
    }
    handleDefaultSportsArtwork(req, res, {}).catch(reject)
  })
}

async function checkRealBadges() {
  await installFetchMock()
  const { handleDefaultSportsArtwork } = require('../src/handlers/sportsArtworkProxy')
  const cases = [
    { name: 'EPL Arsenal v Chelsea', sport: 'football', league: 'English Premier League', title: 'Arsenal vs Chelsea', home: 'Arsenal', away: 'Chelsea', badgeUrls: ['soccer/500/359.png', 'soccer/500/363.png'] },
    { name: 'NBA Lakers v Celtics', sport: 'basketball', league: 'NBA', title: 'Lakers vs Celtics', home: 'Lakers', away: 'Celtics', badgeUrls: ['nba/500/lal.png', 'nba/500/bos.png'] }
  ]
  for (const c of cases) {
    fetchLog.length = 0
    const result = await renderViaHandler(handleDefaultSportsArtwork, { sport: c.sport, league: c.league, title: c.title, date: '2026-12-06', home: c.home, away: c.away })
    const h = result.headers
    const source = h['x-pvtkrrx-artwork-source']
    const realCount = Number(h['x-pvtkrrx-logo-real-count'] || 0)
    assert.equal(result.status, 200, `${c.name}: HTTP 200`)
    assert.notEqual(source, 'sportsmeta-raster', `${c.name}: SportsMeta's generated glyph raster must not be passed through as the poster`)
    assert.ok(realCount >= 2, `${c.name}: both team badges must be real (got real-count=${realCount}, source=${source})`)
    for (const fragment of c.badgeUrls) {
      assert.ok(fetchLog.some((url) => url.includes(fragment)), `${c.name}: shipped badge ${fragment} must be fetched`)
    }
    console.log(`PASS ${c.name}: source=${source} real-count=${realCount}`)
  }
}

function num(tag, attr) {
  const m = new RegExp(`\\b${attr}="([^"]+)"`).exec(tag)
  return m ? Number(m[1]) : NaN
}

function textSpan(tag, text) {
  const fontSize = num(tag, 'font-size')
  const textLength = num(tag, 'textLength')
  const spacing = Number.isFinite(num(tag, 'letter-spacing')) ? num(tag, 'letter-spacing') : 0
  const width = Number.isFinite(textLength) ? textLength : text.length * fontSize * 0.58 + text.length * spacing
  const x = num(tag, 'x')
  const anchor = /text-anchor="middle"/.test(tag) ? 'middle' : (/text-anchor="end"/.test(tag) ? 'end' : 'start')
  const left = anchor === 'middle' ? x - width / 2 : (anchor === 'end' ? x - width : x)
  return { left, right: left + width, fontSize, y: num(tag, 'y') }
}

function findText(svg, predicate) {
  for (const m of svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)) {
    const text = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&')
    if (predicate(m[1], text)) return { tag: m[1], text }
  }
  return null
}

function checkTicketStubLayout() {
  // Matchup: away label + name must sit below the away badge slot.
  const matchup = normalizeSportsEventMetadata({
    rawTitle: 'Manchester United vs Wolverhampton Wanderers',
    sportHint: 'football',
    competition: 'English Premier League',
    date: '2026-12-06'
  })
  matchup.eventDetail = 'Manchester United v Wolverhampton Wanderers'
  matchup.round = 'Manchester United v Wolverhampton Wanderers'
  const svg = renderSportsPosterTemplateSvg({ template: 'ticket-stub', event: matchup, variant: 'poster' }).svg
  const awayGroup = /<g data-role="away-team-visual"[^>]*>/.exec(svg)?.[0] || ''
  const awayBottom = num(awayGroup, 'data-box-y') + num(awayGroup, 'data-box-height')
  assert.ok(Number.isFinite(awayBottom), 'away badge box present')
  const awayName = findText(svg, (tag) => /data-role="away-team-name"/.test(tag))
  assert.ok(awayName, 'away name present')
  const awayNameTop = num(awayName.tag, 'y') - num(awayName.tag, 'font-size') * 0.8
  assert.ok(awayNameTop > awayBottom, `away team name (top ${awayNameTop}) must sit below the away badge (bottom ${awayBottom})`)
  const awayLabel = findText(svg, (tag, text) => /class="mono"/.test(tag) && /text-anchor="end"/.test(tag) && /^AWAY$/i.test(text.trim()))
  assert.ok(awayLabel, 'AWAY label present')
  assert.ok(num(awayLabel.tag, 'y') - 8 > awayBottom, `AWAY label (y ${num(awayLabel.tag, 'y')}) must sit below the away badge (bottom ${awayBottom})`)
  console.log(`PASS ticket-stub away name/label clear of away badge (badge bottom ${awayBottom}, name top ${awayNameTop.toFixed(1)})`)

  // Masthead detail must stay clear of the league-logo frame (x 20..82).
  const masthead = findText(svg, (tag) => /\by="78"/.test(tag))
  assert.ok(masthead, 'masthead detail line present')
  const mastheadSpan = textSpan(masthead.tag, masthead.text)
  assert.ok(mastheadSpan.left >= 86, `masthead detail must not run under the league logo (left ${mastheadSpan.left.toFixed(1)})`)
  console.log(`PASS ticket-stub masthead detail fits (left ${mastheadSpan.left.toFixed(1)}, right ${mastheadSpan.right.toFixed(1)})`)

  // Solo event: long league name must fit between its flanking rules.
  const solo = normalizeSportsEventMetadata({
    rawTitle: 'UEFA Europa and Conference League Draw 2026',
    sportHint: 'football',
    competition: 'UEFA Europa and Conference League',
    date: '2026-12-06'
  })
  solo.homeTeam = ''
  solo.awayTeam = ''
  const soloSvg = renderSportsPosterTemplateSvg({ template: 'ticket-stub', event: solo, variant: 'poster' }).svg
  const league = findText(soloSvg, (tag) => /\by="422"/.test(tag) && /class="bebas"/.test(tag))
  if (!league) {
    console.log('SKIP solo league-fit check: fixture rendered as a matchup')
    return
  }
  const span = textSpan(league.tag, league.text)
  const rules = [...soloSvg.matchAll(/<line x1="([\d.]+)" y1="416" x2="([\d.]+)" y2="416"/g)].map((m) => [Number(m[1]), Number(m[2])])
  assert.equal(rules.length, 2, 'two flanking rules for the solo league name')
  assert.ok(span.left > rules[0][1] && span.right < rules[1][0], `solo league name [${span.left.toFixed(1)}, ${span.right.toFixed(1)}] must not overlap its rules (${rules[0][1]} / ${rules[1][0]})`)
  console.log(`PASS ticket-stub long league name fits between rules [${span.left.toFixed(1)}, ${span.right.toFixed(1)}]`)
}

;(async () => {
  checkTicketStubLayout()
  await checkRealBadges()
  console.log('smoke-sports-real-badges: PASS')
})().catch((error) => {
  console.error('smoke-sports-real-badges: FAIL')
  console.error(error && error.stack ? error.stack : error)
  process.exit(1)
})
