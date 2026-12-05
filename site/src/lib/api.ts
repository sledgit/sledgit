// The trials server. Empty when the site is built without one: the page then shows the results it was built with,
// and entering a bot and visitor events are off.
export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, "");
