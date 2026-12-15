import { useCallback, useEffect, useState } from 'react';

export type Route = 'documents' | 'settings';

export function parseRoute(hash: string): Route {
  return hash.replace(/^#\/?/, '') === 'settings' ? 'settings' : 'documents';
}

/** A two-page hash router: "#/" is the document list, "#/settings" the settings page. */
export function useHashRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));

  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((next: Route) => {
    window.location.hash = next === 'documents' ? '/' : `/${next}`;
  }, []);

  return [route, navigate];
}
