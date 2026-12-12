import { HttpError } from "../types";
export interface Quote { adBudget: number; commission: number; total: number; daily: number; days: number; currency: string }
export function quote(opts: { daily?: number; total?: number; days: number }, commissionPct: number, minDaily: number, currency: string): Quote {
  const days = Math.floor(opts.days);
  if (!(days >= 1 && days <= 90)) throw new HttpError(400, "bad_days");
  let adBudget: number;
  if (opts.total && opts.total > 0) adBudget = opts.total;
  else if (opts.daily && opts.daily > 0) adBudget = opts.daily * days;
  else throw new HttpError(400, "bad_budget");
  const daily = adBudget / days;
  if (daily < minDaily) throw new HttpError(400, "daily_budget_below_minimum");
  if (adBudget > 100000) throw new HttpError(400, "budget_too_large");
  const r = (x: number) => Math.round(x * 100) / 100;
  const commission = r(adBudget * commissionPct / 100);
  return { adBudget: r(adBudget), commission, total: r(adBudget + commission), daily: r(daily), days, currency };
}
