import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';

/**
 * "More from the Divinity Comics network": a strip of links to the sister
 * sites, served by IndieCrowdfund. Their loader script replaces itself with an
 * iframe and keeps its height in step, so all this does is put the tag in the
 * page. It is added by hand (not written in index.html) so that it follows
 * the reader from page to page in this single-page app and appears only on
 * public browsing pages: never on checkout, the reader, Studio, the account
 * area or /admin.
 */
const SRC = 'https://indiecrowdfund.com/embed/network.js';

const SHOWN_ON = [/^\/$/, /^\/welcome$/, /^\/browse$/, /^\/creators$/, /^\/news(\/|$)/, /^\/p\//];

export function showsNetworkBanner(pathname: string): boolean {
  return SHOWN_ON.some((re) => re.test(pathname));
}

export function NetworkBanner() {
  const { pathname } = useLocation();
  const box = useRef<HTMLDivElement>(null);
  const show = showsNetworkBanner(pathname);

  useEffect(() => {
    const el = box.current;
    if (!show || !el) return;
    const s = document.createElement('script');
    s.src = SRC;
    s.async = true;
    s.dataset.layout = 'strip';
    s.dataset.theme = 'dark';
    s.dataset.adult = '1'; // an 18+ site: show the whole network
    s.dataset.exclude = 'nsfwcomix';
    s.dataset.from = 'nsfwcomix';
    s.dataset.maxWidth = '970px';
    el.appendChild(s);
    // Leaving the page takes the strip (script or the iframe that replaced it) with it.
    return () => el.replaceChildren();
  }, [show]);

  if (!show) return null;
  return <div ref={box} className="mx-auto mt-12 w-full max-w-5xl border-t border-line pt-6" aria-label="More from the Divinity Comics network" />;
}
