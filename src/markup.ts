// Pure HTML-string builders for the server-rendered pages. Every config value is escaped here.

export const escapeHtml = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');

export interface ImageSet { src: string; srcset: string | null }
export interface PageMode { id: string; title: string; description: string; image: ImageSet | null }
export interface PageServer { id: string; name: string; host: string; port: number; mode: string | null }
