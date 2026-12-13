import type { Request, Response, NextFunction } from 'express';
import { tillResponses } from '../../kernel/v1/till.generated';
import { catalogWire } from '../../platform/access/catalog-wire';
import { ProductLookupService } from './product-lookup.service';

export async function lookupProduct(req: Request, res: Response, next: NextFunction) {
  try {
    const { code } = (req as unknown as { validatedQuery: { code: string } }).validatedQuery;
    const data = await ProductLookupService.lookup(code);
    res.json(tillResponses.lookup.parse({ success: true, data: catalogWire(data) }));
  } catch (error) { next(error); }
}
