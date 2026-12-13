import { delete as deleteFromIdb, get, put } from "./idb.js";

export async function savePlans(planRef, plans) {
  if (!planRef || !Array.isArray(plans)) {
    return false;
  }
  const saved = await put("plans", {
    id: planRef,
    plans,
    updatedAt: Date.now()
  }, planRef);
  return saved !== null;
}

export async function loadPlans(planRef) {
  if (!planRef) {
    return null;
  }
  const stored = await get("plans", planRef);
  return Array.isArray(stored?.plans) ? stored.plans : null;
}

export async function deletePlans(planRef) {
  if (!planRef) {
    return;
  }
  await deleteFromIdb("plans", planRef);
}
