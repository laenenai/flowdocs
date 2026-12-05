import {readFile} from 'node:fs/promises';

import type {Express, NextFunction, Request, Response} from 'express';
import express from 'express';
import swaggerUiDist from 'swagger-ui-dist';

import {env} from './env.js';

let cachedDocument: unknown | null = null;

type OpenApiInfo = {
  title?: string;
  version?: string;
  description?: string;
};

type McpTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

type McpToolsDocument = {
  generatedFrom?: string;
  tools: McpTool[];
};

let cachedMcpTools: McpToolsDocument | null = null;

/**
 * Load the generated MCP tool manifest. It is produced from the server's
 * `tools/list` response by `npm run docs:mcp` and checked by the MCP test, so
 * the reference page never drifts from the tools agents actually see.
 */
export async function loadMcpToolsDocument(): Promise<McpToolsDocument> {
  if (cachedMcpTools !== null) {
    return cachedMcpTools;
  }

  const candidates = [
    new URL('./mcp-tools.json', import.meta.url),
    new URL('../../../docs/mcp-tools.json', import.meta.url),
  ];

  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8');
      cachedMcpTools = JSON.parse(text) as McpToolsDocument;
      return cachedMcpTools;
    } catch {
      // Try the next location. A missing file is only an error if all fail.
    }
  }

  throw new Error('MCP tool manifest not found');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const replacements: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return replacements[character] ?? character;
  });
}

function mcpReferenceHtml(
  document: McpToolsDocument,
  docsPath: string,
  jsonPath: string,
): string {
  const tools = [...document.tools].sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  const toc = tools
    .map(
      (tool) =>
        `<li><a href="#tool-${escapeHtml(tool.name)}"><code>${escapeHtml(
          tool.name,
        )}</code></a></li>`,
    )
    .join('');

  const sections = tools
    .map((tool) => {
      const annotations =
        tool.annotations === undefined
          ? ''
          : `<h3>Annotations</h3><pre>${escapeHtml(
              JSON.stringify(tool.annotations, null, 2),
            )}</pre>`;
      const schema =
        tool.inputSchema === undefined
          ? ''
          : `<h3>Input schema</h3><pre>${escapeHtml(
              JSON.stringify(tool.inputSchema, null, 2),
            )}</pre>`;

      return `<article class="tool" id="tool-${escapeHtml(tool.name)}">
  <h2><code>${escapeHtml(tool.name)}</code></h2>
  ${tool.title === undefined ? '' : `<p class="title">${escapeHtml(tool.title)}</p>`}
  <p class="description">${escapeHtml(tool.description ?? 'No description.')}</p>
  ${schema}
  ${annotations}
</article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FlowDoc MCP tools</title>
  <style>
    :root { color-scheme: light; }
    body {
      background: #f7f8fb;
      color: #1f2937;
      font: 15px/1.6 system-ui, -apple-system, sans-serif;
      margin: 0;
    }
    .topbar {
      align-items: center;
      background: #111827;
      color: #f9fafb;
      display: flex;
      font: 600 14px/1.4 system-ui, -apple-system, sans-serif;
      gap: 12px;
      justify-content: space-between;
      padding: 12px 20px;
    }
    .topbar a { color: #93c5fd; text-decoration: none; }
    .topbar a:hover { text-decoration: underline; }
    main { margin: 0 auto; max-width: 980px; padding: 24px 20px 64px; }
    .intro { color: #475569; }
    .toc {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      columns: 3;
      column-gap: 24px;
      list-style: none;
      margin: 0 0 28px;
      padding: 16px 20px;
    }
    .toc li { break-inside: avoid; padding: 3px 0; }
    .toc a { color: #1d4ed8; text-decoration: none; }
    .toc a:hover { text-decoration: underline; }
    .tool {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      margin: 0 0 18px;
      padding: 18px 22px;
    }
    .tool h2 { margin: 0 0 4px; }
    .tool .title { color: #64748b; font-weight: 600; margin: 0 0 8px; }
    .tool h3 {
      color: #475569;
      font-size: 12px;
      letter-spacing: 0.04em;
      margin: 18px 0 6px;
      text-transform: uppercase;
    }
    .tool p.description { margin: 0; }
    pre {
      background: #0f172a;
      border-radius: 8px;
      color: #e2e8f0;
      font-size: 12.5px;
      line-height: 1.5;
      overflow-x: auto;
      padding: 14px 16px;
    }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  </style>
</head>
<body>
  <div class="topbar">
    <span>FlowDoc MCP · ${tools.length} tools</span>
    <span>
      <a href="${docsPath}">REST API</a> ·
      <a href="${jsonPath}">Raw tool manifest</a>
    </span>
  </div>
  <main>
    <p class="intro">
      Generated from the MCP server's <code>tools/list</code> response. This is
      the same tool contract an agent host receives over stdio.
    </p>
    <ul class="toc">${toc}</ul>
    ${sections}
  </main>
</body>
</html>`;
}

/**
 * Load the OpenAPI 3.1 document from the repository in development, or from
 * the compiled `dist/openapi.json` in production. The build copies the file
 * next to the server bundle so the runtime image does not need the docs tree.
 */
export async function loadOpenApiDocument(): Promise<unknown> {
  if (cachedDocument !== null) {
    return cachedDocument;
  }

  const candidates = [
    new URL('./openapi.json', import.meta.url),
    new URL('../../../docs/openapi.json', import.meta.url),
  ];

  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8');
      cachedDocument = JSON.parse(text) as unknown;
      return cachedDocument;
    } catch {
      // Try the next location. A missing file is only an error if all fail.
    }
  }

  throw new Error('OpenAPI document not found');
}

