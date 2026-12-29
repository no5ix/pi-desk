export type CustomUiRefreshCoordinator = {
  request(): void;
  cancel(): void;
};

/**
 * Coalesce custom-UI invalidations without losing one that arrives during a
 * render. A render is started in a microtask so synchronous requests can be
 * coalesced before it begins; once it is in flight, a dirty flag schedules one
 * follow-up render. Revision checks keep an older result from being published
 * after a newer invalidation.
 */
export function createCustomUiRefreshCoordinator(options: {
  isDisposed: () => boolean;
  render: () => unknown | Promise<unknown>;
  onRender: (value: unknown) => void;
  onError: (error: unknown) => void;
}): CustomUiRefreshCoordinator {
  let disposed = false;
  let scheduled = false;
  let dirty = false;
  let revision = 0;

  const isDisposed = () => disposed || options.isDisposed();

  function request() {
    if (isDisposed()) return;
    dirty = true;
    revision += 1;
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { void run(); });
  }

  async function run() {
    if (isDisposed()) {
      scheduled = false;
      dirty = false;
      return;
    }
    // Requests made before this microtask are represented by the latest
    // revision and need only one render.
    dirty = false;
    const renderRevision = revision;
    try {
      const value = await options.render();
      if (isDisposed() || renderRevision !== revision) return;
      options.onRender(value);
    } catch (error) {
      if (!isDisposed()) options.onError(error);
    } finally {
      scheduled = false;
      if (isDisposed()) {
        dirty = false;
        return;
      }
      // Only a real invalidation arms another render. A failed render with no
      // pending update therefore cannot create a retry loop.
      if (dirty) request();
    }
  }

  function cancel() {
    disposed = true;
    scheduled = false;
    dirty = false;
    revision += 1;
  }

  return { request, cancel };
}
