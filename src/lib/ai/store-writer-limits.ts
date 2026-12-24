// Client-safe constants and shape of the AI store writer (store-writer.ts pulls in the server-only generators).
export const STORE_IDEA_LIMITS = { min: 10, max: 600 } as const

/** What the writer answers: a theme of the library and the words for the home page, the About page and the FAQ. */
export interface StoreWriting {
  theme: string
  announcement: string | null
  heading: string
  text: string
  storyHeading: string
  storyText: string
  about: string
  faq: { question: string; answer: string }[]
}
