import { Package } from "../models";

// The tenant package assigned to an org (or the platform default when none is assigned, or the assigned one
// was deleted). Returns the { capabilities, menuConfig } baselines — empty objects when no package exists,
// so a system with no packages configured behaves exactly as before. Shared by the capability enforcement
// (users.service) and the UI menu gating (auth.service) so both resolve against the same baseline.
export async function effectivePackage(PackageModel: typeof Package, org: any): Promise<{ capabilities: any; menuConfig: any }> {
  let pkg: any = null;
  if (org && org.packageId) pkg = await PackageModel.findByPk(org.packageId);
  if (!pkg) pkg = await PackageModel.findOne({ where: { isDefault: true } });
  return { capabilities: pkg?.capabilities || {}, menuConfig: pkg?.menuConfig || {} };
}
