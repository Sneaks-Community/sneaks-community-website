// Loads first (head, no defer) so the safeStorage helper is available to common.js.
window.safeStorage = {
    get(key) {
        try {
            return localStorage.getItem(key);
        } catch {
            return null;
        }
    },
    set(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch { /* storage blocked (privacy mode) */ }
    },
    remove(key) {
        try {
            localStorage.removeItem(key);
        } catch { /* storage blocked (privacy mode) */ }
    },
};

// The theme preference is a stored 'light' or 'dark', or 'device' when none is stored.
// Set on <html> before first paint, so the theme buttons show the right icon without a flash.
(function () {
    const stored = window.safeStorage.get('theme');
    const preference = stored === 'light' || stored === 'dark' ? stored : 'device';
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.themePref = preference;
    if (preference === 'dark' || (preference === 'device' && prefersDark)) {
        document.documentElement.classList.add('dark');
    }
}());
