/**
 * How the pool's `view` query asks the pool: `fresh` waits for a live read; `saved` answers only
 * from the retained view, which reads no Home and is often missing, so the provider account views
 * are read only once one exists; otherwise the pool may answer at once from its retained view.
 */
export function viewRequest(input: { readonly fresh?: boolean; readonly saved?: boolean }) {
  if (input.fresh) return { path: "/pool?fresh=true", providersBeside: true } as const;
  if (input.saved) return { path: "/pool?saved=only", providersBeside: false } as const;
  return { path: "/pool", providersBeside: true } as const;
}
