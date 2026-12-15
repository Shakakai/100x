#!/usr/bin/env node
// Build step for the globe site.
//
// Scans posts/*.md, parses frontmatter + markdown, then:
//   1. writes posts/data/<slug>.json  (full content, fetched on click)
//   2. injects a `const POSTS = [...]` index into index.html between the
//      __POSTS_DATA_START__ / __POSTS_DATA_END__ markers (fast first paint)
//   3. writes p/<slug>/index.html     (pre-rendered page with Open Graph +
//      Twitter Card metadata so social crawlers get title, blurb, and image)
//
// Frontmatter schema (per post):
//   title     (required)  display title
//   date      (required)  free-form display string, e.g. "Mar 2025 — Present"
//   location  (required)  display string, e.g. "Pittsburgh, PA"
//   lat, lon  (required)  globe coordinates
//   category  (required)  "professional" (resume) or "weblog" — drives the
//                         top-level tab, accent color, and pin mapping
//   type      (weblog)    "professional" or "personal" — sub-filter inside
//                         the Weblog tab (defaults to "personal")
//   photos    (optional)  YAML list (or single value, or legacy `photo:` key);
//                         0 photos -> no image block, 1 -> static image,
//                         2+ -> auto-advancing slideshow in the detail panel
//                         and terminal page
//   pin       (optional)  must match a CITIES/VISITED pin name in index.html
//                         for pin-click + post-flight callout; defaults to
//                         location uppercased
//   org, url  (optional)  organization name + link (professional posts)
//   photo     (optional)  image URL/path shown in the list card + detail panel
//   tag       (optional)  small extra label, e.g. EDUCATION
//   excerpt   (optional)  list-card blurb; defaults to first body paragraph
//
// Usage: node scripts/build-posts.mjs [--watch]
//
// Optional keys: pin (globe pin name, defaults to location uppercased),
// org, url, photo/photos, tag, excerpt (defaults to first body paragraph).

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync, watch } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const postsDir = join(root, 'posts');
const dataDir = join(postsDir, 'data');
const staticDir = join(root, 'p');
const indexPath = join(root, 'index.html');
const templatePath = join(root, 'post.html');
const SITE_ORIGIN = 'https://www.100-x.ai';
const SITE_NAME = 'Todd Cullen — 100X';
const START = '// __POSTS_DATA_START__';
const END = '// __POSTS_DATA_END__';
const CATEGORIES = ['professional', 'weblog']; // valid values for the frontmatter key
const WRITING_TYPES = ['professional', 'personal']; // weblog sub-filter values

// ---------- frontmatter (simple key: value subset, with "- " lists) ----------
function parseFrontmatter(file, src) {
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error(file + ': missing frontmatter block');
  const meta = {};
  let listKey = null;
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && listKey && Array.isArray(meta[listKey])) {
      meta[listKey].push(unquote(item[1].trim()));
      continue;
    }
    listKey = null;
    const i = line.indexOf(':');
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (v === '') { meta[k] = []; listKey = k; continue; } // list follows on "- " lines
    meta[k] = unquote(v);
  }
  return { meta, body: m[2].trim() };
}
function unquote(v) {
  return (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) ? v.slice(1, -1) : v;
}
function photosOf(meta) {
  const p = meta.photos || meta.photo;
  if (!p) return [];
  return Array.isArray(p) ? p : [p];
}

