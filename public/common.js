// Shared by every page (homepage + 404): theme toggles, phone menu, footer year.
// Loaded before each page's own script; homepage behaviour lives in script.js.

// Theme buttons cycle the preference (set on <html> by theme-init.js) and are labelled with the next step.
const THEME_STEPS = new Map([
    ['device', { next: 'light', action: 'Switch to light theme' }],
    ['light', { next: 'dark', action: 'Switch to dark theme' }],
    ['dark', { next: 'device', action: 'Use device theme' }],
]);

function initTheme() {
    const root = document.documentElement;
    const deviceDark = window.matchMedia('(prefers-color-scheme: dark)');
    const buttons = document.querySelectorAll('[data-theme-toggle]');

    const applyTheme = (preference) => {
        root.dataset.themePref = preference;
        root.classList.toggle('dark', preference === 'dark' || (preference === 'device' && deviceDark.matches));
        const { action } = THEME_STEPS.get(preference);
        buttons.forEach((button) => {
            const label = button.querySelector('.theme-label');
            if (label) {
                label.textContent = action;
            } else {
                button.setAttribute('aria-label', action);
                button.title = action;
            }
        });
    };

    applyTheme(THEME_STEPS.has(root.dataset.themePref) ? root.dataset.themePref : 'device');
    // Umami session properties, sent once its async tracker has run (it always has by load);
    // window.umami is absent when analytics is off or blocked.
    window.addEventListener('load', () => {
        window.umami?.identify({
            theme: root.dataset.themePref,
            colorScheme: root.classList.contains('dark') ? 'dark' : 'light',
            reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        });
    });

    deviceDark.addEventListener('change', () => {
        if (root.dataset.themePref === 'device') { applyTheme('device'); }
    });

    buttons.forEach((button) => {
        button.addEventListener('click', () => {
            const { next } = THEME_STEPS.get(root.dataset.themePref);
            window.umami?.track('theme', { theme: next });
            const commit = () => {
                if (next === 'device') {
                    window.safeStorage.remove('theme');
                } else {
                    window.safeStorage.set('theme', next);
                }
                applyTheme(next);
            };

            // Marks the icon box; CSS spins the icon inside it.
            const icon = button.classList.contains('icon-btn') ? button : button.querySelector('.icon-btn');
            icon.classList.remove('is-spinning');
            void icon.offsetWidth;
            icon.classList.add('is-spinning');
            icon.addEventListener('animationend', () => { icon.classList.remove('is-spinning'); }, { once: true });

            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (reduceMotion || !document.startViewTransition) {
                commit();
                return;
            }
            const rect = button.getBoundingClientRect();
            root.style.setProperty('--vt-x', `${rect.left + rect.width / 2}px`);
            root.style.setProperty('--vt-y', `${rect.top + rect.height / 2}px`);
            document.startViewTransition(commit);
        });
    });
}

// Mobile Menu Logic
function initMobileMenu() {
    const mobileMenuBtn = document.getElementById('mobileMenuBtn');
    const mobileMenu = document.getElementById('mobileMenu');
    // The brand stays clickable above the open menu.
    const mobileLinks = document.querySelectorAll('.mobile-link, .navbar .brand');

    // Safety check just in case elements are missing
    if (!mobileMenuBtn || !mobileMenu) {return;}

    let isMenuOpen = false;

    const toggleMenu = () => {
        isMenuOpen = !isMenuOpen;
        mobileMenuBtn.setAttribute('aria-expanded', String(isMenuOpen));
        mobileMenu.inert = !isMenuOpen;
        document.querySelectorAll('main, footer').forEach((el) => { el.inert = isMenuOpen; });

        mobileMenu.classList.toggle('is-open', isMenuOpen);
        document.body.classList.toggle('overflow-hidden', isMenuOpen);
        if (isMenuOpen) { window.umami?.track('menu-open'); }
        // Keep the page's hashed sprite URL; swap only the fragment.
        const use = mobileMenuBtn.querySelector('use');
        use.setAttribute('href', use.getAttribute('href').replace(/#.*/, isMenuOpen ? '#icon-x' : '#icon-menu'));
    };

    mobileMenuBtn.addEventListener('click', toggleMenu);

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && isMenuOpen) {
            toggleMenu();
            mobileMenuBtn.focus();
        }
    });

    // The menu button hides from 901px up, so close the menu there instead of stranding it.
    window.matchMedia('(min-width: 901px)').addEventListener('change', (event) => {
        if (event.matches && isMenuOpen) { toggleMenu(); }
    });

    // Close when a link inside is clicked
    mobileLinks.forEach(link => {
        link.addEventListener('click', () => {
            if (isMenuOpen) {toggleMenu();}
        });
    });
}

// Shared init shared by every page. Page-specific init runs from each page's own script.
document.addEventListener("DOMContentLoaded", () => {
    initTheme();
    initMobileMenu();
});

// Set current year in footer
document.getElementById('year').textContent = new Date().getFullYear();
