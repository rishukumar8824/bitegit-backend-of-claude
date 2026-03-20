import { NextFunction, Request, Response } from 'express';
import { getClientCountry } from '../utils/request';
import { getBlockedCountryByCode } from '../services/risk.service';

export async function blockBlockedCountries(req: Request, res: Response, next: NextFunction) {
  try {
    const countryCode = getClientCountry(req);
    if (!countryCode) {
      next();
      return;
    }

    const blocked = await getBlockedCountryByCode(countryCode);
    if (!blocked) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      code: 'COUNTRY_BLOCKED',
      message: 'Access from this country is currently restricted. Contact support if you think this is a mistake.',
      countryCode,
    });
  } catch (error) {
    next(error);
  }
}
