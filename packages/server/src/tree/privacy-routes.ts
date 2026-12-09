import type express from 'express';
import type {NextFunction,Request,RequestHandler,Response} from 'express';

import {resolveScopeAccess} from '../auth.js';
import {authenticateRequest} from '../auth-request.js';
import {HttpError} from '../types.js';
import {
  approveErasure,createLegalHold,loadErasureRequestHash,releaseLegalHold,requestErasure,
} from './privacy.js';
import {brandTreeRouteHandler} from './route-coverage.js';
import {verifiedTombstoneLedgerHead} from './activity-store.js';

function asyncRoute(handler: (req: Request,res: Response,next: NextFunction) => Promise<unknown>): RequestHandler {
  return brandTreeRouteHandler((req,res,next) => { handler(req,res,next).catch(next); });
}
function fields(body: unknown,allowed: readonly string[]): Record<string,unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400,'Invalid privacy request','PrivacyRequestInvalid');
  const keys = Object.keys(body);
  if (keys.some((key) => !allowed.includes(key))) throw new HttpError(400,'Invalid privacy request','PrivacyRequestInvalid');
  return body as Record<string,unknown>;
}
function text(body: Record<string,unknown>,key: string): string {
  return typeof body[key] === 'string' ? body[key] as string : '';
}
async function administrator(req: Request) {
  const scope = await resolveScopeAccess(req);
  // Production: a service-account token that also carries the admin claim. Dev:
  // the explicit isolated wildcard fixture (accepted until Task 13), whose
  // identity differs from the signed owner in dual-control tests. An ordinary
  // owner token never passes.
  if (!(scope.service && scope.admin) && !scope.wildcard) throw new HttpError(403,'An independent privacy administrator is required','IndependentApprovalRequired');
  return scope.actor;
}

export function mountPrivacyRoutes(app: express.Express): void {
  app.post('/api/privacy/erasures',asyncRoute(async (req,res) => {
    const body = fields(req.body,['resourceKind','resourceLocator','idempotencyKey','reasonCode']);
    const result = await requestErasure({
      resourceKind: text(body,'resourceKind') as Parameters<typeof requestErasure>[0]['resourceKind'],
      resourceLocator: text(body,'resourceLocator'),idempotencyKey: text(body,'idempotencyKey'),
      reasonCode: text(body,'reasonCode'),claims: await authenticateRequest(req),
    });
    res.status(202).json({...result,requestHash: await loadErasureRequestHash(result.erasureId)});
  }));

  app.post('/api/privacy/erasures/:erasureId/approve',asyncRoute(async (req,res) => {
    const body = fields(req.body,['expectedRequestHash']);
    const result = await approveErasure({
      erasureId: typeof req.params.erasureId === 'string' ? req.params.erasureId : '',
      administrator: await administrator(req),expectedRequestHash: text(body,'expectedRequestHash'),
    });
    res.status(200).json({...result,ledgerHeadHash: await verifiedTombstoneLedgerHead()});
  }));

  app.post('/api/privacy/holds',asyncRoute(async (req,res) => {
    const body = fields(req.body,['scopeKind','scopeId','reasonCode','authority','reviewAfter']);
    const result = await createLegalHold({
      scopeKind: text(body,'scopeKind') as Parameters<typeof createLegalHold>[0]['scopeKind'],
      scopeId: text(body,'scopeId'),reasonCode: text(body,'reasonCode'),authority: text(body,'authority'),
      creator: await administrator(req),reviewAfter: new Date(text(body,'reviewAfter')),
    });
    res.status(201).json(result);
  }));

  app.delete('/api/privacy/holds/:holdId',asyncRoute(async (req,res) => {
    await releaseLegalHold({
      holdId: typeof req.params.holdId === 'string' ? req.params.holdId : '',
      administrator: await administrator(req),
    });
    res.status(204).end();
  }));
}
