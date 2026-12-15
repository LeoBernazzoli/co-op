import { AppHeader } from './components/AppHeader';
import { useHashRoute } from './hooks/useHashRoute';
import { SettingsProvider } from './hooks/useSettings';
import { DocumentsPage } from './pages/DocumentsPage';
import { SettingsPage } from './pages/SettingsPage';

export function App() {
  const [route, navigate] = useHashRoute();

  return (
    <SettingsProvider>
      <div className="app">
        <AppHeader route={route} onNavigate={navigate} />
        <main className="app__main">
          {route === 'settings' ? <SettingsPage /> : <DocumentsPage />}
        </main>
      </div>
    </SettingsProvider>
  );
}
