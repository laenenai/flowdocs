/**
 * Build the single-file FlowDoc guide from the Markdown in `docs/`.
 *
 * The Markdown files stay the source of truth. This script renders them into
 * one self-contained `docs/guide.html` with a sidebar, heading anchors, a
 * print view, and the same content a reader gets on GitHub. It also writes a
 * small `docs/index.html` redirect and `docs/.nojekyll` so the directory can be
 * published directly with GitHub Pages ("Deploy from a branch", `/docs`).
 *
 * Usage:
 *   npm run docs:html
 *   npm run docs:html:check
 */
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {marked} from 'marked';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DOCS = path.join(ROOT, 'docs');
const GUIDE = path.join(DOCS, 'guide.html');
const INDEX = path.join(DOCS, 'index.html');
const NOJEKYLL = path.join(DOCS, '.nojekyll');
const REPO = 'https://github.com/laenenai/flowdocs';
const REPO_BRANCH = 'main';

/** The pages that make up the reader-facing guide, in navigation order. */
const PAGES = [
  {file: 'README.md', slug: 'overview', title: 'Overview'},
  {
    file: 'getting-started.md',
    slug: 'getting-started',
    title: 'Getting started',
  },
  {file: 'concepts.md', slug: 'concepts', title: 'Concepts and architecture'},
  {file: 'templates.md', slug: 'templates', title: 'Template reference'},
  {file: 'editor.md', slug: 'editor', title: 'Editor guide'},
  {
    file: 'http-api.md',
    slug: 'http-api',
    title: 'HTTP API and authentication',
  },
  {file: 'API.md', slug: 'api-reference', title: 'Full HTTP API contract'},
  {file: 'mcp.md', slug: 'mcp', title: 'MCP guide'},
  {file: 'operations.md', slug: 'operations', title: 'Operations'},
  {file: 'SECURITY.md', slug: 'security', title: 'Security and encryption'},
  {file: 'TRANSLATION.md', slug: 'translation', title: 'Translation details'},
  {file: 'troubleshooting.md', slug: 'troubleshooting', title: 'Troubleshooting'},
  {file: 'glossary.md', slug: 'glossary', title: 'Glossary'},
];

const PAGE_BY_FILE = new Map(PAGES.map((page) => [page.file, page]));
const KNOWN_DIRECTORIES = new Set([
  '.github',
  'apps',
  'docs/adr',
  'docs/research',
  'docs/runbooks',
  'docs/screenshots',
  'docs/superpowers',
  'docs/superpowers/plans',
  'docs/superpowers/specs',
  'migrations',
  'packages',
  'scripts',
  'templates',
]);

