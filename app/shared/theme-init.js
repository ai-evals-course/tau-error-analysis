try {
  if (localStorage.getItem('voice-lab-theme') === 'light') {
    document.documentElement.dataset.theme = 'light';
  }
  if (localStorage.getItem('error-analysis-show-playground') === 'true') {
    document.documentElement.dataset.playground = 'true';
  }
} catch {
  // Keep the defaults if storage is unavailable.
}
