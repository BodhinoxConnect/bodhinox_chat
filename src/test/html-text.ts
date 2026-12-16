/** The text between the tags of rendered markup, collected rather than stripped (a regex that strips tags is unsafe to copy). */
export const htmlText = (html: string) => [...html.matchAll(/(?:^|>)([^<>]+)/g)].map((m) => m[1]).join('');

/** Each button's text. */
export const buttonTexts = (html: string) => [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => htmlText(m[1]));