function stripTags(html) {
  return html.replace(/<[^>]*>/g, '');
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function slugify(text) {
  const cleaned = decodeEntities(stripTags(text))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'section' : cleaned;
}

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Add stable IDs to headings and collect the page's heading map and TOC. */
function assignHeadingIds(html, page) {
  const anchors = new Map();
  const used = new Set();
  const toc = [];
  let firstH1 = true;

  const next = html.replace(
    /<h([1-6])>([\s\S]*?)<\/h\1>/g,
    (match, rawLevel, inner) => {
      const level = Number(rawLevel);
      const text = decodeEntities(stripTags(inner)).replace(/\s+/g, ' ').trim();
      const base =
        level === 1 && firstH1 ? page.slug : `${page.slug}-${slugify(text)}`;
      if (level === 1 && firstH1) {
        firstH1 = false;
      }
      let id = base;
      let suffix = 2;
      while (used.has(id)) {
        id = `${base}-${suffix}`;
        suffix += 1;
      }
      used.add(id);
      const key = id === page.slug ? page.slug : id.slice(page.slug.length + 1);
      if (!anchors.has(key)) {
        anchors.set(key, id);
      }
      // The heading's own "#" link already uses the full id.
      anchors.set(id, id);
      if (level <= 2) {
        toc.push({level, text, id});
      }
      return `<h${level} id="${id}">${inner}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${level}>`;
    },
  );

  return {anchors, html: next, toc};
}

function repoLink(resolvedPath, fragment) {
  const clean = resolvedPath.replace(/\/+$/, '');
  const isDirectory =
    resolvedPath.endsWith('/') ||
    KNOWN_DIRECTORIES.has(clean) ||
    path.posix.extname(clean) === '';
  const kind = isDirectory ? 'tree' : 'blob';
  const hash = fragment === undefined ? '' : `#${fragment}`;
  return `${REPO}/${kind}/${REPO_BRANCH}/${clean}${hash}`;
}

function pageLink(target, fragment) {
  if (fragment === undefined || fragment === '') {
    return `#${target.slug}`;
  }
  const id =
    target.anchors.get(fragment) ?? `${target.slug}-${slugify(fragment)}`;
  return `#${id}`;
}

/**
 * Rewrite one link from the rendered HTML. All guide pages live in `docs/`, so
 * relative paths resolve from there; links outside `docs/` go to GitHub.
 */
function rewriteUrl(rawUrl, current, pagesByFile) {
  const url = decodeEntities(rawUrl);
  if (
    url === '' ||
    /^(https?:|mailto:|tel:|data:|\/\/)/i.test(url) ||
    url.startsWith('#')
  ) {
    if (url.startsWith('#')) {
      const fragment = decodeURIComponent(url.slice(1));
      return `#${current.anchors.get(fragment) ?? `${current.slug}-${fragment}`}`;
    }
    return url;
  }

  const hashAt = url.indexOf('#');
  const pathPart = hashAt === -1 ? url : url.slice(0, hashAt);
  const fragment =
    hashAt === -1 ? undefined : decodeURIComponent(url.slice(hashAt + 1));

  if (pathPart === '') {
    return fragment === undefined
      ? url
      : `#${current.anchors.get(fragment) ?? `${current.slug}-${fragment}`}`;
  }

  const mdMatch = /^(?:\.\/)?([^/]+\.md)$/.exec(pathPart);
  if (mdMatch !== null) {
    const target = pagesByFile.get(mdMatch[1]);
    if (target !== undefined) {
      return pageLink(target, fragment);
    }
  }

  const resolved = path.posix.normalize(path.posix.join('docs', pathPart));
  const included = pagesByFile.get(path.posix.basename(resolved));
  if (included !== undefined && path.posix.dirname(resolved) === 'docs') {
    return pageLink(included, fragment);
  }

  // Files that live beside guide.html are served by the same site.
  if (resolved.startsWith('docs/')) {
    const relative = resolved.slice('docs/'.length);
    if (
      relative === 'openapi.json' ||
      relative === 'mcp-tools.json' ||
      relative === 'embedding-guide.html' ||
      relative.startsWith('screenshots/')
    ) {
      const hash = fragment === undefined ? '' : `#${fragment}`;
      return `${relative}${hash}`;
    }
  }

  if (resolved.startsWith('../') || resolved === '..') {
    return url;
  }

  return repoLink(resolved, fragment);
}

function rewriteLinks(html, current, pagesByFile, externalAttribute) {
  return html.replace(
    /(href|src)=(["'])(.*?)\2/g,
    (match, attribute, quote, value) => {
      const next = rewriteUrl(value, current, pagesByFile);
      if (
        attribute === 'href' &&
        /^https?:/i.test(next) &&
        externalAttribute
      ) {
        return `href="${next}" target="_blank" rel="noopener noreferrer"`;
      }
      return `${attribute}=${quote}${next}${quote}`;
    },
  );
}

function wrapTables(html) {
  return html
    .replace(/<table>/g, '<div class="table-wrap"><table>')
    .replace(/<\/table>/g, '</table></div>');
}

function wrapCodeBlocks(html) {
  return html.replace(
    /<pre><code([^>]*)>([\s\S]*?)<\/code><\/pre>/g,
    (match, attributes, code) =>
      `<div class="code-block"><pre><code${attributes}>${code}</code></pre></div>`,
  );
}

function navForPages(rendered) {
  return rendered
    .map((page) => {
      const sublinks = page.toc
        .filter((entry) => entry.level === 2)
        .map(
          (entry) =>
            `<a class="nav-sub-link" href="#${entry.id}">${escapeHtml(
              entry.text,
            )}</a>`,
        )
        .join('\n');
      return `<div class="nav-page">
  <a class="nav-page-link" href="#${page.slug}">${escapeHtml(
    page.title,
  )}</a>
  ${sublinks === '' ? '' : `<div class="nav-sub">${sublinks}</div>`}
</div>`;
    })
    .join('\n');
}

function guideHtml(rendered) {
  const sections = rendered
    .map(
      (page) =>
        `<section class="page" data-page="${page.slug}">\n${page.html}\n</section>`,
    )
    .join('\n');

  const nav = navForPages(rendered);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FlowDoc guide</title>
<meta name="description" content="FlowDoc documentation: collaboration server, React editor, templates, HTTP API, MCP, and operations." />
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%232563eb'/%3E%3Ctext x='16' y='22' font-family='sans-serif' font-size='18' font-weight='700' text-anchor='middle' fill='white'%3EF%3C/text%3E%3C/svg%3E" />
<style>
:root {
  --bg: #f7f8fb;
  --panel: #ffffff;
  --text: #172033;
  --muted: #5a6478;
  --line: #e3e7ef;
  --line-strong: #cbd5e1;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --code: #111827;
  --code-text: #e5e7eb;
  --warn: #b45309;
  --warn-soft: #fffbeb;
  --ok: #047857;
  --ok-soft: #ecfdf5;
  --radius: 14px;
  --shadow: 0 18px 50px rgb(23 32 51 / 8%);
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.65 "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre {
  font-family: "SFMono-Regular", "Cascadia Code", "JetBrains Mono", Consolas, monospace;
  font-size: 13.5px;
}
code {
  background: #eef2f7;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  padding: 1px 6px;
}
pre {
  background: var(--code);
  color: var(--code-text);
  border-radius: 12px;
  padding: 18px 20px;
  overflow-x: auto;
  line-height: 1.55;
  margin: 14px 0 22px;
}
pre code { background: transparent; border: 0; padding: 0; color: inherit; }
.layout {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  max-width: 1440px;
  margin: 0 auto;
  min-height: 100vh;
}
aside.sidebar {
  position: sticky;
  top: 0;
  align-self: start;
  height: 100vh;
  overflow-y: auto;
  padding: 28px 20px 40px;
  border-right: 1px solid var(--line);
  background: rgb(255 255 255 / 78%);
  backdrop-filter: blur(12px);
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 800;
  letter-spacing: -0.02em;
  font-size: 18px;
  margin-bottom: 4px;
}
.brand-mark {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  display: grid;
  place-items: center;
  background: linear-gradient(135deg, #2563eb, #7c3aed);
  color: white;
  font-size: 17px;
}
.brand-sub { color: var(--muted); font-size: 12.5px; margin: 0 0 18px; }
.nav-filter {
  width: 100%;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  padding: 7px 9px;
  margin-bottom: 16px;
}
.nav-filter:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
nav[aria-label="Guide"] { display: flex; flex-direction: column; gap: 14px; }
.nav-page-link {
  display: block;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 700;
  margin-bottom: 3px;
}
.nav-page-link.active { color: var(--accent); }
.nav-sub { display: flex; flex-direction: column; gap: 1px; }
.nav-sub-link {
  display: block;
  border-left: 2px solid transparent;
  color: var(--muted);
  font-size: 12.5px;
  line-height: 1.35;
  padding: 3px 0 3px 10px;
}
.nav-sub-link:hover { color: var(--text); text-decoration: none; }
.nav-sub-link.active {
  border-left-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
.sidebar-footer {
  border-top: 1px solid var(--line);
  margin-top: 22px;
  padding-top: 14px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  color: var(--muted);
  font-size: 12px;
}
.sidebar-footer a, .sidebar-footer button {
  color: var(--muted);
  font: inherit;
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
.sidebar-footer a:hover, .sidebar-footer button:hover { color: var(--accent); }
main { min-width: 0; }
.content {
  max-width: 920px;
  padding: 34px 48px 96px;
}
.guide-header {
  border-bottom: 1px solid var(--line);
  margin-bottom: 34px;
  padding-bottom: 24px;
}
.guide-header .eyebrow {
  color: var(--accent);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.12em;
  margin: 0 0 8px;
  text-transform: uppercase;
}
.guide-header .lede {
  color: var(--muted);
  font-size: 17px;
  margin: 0 0 16px;
  max-width: 68ch;
}
.guide-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.button {
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  padding: 7px 12px;
}
.button:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.button--primary { background: var(--accent); border-color: var(--accent); color: white; }
.button--primary:hover { background: #1d4ed8; color: white; }
section.page { border-top: 1px solid var(--line); margin-top: 42px; padding-top: 32px; }
section.page:first-of-type { border-top: 0; margin-top: 0; padding-top: 0; }
h1, h2, h3, h4 {
  line-height: 1.25;
  letter-spacing: -0.015em;
  scroll-margin-top: 18px;
}
h1 { font-size: 2rem; margin: 0 0 16px; }
h2 { font-size: 1.4rem; margin: 34px 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
h3 { font-size: 1.12rem; margin: 26px 0 8px; }
h4 { font-size: 1rem; margin: 20px 0 6px; }
.anchor {
  color: var(--line-strong);
  font-size: 0.8em;
  margin-left: 6px;
  opacity: 0;
}
h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor { opacity: 1; }
p, li { max-width: 76ch; }
ul, ol { padding-left: 22px; }
li { margin: 4px 0; }
blockquote {
  border-left: 3px solid var(--accent);
  background: var(--accent-soft);
  border-radius: 0 8px 8px 0;
  color: #1e3a8a;
  margin: 16px 0;
  padding: 10px 16px;
}
blockquote p { margin: 4px 0; }
hr { border: 0; border-top: 1px solid var(--line); margin: 28px 0; }
.table-wrap { overflow-x: auto; margin: 16px 0 22px; }
table { border-collapse: collapse; font-size: 0.9rem; width: 100%; }
th, td { border: 1px solid var(--line); padding: 7px 10px; text-align: left; vertical-align: top; }
thead th { background: var(--panel); font-weight: 700; }
tbody tr:nth-child(even) { background: #fafbfc; }
.code-block { position: relative; }
.code-block .copy {
  position: absolute;
  top: 8px;
  right: 8px;
  background: #1f2937;
  border: 1px solid #374151;
  border-radius: 6px;
  color: #d1d5db;
  cursor: pointer;
  font: inherit;
  font-size: 11px;
  opacity: 0;
  padding: 3px 7px;
  transition: opacity 0.15s;
}
.code-block:hover .copy, .code-block .copy:focus { opacity: 1; }
.code-block .copy:hover { background: #374151; color: white; }
.to-top {
  position: fixed;
  right: 20px;
  bottom: 20px;
  background: var(--panel);
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  box-shadow: var(--shadow);
  color: var(--text);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  padding: 8px 13px;
  z-index: 5;
}
.to-top:hover { border-color: var(--accent); color: var(--accent); }
.skip-link {
  position: absolute;
  left: -999px;
  top: 0;
  background: var(--accent);
  color: white;
  padding: 8px 12px;
  z-index: 10;
}
.skip-link:focus { left: 12px; top: 12px; }
.nav-toggle, .nav-backdrop { display: none; }
[hidden] { display: none !important; }
@media (max-width: 960px) {
  .layout { display: block; }
  .nav-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    position: fixed;
    top: 12px;
    left: 12px;
    z-index: 30;
    background: var(--panel);
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    box-shadow: 0 6px 18px rgb(23 32 51 / 10%);
    color: var(--text);
    cursor: pointer;
    font: inherit;
    font-size: 13px;
    font-weight: 700;
    padding: 7px 11px;
  }
  .nav-toggle:hover { border-color: var(--accent); color: var(--accent); }
  .nav-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 20;
    background: rgb(15 23 42 / 38%);
  }
  aside.sidebar {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    z-index: 25;
    width: min(86vw, 340px);
    height: 100vh;
    border-right: 1px solid var(--line);
    border-bottom: 0;
    box-shadow: var(--shadow);
    padding-top: 64px;
    transform: translateX(-102%);
    transition: transform 0.2s ease;
  }
  aside.sidebar.is-open { transform: none; }
  body.nav-open { overflow: hidden; }
  .content { padding: 64px 22px 80px; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  aside.sidebar { transition: none; }
}
@media print {
  body { background: white; font-size: 11pt; }
  aside.sidebar, .to-top, .code-block .copy, .guide-actions { display: none !important; }
  .layout { display: block; max-width: none; }
  .content { max-width: none; padding: 0; }
  section.page { break-before: page; border-top: 0; margin-top: 0; padding-top: 0; }
  section.page:first-of-type { break-before: auto; }
  a { color: inherit; }
  pre { white-space: pre-wrap; }
}
</style>
</head>
<body>
<a class="skip-link" href="#content">Skip to content</a>
<button class="nav-toggle" id="nav-toggle" type="button" aria-controls="sidebar" aria-expanded="false">☰ Guide</button>
<div class="nav-backdrop" id="nav-backdrop" hidden></div>
<div class="layout">
  <aside class="sidebar" id="sidebar">
    <div class="brand"><span class="brand-mark" aria-hidden="true">F</span> FlowDoc</div>
    <p class="brand-sub">Guide · collaboration server, editor, and MCP</p>
    <input class="nav-filter" id="nav-filter" type="search" placeholder="Filter sections…" aria-label="Filter guide sections" />
    <nav aria-label="Guide">
${nav}
    </nav>
    <div class="sidebar-footer">
      <a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub</a>
      <a href="embedding-guide.html">Embedding (HTML)</a>
      <button id="print" type="button">Print / PDF</button>
      <span>Generated from <code>docs/</code></span>
    </div>
  </aside>
  <main id="content">
    <div class="content">
      <header class="guide-header">
        <p class="eyebrow">FlowDoc guide</p>
        <p class="lede">A standalone collaboration server, a reusable React editor, and a stdio MCP server that let people and agents work on the same documents.</p>
        <div class="guide-actions">
          <a class="button button--primary" href="#getting-started">Get started</a>
          <a class="button" href="#templates">Templates</a>
          <a class="button" href="#editor">Editor</a>
          <a class="button" href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub</a>
        </div>
      </header>
${sections}
    </div>
  </main>
</div>
<button class="to-top" id="to-top" type="button" hidden>Back to top</button>
<script>
(() => {
  const navFilter = document.getElementById('nav-filter');
  const toTop = document.getElementById('to-top');
  const sidebar = document.getElementById('sidebar');
  const navToggle = document.getElementById('nav-toggle');
  const navBackdrop = document.getElementById('nav-backdrop');
  const mobileNav = window.matchMedia('(max-width: 960px)');

  const setNav = (open) => {
    sidebar.classList.toggle('is-open', open);
    navToggle.setAttribute('aria-expanded', String(open));
    navToggle.textContent = open ? '✕ Close' : '☰ Guide';
    navBackdrop.hidden = !open;
    document.body.classList.toggle('nav-open', open);
  };
  navToggle.addEventListener('click', () => {
    setNav(!sidebar.classList.contains('is-open'));
  });
  navBackdrop.addEventListener('click', () => setNav(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setNav(false);
  });
  for (const link of sidebar.querySelectorAll('a[href^="#"]')) {
    link.addEventListener('click', () => {
      if (mobileNav.matches) setNav(false);
    });
  }
  mobileNav.addEventListener('change', (event) => {
    if (!event.matches) setNav(false);
  });
  const links = new Map(
    Array.from(document.querySelectorAll('.sidebar a[href^="#"]')).map((link) => [
      link.getAttribute('href').slice(1),
      link,
    ]),
  );
  const pageLinks = Array.from(document.querySelectorAll('.nav-page'));
  const headings = Array.from(
    document.querySelectorAll('main h1[id], main h2[id]'),
  );

  navFilter.addEventListener('input', () => {
    const query = navFilter.value.trim().toLowerCase();
    for (const page of pageLinks) {
      const title = page.querySelector('.nav-page-link');
      const titleMatch =
        query === '' || title.textContent.toLowerCase().includes(query);
      let subMatch = false;
      for (const link of page.querySelectorAll('.nav-sub-link')) {
        const match =
          titleMatch ||
          link.textContent.toLowerCase().includes(query);
        link.hidden = !match;
        if (match) subMatch = true;
      }
      page.hidden = !titleMatch && !subMatch;
    }
  });

  let ticking = false;
  const updateActive = () => {
    ticking = false;
    const y = window.scrollY + 130;
    let current = headings[0]?.id ?? null;
    for (const heading of headings) {
      const top = heading.getBoundingClientRect().top + window.scrollY;
      if (top <= y) current = heading.id;
      else break;
    }
    for (const [id, link] of links) {
      link.classList.toggle('active', id === current);
    }
  };
  const scheduleActive = () => {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(updateActive);
  };
  window.addEventListener('scroll', scheduleActive, {passive: true});
  window.addEventListener('resize', scheduleActive);
  updateActive();

  for (const block of document.querySelectorAll('.code-block')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.textContent = 'Copy';
    button.addEventListener('click', async () => {
      const code = block.querySelector('code');
      const text = code === null ? '' : code.innerText;
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
      } catch {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
        button.textContent = 'Copied';
      }
      window.setTimeout(() => {
        button.textContent = 'Copy';
      }, 1500);
    });
    block.append(button);
  }

  document.getElementById('print').addEventListener('click', () => {
    window.print();
  });

  const updateTop = () => {
    toTop.hidden = window.scrollY < 700;
  };
  window.addEventListener('scroll', updateTop, {passive: true});
  updateTop();
  toTop.addEventListener('click', () => {
    window.scrollTo({top: 0, behavior: 'smooth'});
  });
})();
</script>
</body>
</html>
`;
}

function indexHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FlowDoc guide</title>
<meta http-equiv="refresh" content="0; url=./guide.html" />
<link rel="canonical" href="./guide.html" />
<style>
  body { font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 3rem; color: #172033; background: #f7f8fb; }
  a { color: #2563eb; }
</style>
</head>
<body>
<p>Opening the <a href="./guide.html">FlowDoc guide</a>…</p>
</body>
</html>
`;
}

async function build() {
  const rendered = [];
  for (const page of PAGES) {
    const markdown = await readFile(path.join(DOCS, page.file), 'utf8');
    const parsed = marked.parse(markdown, {gfm: true});
    const html = typeof parsed === 'string' ? parsed : await parsed;
    const withIds = assignHeadingIds(html, page);
    const firstHeading = withIds.toc.find((entry) => entry.level === 1);
    rendered.push({
      ...page,
      ...withIds,
      title:
        firstHeading === undefined
          ? page.title
          : firstHeading.text || page.title,
    });
  }

  const pagesByFile = new Map(rendered.map((page) => [page.file, page]));
  for (const page of rendered) {
    page.html = wrapCodeBlocks(
      wrapTables(rewriteLinks(page.html, page, pagesByFile, true)),
    );
  }

  return {
    guide: guideHtml(rendered),
    index: indexHtml(),
  };
}

async function main() {
  const check = process.argv.includes('--check');
  const output = await build();

  if (check) {
    let stale = false;
    for (const [file, expected] of [
      [GUIDE, output.guide],
      [INDEX, output.index],
    ]) {
      let actual = '';
      try {
        actual = await readFile(file, 'utf8');
      } catch {
        actual = '';
      }
      if (actual !== expected) {
        stale = true;
        console.error(
          `${path.relative(ROOT, file)} is out of date. Run: npm run docs:html`,
        );
      }
    }
    if (stale) {
      process.exitCode = 1;
      return;
    }
    console.log('docs/guide.html is up to date.');
    return;
  }

  await writeFile(GUIDE, output.guide);
  await writeFile(INDEX, output.index);
  await writeFile(NOJEKYLL, '');
  console.log(
    `Wrote ${path.relative(ROOT, GUIDE)} (${(output.guide.length / 1024).toFixed(
      0,
    )} kB) and ${path.relative(ROOT, INDEX)}.`,
  );
}

await main();