function req(file, meta, key) {
  if (!meta[key]) throw new Error(file + ': missing required frontmatter key "' + key + '"');
  return meta[key];
}
function num(file, meta, key) {
  const n = parseFloat(req(file, meta, key));
  if (!Number.isFinite(n)) throw new Error(file + ': "' + key + '" is not a number');
  return n;
}
function firstText(body) {
  const p = body.split(/\n{2,}/).find(b => !/^(#|>|-)/.test(b.trim()));
  return p ? p.replace(/[*_`>\[\]]/g, '').trim().slice(0, 220) : '';
}

// first paragraph rendered as HTML — used by the globe modal for weblog posts
function firstParagraphHtml(body) {
  const p = body.split(/\n{2,}/).map(b => b.trim()).find(b => b && !/^(#|>|-)/.test(b));
  return p ? '<p>' + mdInline(p.split('\n').map(l => l.trim()).join(' ')) + '</p>' : '';
}

// best-effort parse of free-form dates ("Mar 2025 — Present", "Jun 2019",
// "Class of 2005") into a sortable key; lists render most-recent-first
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function sortKeyOf(dateStr) {
  const m = dateStr.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{4})/i);
  if (m) return (+m[2]) * 12 + MONTHS[m[1].slice(0, 3).toLowerCase()];
  const y = dateStr.match(/(\d{4})/);
  return y ? (+y[1]) * 12 : 0;
}

// ---------- markdown -> html (deliberately small subset) ----------
function mdInline(s) {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
function mdToHtml(md) {
  const out = [];
  for (const block of md.split(/\n{2,}/)) {
    const lines = block.split('\n').map(l => l.trimEnd()).filter(Boolean);
    if (!lines.length) continue;
    if (/^###\s/.test(lines[0])) { out.push('<h3>' + mdInline(lines[0].replace(/^###\s*/, '')) + '</h3>'); continue; }
    if (/^##\s/.test(lines[0])) { out.push('<h2>' + mdInline(lines[0].replace(/^##\s*/, '')) + '</h2>'); continue; }
    if (/^#\s/.test(lines[0])) { out.push('<h2>' + mdInline(lines[0].replace(/^#\s*/, '')) + '</h2>'); continue; }
    if (lines.every(l => /^[-*]\s+/.test(l))) {
      out.push('<ul>' + lines.map(l => '<li>' + mdInline(l.replace(/^[-*]\s+/, '')) + '</li>').join('') + '</ul>');
      continue;
    }
    if (/^>\s?/.test(lines[0])) {
      out.push('<blockquote>' + mdInline(lines.map(l => l.replace(/^>\s?/, '')).join(' ')) + '</blockquote>');
      continue;
    }
    out.push('<p>' + mdInline(lines.join(' ')) + '</p>');
  }
  return out.join('\n');
}

// ---------- static per-post pages (social / Open Graph metadata) ----------
function escAttr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function absUrl(src) {
  if (!src) return null;
  return /^https?:\/\//i.test(src) ? src : SITE_ORIGIN + '/' + src.replace(/^\//, '');
}
function imageSize(src) {
  if (!src || /^https?:\/\//i.test(src)) {
    const m = src && src.match(/\/(\d+)\/(\d+)\/?(?:\?.*)?$/);
    return m ? { w: +m[1], h: +m[2] } : null;
  }
  const p = join(root, src);
  if (!existsSync(p)) return null;
  const buf = readFileSync(p);
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  return null;
}
function isoDate(dateStr) {
  const m = dateStr.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{4})/i);
  return m ? m[2] + '-' + String(MONTHS[m[1].slice(0, 3).toLowerCase()] + 1).padStart(2, '0') + '-01' : null;
}

function renderStaticPage(tpl, rec, html, sibs, idx) {
  const url = SITE_ORIGIN + '/p/' + rec.slug + '/';
  const img = absUrl(rec.photo);
  const dims = img ? imageSize(rec.photo) : null;
  const published = rec.category === 'weblog' ? isoDate(rec.date) : null;
  const ogType = rec.category === 'weblog' ? 'article' : 'profile';

  const meta = [
    '<title>' + escAttr(rec.title) + ' — Todd Cullen</title>',
    '<meta name="description" content="' + escAttr(rec.excerpt) + '">',
    '<base href="/">',
    '<link rel="canonical" href="' + url + '">',
    '<meta property="og:type" content="' + ogType + '">',
    '<meta property="og:site_name" content="' + escAttr(SITE_NAME) + '">',
    '<meta property="og:title" content="' + escAttr(rec.title) + '">',
    '<meta property="og:description" content="' + escAttr(rec.excerpt) + '">',
    '<meta property="og:url" content="' + url + '">',
    '<meta property="og:locale" content="en_US">',
    img ? '<meta property="og:image" content="' + escAttr(img) + '">' : '',
    dims ? '<meta property="og:image:width" content="' + dims.w + '">' : '',
    dims ? '<meta property="og:image:height" content="' + dims.h + '">' : '',
    published ? '<meta property="article:published_time" content="' + published + '">' : '',
    '<meta name="twitter:card" content="' + (img ? 'summary_large_image' : 'summary') + '">',
    '<meta name="twitter:title" content="' + escAttr(rec.title) + '">',
    '<meta name="twitter:description" content="' + escAttr(rec.excerpt) + '">',
    img ? '<meta name="twitter:image" content="' + escAttr(img) + '">' : ''
  ].filter(Boolean).join('\n');

  const catLabel = rec.category === 'weblog' && rec.type
    ? 'WEBLOG &middot; ' + escAttr(rec.type) : escAttr(rec.category);
  const fileClass = rec.category === 'weblog' && rec.type === 'professional'
    ? 't-file weblog pro-writing' : 't-file ' + escAttr(rec.category);
  const prev = idx > 0 ? sibs[idx - 1] : null;
  const next = idx >= 0 && idx < sibs.length - 1 ? sibs[idx + 1] : null;
  const photoBlock = rec.photos.length
    ? '<div class="t-photo" id="tphoto" data-photos=\'' + escAttr(JSON.stringify(rec.photos)) + '\'>' +
      '<img class="s-img" src="' + escAttr(rec.photos[0]) + '" alt="' + escAttr(rec.title) + '">' +
      '</div>'
    : '';
  const nav = '<nav class="t-nav">' +
    (prev ? '<a href="/p/' + prev.slug + '/"><span class="lbl">&#8249; PREV</span>' + escAttr(prev.title) + '</a>' : '<span></span>') +
    (next ? '<a class="next" href="/p/' + next.slug + '/"><span class="lbl">NEXT &#8250;</span>' + escAttr(next.title) + '</a>' : '') +
    '</nav>';
  const mainHtml =
    '<main id="post" data-static="true">' +
    '<div class="' + fileClass + '"><span class="f-slug">FILE: ' + escAttr(rec.slug) + ' &middot; </span><span class="cat">' + catLabel + '</span></div>' +
    '<h1>' + escAttr(rec.title) + '</h1>' +
    (rec.org ? '<div class="t-org">' + escAttr(rec.org) + '</div>' : '') +
    '<div class="t-meta">' + escAttr(rec.date) + ' &middot; ' + escAttr(rec.location) + (rec.tag ? ' &middot; ' + escAttr(rec.tag) : '') + '</div>' +
    photoBlock +
    '<div class="t-body">' + html + '</div>' +
    nav +
    '</main>';

  const out = tpl
    .replace(/<title>[\s\S]*?<\/title>\s*<meta name="description"[^>]*>/, meta)
    .replace(/<main id="post">[\s\S]*?<\/main>/, mainHtml);
  const dir = join(staticDir, rec.slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), out);
}

// ---------- build ----------
function build() {
  mkdirSync(dataDir, { recursive: true });
  const records = [];
  const htmlMap = {};
  const files = readdirSync(postsDir).filter(f => f.endsWith('.md')).sort();
  for (const f of files) {
    const src = readFileSync(join(postsDir, f), 'utf8');
    const { meta, body } = parseFrontmatter(f, src);
    const cat = req(f, meta, 'category');
    if (!CATEGORIES.includes(cat)) {
      throw new Error(f + ': category must be one of ' + CATEGORIES.join(', '));
    }
    const photos = photosOf(meta);
    const type = cat === 'weblog' ? (meta.type || 'personal') : null;
    if (type && !WRITING_TYPES.includes(type)) {
      throw new Error(f + ': type must be one of ' + WRITING_TYPES.join(', '));
    }
    const rec = {
      slug: basename(f, '.md'),
      category: cat,
      type,
      title: req(f, meta, 'title'),
      date: req(f, meta, 'date'),
      location: req(f, meta, 'location'),
      pin: meta.pin || meta.location.toUpperCase(),
      lat: num(f, meta, 'lat'),
      lon: num(f, meta, 'lon'),
      org: meta.org || null,
      url: meta.url || null,
      photos,
      photo: photos[0] || null, // list-card thumbnail
      tag: meta.tag || null,
      excerpt: meta.excerpt || firstText(body),
      preview: cat === 'weblog' ? firstParagraphHtml(body) : null,
      sortKey: sortKeyOf(req(f, meta, 'date'))
    };
    records.push(rec);
    htmlMap[rec.slug] = mdToHtml(body);
    writeFileSync(join(dataDir, rec.slug + '.json'), JSON.stringify({ ...rec, html: htmlMap[rec.slug] }, null, 2) + '\n');
  }
  records.sort((a, b) => b.sortKey - a.sortKey); // most recent first
  writeFileSync(join(dataDir, 'index.json'), JSON.stringify(records, null, 2) + '\n');
  const html = readFileSync(indexPath, 'utf8');
  const s = html.indexOf(START), e = html.indexOf(END);
  if (s < 0 || e < 0 || e < s) throw new Error('POSTS markers not found in index.html');
  const block = START + '\n  const POSTS = ' + JSON.stringify(records, null, 2).split('\n').join('\n  ') + ';\n  ';
  writeFileSync(indexPath, html.slice(0, s) + block + html.slice(e));

  // Pre-render static pages so social crawlers get Open Graph metadata without JS
  const tpl = readFileSync(templatePath, 'utf8');
  mkdirSync(staticDir, { recursive: true });
  const validSlugs = new Set(records.map(r => r.slug));
  for (const entry of readdirSync(staticDir, { withFileTypes: true })) {
    if (entry.isDirectory() && !validSlugs.has(entry.name)) {
      rmSync(join(staticDir, entry.name), { recursive: true, force: true });
    }
  }
  for (const rec of records) {
    const sibs = records.filter(p => p.category === rec.category);
    renderStaticPage(tpl, rec, htmlMap[rec.slug], sibs, sibs.findIndex(p => p.slug === rec.slug));
  }

  console.log('posts:build — ' + records.length + ' posts -> posts/data/*.json + index.html POSTS index + p/<slug>/index.html');
}

build();

if (process.argv.includes('--watch')) {
  let timer = null;
  watch(postsDir, { recursive: true }, (_ev, filename) => {
    if (!filename || !filename.endsWith('.md')) return; // ignore posts/data output
    clearTimeout(timer);
    timer = setTimeout(() => { try { build(); } catch (err) { console.error(err.message); } }, 150);
  });
  console.log('posts:watch — watching posts/*.md');
}
