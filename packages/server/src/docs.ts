import {readFile} from 'node:fs/promises';

import type {Express, NextFunction, Request, Response} from 'express';
import express from 'express';
import swaggerUiDist from 'swagger-ui-dist';

import {env} from './env.js';

let cachedDocument: unknown | null = null;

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

const SWAGGER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FlowDoc API</title>
  <link rel="stylesheet" href="/docs/assets/swagger-ui.css" />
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
    <a href="/openapi.json">Download spec</a>
  </div>
  <div id="swagger-ui"></div>
  <script src="/docs/assets/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      deepLinking: true,
      displayRequestDuration: true,
      filter: true,
      persistAuthorization: false,
      tryItOutEnabled: true,
      url: '/openapi.json',
      dom_id: '#swagger-ui',
      presets: [SwaggerUIBundle.presets.apis]
    });
  </script>
</body>
</html>`;

/**
 * Serve the OpenAPI document and a Swagger UI at `/docs`. Disable with
 * API_DOCS_ENABLED=false when the deployment should not expose the surface.
 */
export function mountApiDocs(app: Express): void {
  if (!env.API_DOCS_ENABLED) {
    return;
  }

  app.get(
    '/openapi.json',
    (req: Request, res: Response, next: NextFunction) => {
      void loadOpenApiDocument()
        .then((document) => {
          res.json(document);
        })
        .catch(next);
    },
  );

  const swaggerDirectory = swaggerUiDist.getAbsoluteFSPath();
  app.use(
    '/docs/assets',
    express.static(swaggerDirectory, {
      immutable: true,
      index: false,
      maxAge: '1h',
    }),
  );
  app.get('/docs', (_req, res) => {
    res.type('html').send(SWAGGER_HTML);
  });
}
