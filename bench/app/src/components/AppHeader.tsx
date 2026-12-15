import type { Route } from '../hooks/useHashRoute';
import { useSettings } from '../hooks/useSettings';

interface AppHeaderProps {
  route: Route;
  onNavigate: (route: Route) => void;
}

const LINKS: ReadonlyArray<{ route: Route; label: string }> = [
  { route: 'documents', label: 'Documents' },
  { route: 'settings', label: 'Settings' },
];

export function AppHeader({ route, onNavigate }: AppHeaderProps) {
  const { settings } = useSettings();

  return (
    <header className="app-header">
      <span className="app-header__brand">Folio</span>
      <nav className="app-header__nav" aria-label="Main">
        {LINKS.map((link) => (
          <a
            key={link.route}
            href={link.route === 'documents' ? '#/' : `#/${link.route}`}
            className="app-header__link"
            aria-current={route === link.route ? 'page' : undefined}
            onClick={(event) => {
              event.preventDefault();
              onNavigate(link.route);
            }}
          >
            {link.label}
          </a>
        ))}
      </nav>
      <span className="app-header__user">{settings.displayName}</span>
    </header>
  );
}
