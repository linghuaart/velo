import React from 'react';
import ReactDOM from 'react-dom/client';
import { initializeThemePreference } from './theme';

initializeThemePreference();

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Unable to initialize application: #root element is missing.');
}

const isFdaGuideView = new URLSearchParams(window.location.search).get('view') === 'fda-guide';
const root = ReactDOM.createRoot(rootElement);

if (isFdaGuideView) {
  void import('./components/FdaGuideWindow').then(({ default: FdaGuideWindow }) => {
    root.render(
      <React.StrictMode>
        <FdaGuideWindow />
      </React.StrictMode>,
    );
  });
} else {
  void (async () => {
    const { i18nReady } = await import('./i18n/config');
    await i18nReady;
    const [
      { default: App },
      { initializeAppMenu },
      { initializeTauriEventRuntime },
      { initializeGlobalShortcuts },
    ] = await Promise.all([
      import('./App'),
      import('./menu'),
      import('./runtime/tauriEventRuntime'),
      import('./utils/globalShortcuts'),
    ]);

    void initializeGlobalShortcuts();
    void initializeAppMenu();
    void initializeTauriEventRuntime();

    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  })();
}
