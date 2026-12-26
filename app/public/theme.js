// Light, dark or like the device. Its own small file, loaded before the page is drawn, so a reload never flashes the
// other colours. The switch itself is in src/ui/shell.js.
(() => {
  const KEY = 'freeman.appearance';
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let bars;
  let cover = ''; // the green Paid screen, while it is up
  /** The phone's own bars take the colour of the header under them, whatever the device itself is set to. */
  const paint = () => {
    const now = root.dataset.theme === 'system' ? dark.matches : root.dataset.theme === 'dark';
    bars.content = cover || (now ? '#171717' : '#fafafa'); // --side in style.css
  };
  window.freemanTheme = {
    set(value, save) {
      const mode = value === 'light' || value === 'dark' ? value : 'system';
      root.dataset.theme = mode;
      paint();
      if (save) try { localStorage.setItem(KEY, mode); } catch { /* it still holds until the page closes */ }
      return mode;
    },
    cover(colour) { cover = colour; paint(); },
    saved() { try { return localStorage.getItem(KEY); } catch { return null; } },
    KEY,
  };
  bars = document.querySelector('meta[name=theme-color]');
  dark.addEventListener('change', paint);
  window.freemanTheme.set(window.freemanTheme.saved());
})();
