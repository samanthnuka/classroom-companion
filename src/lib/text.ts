/** "A, B, C and 26 more": a full class never fits in one message. */
export const listNames = (names: string[], max = 3) =>
  names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', ');
