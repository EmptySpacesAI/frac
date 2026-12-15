import * as React from "react"

// The same test as the CSS's `md:` breakpoint (48rem), not 768 px: with a
// larger default text size the two disagree, and a 768–959 px window got the
// desktop layout with the sidebar hidden and no sheet to open it (R-M51).
const MOBILE_QUERY = "(width < 48rem)"

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined)

  React.useEffect(() => {
    const mql = window.matchMedia(MOBILE_QUERY)
    const onChange = () => {
      setIsMobile(mql.matches)
    }
    mql.addEventListener("change", onChange)
    setIsMobile(mql.matches)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return !!isMobile
}
