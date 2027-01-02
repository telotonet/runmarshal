/// <reference lib="dom" />
// Runs before the page is drawn, or the colours would change before the eyes. So it is a plain script, with nothing imported.
{
  const root = document.documentElement, dark = matchMedia('(prefers-color-scheme: dark)')
  const read = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
  const paint = () => {
    const theme = read('look-theme') ?? 'system', size = Number(read('look-size'))
    root.dataset.theme = theme === 'system' ? dark.matches ? 'dark' : 'light' : theme
    root.dataset.font = read('look-font') ?? 'avenir'
    if (size >= 13 && size <= 20) root.style.setProperty('--k', String(size / 15)); else root.style.removeProperty('--k')
  }
  paint()
  dark.addEventListener('change', paint)
  addEventListener('storage', ({ key }) => { if (key?.startsWith('look-')) paint() })
  addEventListener('look', paint)
}
