/**
 * Writing a guide costs money, so opening its address never starts it: only a
 * press on "Write a guide" does, which leaves word here for the page it opens.
 */
let asked: string | undefined;

export function askWhenOpened(id: string): void {
  asked = id;
}

/** Whether somebody just pressed to have this one written. True only once. */
export function takeAsk(id: string): boolean {
  const mine = asked === id;
  asked = undefined;
  return mine;
}