/**
 * The Swagger UI page is parameterised by the mount path so the same document
 * is reachable at `/docs` and at the API-namespaced `/api/docs`. Asset and
 * spec URLs are absolute so a reverse proxy that only forwards `/api` still
 * serves a working page.
 */
function swaggerHtml(basePath: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FlowDoc API</title>
  <link rel="stylesheet" href="${basePath}/assets/swagger-ui.css" />
  <style>
    body { margin: 0; background: #f7f8fb; }
    .topbar {
      align-items: center;
      background: #111827;
      color: #f9fafb;
      display: flex;
      font: 600 14px/1.4 system-ui, -apple-system, sans-serif;
      gap: 12px;
      justify-content: space-between;
      padding: 12px 20px;
    }
    .topbar a { color: #93c5fd; text-decoration: none; }
    .topbar a:hover { text-decoration: underline; }
    .swagger-ui .topbar { display: none; }
  </style>
</head>
<body>
  <div class="topbar">
    <span>FlowDoc API · OpenAPI 3.1</span>
    <a href="${basePath}/openapi.json">Download spec</a> ·
    <a href="${basePath}/mcp">MCP tools</a>
  </div>
  <div id="swagger-ui"></div>
  <script src="${basePath}/assets/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      deepLinking: true,
      displayRequestDuration: true,
      filter: true,
      persistAuthorization: false,
      tryItOutEnabled: true,
      url: '${basePath}/openapi.json',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis]
    });
  </script>
</body>
</html>`;
}

function serveOpenApi(app: Express, pathname: string): void {
  app.get(pathname, (_req: Request, res: Response, next: NextFunction) => {
    void loadOpenApiDocument()
      .then((document) => {
        res.json(document);
      })
      .catch(next);
  });
}

function mountSwaggerUi(app: Express, basePath: string): void {
  serveOpenApi(app, `${basePath}/openapi.json`);
  const swaggerDirectory = swaggerUiDist.getAbsoluteFSPath();
  app.use(
    `${basePath}/assets`,
    express.static(swaggerDirectory, {
      immutable: true,
      index: false,
      maxAge: '1h',
    }),
  );
  app.get(basePath, (_req, res) => {
    res.type('html').send(swaggerHtml(basePath));
  });
}

function serveMcpManifest(app: Express, pathname: string): void {
  app.get(pathname, (_req: Request, res: Response, next: NextFunction) => {
    void loadMcpToolsDocument()
      .then((document) => {
        res.json(document);
      })
      .catch(next);
  });
}

function mountMcpReference(
  app: Express,
  pagePath: string,
  jsonPath: string,
  docsPath: string,
): void {
  serveMcpManifest(app, jsonPath);
  app.get(pagePath, (_req, res, next) => {
    void loadMcpToolsDocument()
      .then((document) => {
        res
          .type('html')
          .send(mcpReferenceHtml(document, docsPath, jsonPath));
      })
      .catch(next);
  });
}

/**
 * Serve the OpenAPI document and a Swagger UI. The canonical paths are
 * `/openapi.json` and `/docs`, and the same surface is available under the
 * `/api` prefix so deployments that only expose `/api/*` can still reach it.
 * Disable every route with API_DOCS_ENABLED=false.
 */
export function mountApiDocs(app: Express): void {
  if (!env.API_DOCS_ENABLED) {
    return;
  }

  serveOpenApi(app, '/openapi.json');
  serveOpenApi(app, '/api/openapi.json');
  mountSwaggerUi(app, '/docs');
  mountSwaggerUi(app, '/api/docs');

  serveMcpManifest(app, '/mcp-tools.json');
  serveMcpManifest(app, '/api/mcp-tools.json');
  mountMcpReference(app, '/docs/mcp', '/docs/mcp-tools.json', '/docs');
  mountMcpReference(
    app,
    '/api/docs/mcp',
    '/api/mcp-tools.json',
    '/api/docs',
  );

  // A small discovery document makes `GET /api` useful on its own: API clients
  // and humans can find the interactive reference and the machine-readable
  // spec without knowing the server layout.
  app.get('/api', (_req: Request, res: Response, next: NextFunction) => {
    void Promise.all([loadOpenApiDocument(), loadMcpToolsDocument()])
      .then(([document, mcp]) => {
        const info = ((document as { info?: OpenApiInfo }).info ??
          {}) as OpenApiInfo;
        res.json({
          name: info.title ?? 'FlowDoc API',
          version: info.version ?? '0.1.0',
          description: info.description,
          docs: '/api/docs',
          openapi: '/api/openapi.json',
          mcp: '/api/docs/mcp',
          mcpTools: '/api/mcp-tools.json',
          mcpToolCount: mcp.tools.length,
          health: '/api/health',
        });
      })
      .catch(next);
  });
}
