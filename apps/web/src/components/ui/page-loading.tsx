/**
 * Full-height centered spinner used while a client page hydrates / loads data.
 * Kept as a shared component so pages don't import from each other's page.tsx.
 *
 * `data-testid` is here so the browser suite can wait for the auth gate to
 * *finish* rather than sleeping past it. `AppLayout` renders this instead of
 * its children until `hydrated && authenticated`, so "this element is gone" is
 * the only honest signal that a protected page is really showing. A test that
 * slept would pass on a slow machine and fail on a fast one for opposite
 * reasons, which is worse than no test.
 */
export function PageLoading() {
  return (
    <div className="grid min-h-[60vh] place-items-center" data-testid="page-loading">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
    </div>
  );
}
