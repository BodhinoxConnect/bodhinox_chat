"use client"

import * as React from "react"

/** Whether the window around this is open; undefined where the page leaves that to the library. */
const OpenContext = React.createContext<boolean | undefined>(undefined)
const LeavingContext = React.createContext(false)

/** The `open` to give the library: a window inside one that is leaving leaves with it. */
export function useWindowOpen(open: boolean | undefined) {
  return React.useContext(LeavingContext) && open ? false : open
}

export const WindowOpen = OpenContext.Provider

const Held = React.memo(
  function Held({ children }: { held: boolean; children: React.ReactNode }) {
    return <>{children}</>
  },
  (_, next) => next.held,
)

/**
 * Keeps a window's last words on it while it fades away. Pages open a window with the thing it is about
 * (`open={item !== null}`), so closing it takes the thing away, and the window would empty or change its question
 * in front of the reader.
 */
export function HoldWhileLeaving({ children }: { children: React.ReactNode }) {
  const held = React.useContext(OpenContext) === false
  return (
    <LeavingContext.Provider value={held}>
      <Held held={held}>{children}</Held>
    </LeavingContext.Provider>
  )
}
