# Folio

A small document list: a toolbar with sorting and "New document", a table of documents with star and delete actions, and a settings page whose values are kept in `localStorage`.

React 19, TypeScript, Vite, Vitest with Testing Library. No router and no state library: the two pages are switched by the URL hash (`src/hooks/useHashRoute.ts`) and settings live in a context (`src/hooks/useSettings.tsx`).

```bash
npm install
npm run dev        # start the dev server
npm run build      # type-check, then build to dist/
npm test           # run the unit tests once
```

## Layout

```
src/
  App.tsx              page switch and providers
  components/          Toolbar, DocumentList, DocumentRow, Button, ...
  pages/               DocumentsPage, SettingsPage
  hooks/               useSettings, useHashRoute
  lib/                 pure helpers: sorting, formatting, settings, documents
  data/                sample documents
  styles/              tokens.css (design tokens), base.css, components.css
  test/                test setup and render helper
```

Tests sit next to the file they cover (`Toolbar.tsx` and `Toolbar.test.tsx`).
