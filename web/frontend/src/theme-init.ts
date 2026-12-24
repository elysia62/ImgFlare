/** Apply stored theme preference synchronously before first paint (CSP-safe external script). */
try {
  const stored = window.localStorage.getItem('pih_theme');
  if (stored === 'light' || stored === 'dark') {
    document.documentElement.dataset.theme = stored;
  }
} catch {
  // Ignore storage restrictions in private browsing modes.
}
