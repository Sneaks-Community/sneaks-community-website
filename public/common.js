// Shared by every page (homepage + 404): theme toggles, phone menu, footer year.
// Loaded before each page's own script; homepage behaviour lives in script.js.

// Theme Initialization and Logic
function initTheme() {
    const htmlClassList = document.documentElement.classList;
    const getSystemTheme = () => window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    const applyTheme = (theme) => { htmlClassList.toggle('dark', theme === 'dark'); };

    applyTheme(window.safeStorage.get('theme') || getSystemTheme());

    // Follow the device until the visitor picks a theme.
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        if (!window.safeStorage.get('theme')) {
            applyTheme(e.matches ? 'dark' : 'light');
        }
    });

    document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
        button.addEventListener('click', () => {
            const newTheme = htmlClassList.contains('dark') ? 'light' : 'dark';
            const commit = () => {
                window.safeStorage.set('theme', newTheme);
                applyTheme(newTheme);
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
            const root = document.documentElement;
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
